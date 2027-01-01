import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  nativeAcceptanceScenarioGroups,
  parseNativeAcceptanceSelectors,
} from "../../scripts/quality.mjs"
import { isSupportedNodeVersion, supportedNodeText } from "../../scripts/supported-node.mjs"
import { openMcpClient } from "./mcp-client.mjs"
import {
  cleanEnvironment,
  installPackedPiConsumer,
  preparePolicyProject,
} from "./pi-host-fixture.mjs"

assert.ok(isSupportedNodeVersion(process.version), `requires ${supportedNodeText}`)
const repository = fileURLToPath(new URL("../..", import.meta.url))
const selection = parseNativeAcceptanceSelectors(process.env)
const root = await mkdtemp(join(tmpdir(), "goppi-packed-native-"))
const selected = new Set(selection.scenarios)
const active = new Set()
const summary = []
/**
 * The classification of each policy scenario, the process exit code of `goppi gate`, and the
 * comparison result. The plans of all scenarios have measurement policy v2, so held-in without the
 * minimum improvement fails the disqualifying claim `target_improvement`, also without a decline.
 */
const GATE_RESULTS = {
  better: ["improvement_observed", 4, "better"],
  "holdout-receipt": ["improvement_observed", 4, "better"],
  unchanged: ["rejected", 3, "unchanged"],
  worse: ["rejected", 3, "worse"],
  incomplete: ["incomplete", 2, "not_available"],
}
const sentinel = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" })
try {
  const consumer = await installPackedPiConsumer(repository, root)
  const environment = { ...cleanEnvironment(), GOPPI_DOCKER_EXECUTABLE: "/missing-docker" }
  const cli = (project, args, expected = 0) => {
    const result = spawnSync(consumer.goppiBin, args, {
      cwd: project,
      env: environment,
      encoding: "utf8",
      timeout: 300000,
    })
    assert.equal(result.error, undefined)
    assert.equal(result.status, expected, `${args.join(" ")}\n${result.stdout}\n${result.stderr}`)
    return JSON.parse(result.stdout)
  }
  for (const scenario of nativeAcceptanceScenarioGroups.policy) {
    if (!selected.has(scenario)) continue
    // Given a freshly installed package and real immutable native runner/verifier identities.
    const project = join(root, scenario)
    const fixture = await preparePolicyProject({
      goppiBin: consumer.goppiBin,
      projectRoot: project,
      backend: "native",
      scenario: scenario === "holdout-receipt" ? "policy-better" : scenario,
      holdoutReceipt: scenario === "holdout-receipt",
      repeats: scenario === "holdout-receipt" ? selection.repeats : 1,
    })
    // When the actual CLI executes and replays through host Node children.
    const result = cli(project, [
      "cycle",
      "--for-self-improvement-gate",
      "--plan",
      fixture.plan,
      "--run",
      "native-run",
      "--json",
    ])
    assert.equal(result.status, "success")
    assert.equal(result.data.backend, "native")
    assert.equal(result.data.observed_change, scenario === "holdout-receipt" ? "better" : scenario)
    // A better run and an unchanged run have different classifications and gate exit codes.
    const [classification, qualityExitCode, comparisonResult] = GATE_RESULTS[scenario]
    assert.equal(result.data.classification, classification)
    assert.equal(result.data.quality_exit_code, qualityExitCode)
    assert.equal(result.data.comparison_result, comparisonResult)
    if (scenario === "unchanged") {
      assert.equal(result.data.comparison_result_reason, "no_observed_difference")
      assert.deepEqual(result.data.hard_failures, [], "no hard failure caused the rejection")
    }
    const gate = cli(project, ["gate", "--run", "native-run", "--json"], qualityExitCode)
    assert.equal(gate.data.classification, classification)
    const attemptsBefore = await readdir(join(project, ".goppi/native-attempts"))
    const replay = cli(project, [
      "cycle",
      "--for-self-improvement-gate",
      "--plan",
      fixture.planDigest,
      "--run",
      "native-run",
      "--json",
    ])
    assert.equal(replay.data.run_id, result.data.run_id)
    assert.deepEqual(await readdir(join(project, ".goppi/native-attempts")), attemptsBefore)
    const report = cli(project, ["report", "--run", "native-run", "--json"])
    if (scenario === "holdout-receipt") {
      assert.ok(report.data.holdout_exposure)
      if (selection.repeats > 1) {
        assert.equal(report.data.repeat_accounting.runs_per_task, selection.repeats)
      } else {
        assert.equal(report.data.repeat_accounting, undefined)
      }
    }
    // Then durable observations are real native receipts, and public views exclude private cases.
    const observations = await readdir(
      join(project, ".goppi/runs", result.data.run_id.slice(7), "native-observations"),
    )
    assert.ok(observations.length > 0)
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE_PI_HOST_(?:INPUT|VERIFIER)_EVALUATE/)
    const resultPath = join(
      project,
      ".goppi/runs",
      result.data.run_id.slice(7),
      "local-result.json",
    )
    const savedBytes = await readFile(resultPath, "utf8")
    const saved = JSON.parse(savedBytes)
    assert.ok(
      saved.observations.every(
        (item) =>
          item.receipt.schema === "goppi.native_process_receipt.v1" &&
          item.receipt.backend === "native" &&
          item.receipt.observed_pid > 0 &&
          !Object.hasOwn(item.receipt, "container_id"),
      ),
    )
    await assertAttemptReadSurfaces({
      bin: consumer.goppiBin,
      project,
      environment,
      cli,
      observations: saved.observations,
      scenario,
    })
    assert.equal(await readFile(resultPath, "utf8"), savedBytes)
    assert.deepEqual(await readdir(join(project, ".goppi/native-attempts")), attemptsBefore)
    saved.authentication_tag = `sha256:${"0".repeat(64)}`
    await writeFile(resultPath, JSON.stringify(saved))
    const tampered = cli(project, ["report", "--run", "native-run", "--json"], 3)
    assert.equal(tampered.status, "refused")
    summary.push({
      scenario,
      classification,
      gate_exit_code: qualityExitCode,
      comparison_result: comparisonResult,
      paired: report.data.accounting.paired,
      missing: report.data.accounting.missing,
      replay: true,
      tamper_refused: true,
    })
  }
  for (const scenario of nativeAcceptanceScenarioGroups.interruption) {
    if (!selected.has(scenario)) continue
    const project = join(root, scenario)
    const witness = join(root, `${scenario}.witness`)
    const fixture = await preparePolicyProject({
      goppiBin: consumer.goppiBin,
      projectRoot: project,
      backend: "native",
      controlled: true,
      witnessPath: witness,
    })
    const args = [
      "cycle",
      "--for-self-improvement-gate",
      "--plan",
      fixture.plan,
      "--run",
      "interrupted",
      scenario === "signal-int-human" ? "--human" : "--json",
    ]
    const child = spawn(consumer.goppiBin, args, {
      cwd: project,
      env: environment,
      stdio: ["ignore", "pipe", "pipe"],
    })
    active.add(child)
    const output = []
    child.stdout.on("data", (chunk) => output.push(chunk))
    child.stderr.resume()
    const exit = new Promise((resolve) =>
      child.on("exit", (code, signal) => resolve({ code, signal })),
    )
    const owned = await waitFor(async () => {
      try {
        return JSON.parse(await readFile(witness, "utf8"))
      } catch (error) {
        if (error.code === "ENOENT") return undefined
        throw error
      }
    }, "owned parent and descendant")
    assert.ok(alive(owned.pid))
    assert.ok(alive(owned.descendant))
    assert.ok(alive(sentinel.pid))
    const signal =
      scenario === "controller-kill"
        ? "SIGKILL"
        : scenario === "signal-int-human"
          ? "SIGINT"
          : "SIGTERM"
    child.kill(signal)
    const stopped = await exit
    active.delete(child)
    if (signal === "SIGKILL") assert.equal(stopped.signal, "SIGKILL")
    else assert.equal(stopped.code, signal === "SIGINT" ? 130 : 143)
    await waitFor(
      () => !alive(owned.pid) && !alive(owned.descendant),
      "owned native tree terminated",
      15000,
    )
    assert.ok(alive(sentinel.pid), "unrelated sentinel survives cancellation")
    const invocationsBefore = (await readFile(`${witness}.invocations`, "utf8")).trim().split("\n")
    const recovery = spawnSync(
      consumer.goppiBin,
      [
        "cycle",
        "--for-self-improvement-gate",
        "--plan",
        fixture.planDigest,
        "--run",
        "interrupted",
        "--json",
      ],
      { cwd: project, env: environment, encoding: "utf8", timeout: 300000 },
    )
    assert.equal(recovery.error, undefined)
    const recovered = JSON.parse(recovery.stdout)
    // The moment of the kill decides whether a complete pair is left. Without one, the recorded
    // cycle measured nothing: it exits with 3 and says so.
    const measured = recovered.data.accounting.paired > 0
    assert.equal(recovery.status, measured ? 0 : 3, `${recovery.stdout}\n${recovery.stderr}`)
    assert.equal(recovered.status, measured ? "success" : "refused")
    if (!measured) assert.equal(recovered.data.failure_code, "RUN_MEASURED_NOTHING")
    const invocationsAfter = (await readFile(`${witness}.invocations`, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    const original = JSON.parse(invocationsBefore[0])
    assert.equal(
      invocationsAfter.filter((item) => item.cwd === original.cwd).length,
      1,
      "an interrupted attempt is never spawned twice",
    )
    assert.ok(alive(sentinel.pid))
    summary.push({
      scenario,
      signal,
      owned_tree_clean: true,
      sentinel_survives: true,
      no_duplicate_attempt: true,
    })
  }
  // Manual CI runs one scenario per job, so a selected scenario that no loop above runs would
  // otherwise pass without checking anything.
  assert.deepEqual(
    summary.map((item) => item.scenario),
    selection.scenarios,
    "every selected native scenario ran",
  )
  console.log(
    JSON.stringify({
      schema: "goppi.packed_native_acceptance.v1",
      status: "passed",
      package_sha256: consumer.packageSha256,
      backend: "native",
      scenarios: summary,
      paid_provider_calls: 0,
    }),
  )
} finally {
  for (const child of active) child.kill("SIGKILL")
  sentinel.kill("SIGTERM")
  if (process.env.GOPPI_KEEP_ACCEPTANCE_FIXTURE !== "1")
    await rm(root, { recursive: true, force: true })
  else console.error(`fixture: ${root}`)
}

async function assertAttemptReadSurfaces({
  bin,
  project,
  environment,
  cli,
  observations,
  scenario,
}) {
  const args = ["run", "show", "--run", "native-run"]
  // `run show --json-envelope` prints the agent result; its subject is the command result.
  const before = cli(project, [...args, "--json-envelope"])
  assert.equal(before.schema, "goppi.agent_result.v1")
  assert.equal(before.subject.data.schema, "goppi.run_get_result.v1")
  assert.equal(Object.hasOwn(before.subject.data, "attempt_diagnostics"), false)
  const detailed = cli(project, [...args, "--include-attempts", "--json-envelope"])
  assert.equal(detailed.subject.data.schema, "goppi.run_get_result.v2")
  const { attempt_diagnostics: diagnostics, ...base } = detailed.subject.data
  assert.deepEqual({ ...base, schema: "goppi.run_get_result.v1" }, before.subject.data)
  assert.equal(diagnostics.status, "available")
  assert.equal(diagnostics.scope, "authenticated_retained_receipt_observations")
  for (const operation of ["runner", "verifier"]) {
    const receipts = observations.filter((item) => item.operation === operation)
    assert.equal(diagnostics.operations[operation].recorded_receipt_count, receipts.length)
    assert.equal(
      diagnostics.operations[operation].terminal_counts.completed_nonzero,
      receipts.filter(
        ({ receipt }) => receipt.termination_reason === "completed" && receipt.exit_code !== 0,
      ).length,
    )
  }
  if (scenario === "incomplete") {
    // The example's candidate runner kills its own process for its one case, which stays missing.
    assert.equal(diagnostics.operations.runner.terminal_counts.signaled, 1)
    assert.deepEqual(diagnostics.operations.runner.signals, [{ signal: "SIGKILL", count: 1 }])
    assert.equal(diagnostics.operations.runner.terminal_counts.completed_nonzero, 0)
    assert.equal(diagnostics.evaluated_evidence.missing_units.total, 1)
    assert.equal(diagnostics.evaluated_evidence.missing_units.by_reason.infra, 1)
  }
  if (scenario === "worse") {
    assert.equal(diagnostics.operations.runner.terminal_counts.completed_nonzero, 0)
    assert.equal(diagnostics.operations.verifier.terminal_counts.completed_nonzero, 0)
    assert.equal(diagnostics.evaluated_evidence.endpoint_failures.total, 0)
    assert.equal(detailed.subject.data.view.observed_change, "worse")
  }
  assert.doesNotMatch(JSON.stringify(diagnostics), /PRIVATE_PI_HOST_|sha256:|observed_pid/)
  const human = spawnSync(bin, [...args, "--include-attempts", "--human"], {
    cwd: project,
    env: environment,
    encoding: "utf8",
    timeout: 300000,
  })
  assert.equal(human.error, undefined)
  assert.equal(human.status, 0, human.stderr)
  const client = openMcpClient(bin, project)
  try {
    const response = await client.request("tools/call", {
      name: "goppi_get_run",
      arguments: { run_alias: "native-run", include_attempts: true },
    })
    assert.equal(response.error, undefined)
    assert.notEqual(response.result.isError, true)
    assert.deepEqual(response.result.structuredContent, detailed)
    // The text is the printable serialized result (R2), and its summary is the first line --human
    // prints.
    assert.equal(response.result.content.length, 1)
    assert.equal(response.result.content[0].type, "text")
    assert.deepEqual(JSON.parse(response.result.content[0].text), response.result.structuredContent)
    assert.doesNotMatch(response.result.content[0].text, /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u)
    assert.equal(human.stdout.split("\n", 1)[0], detailed.summary)
    assert.equal(detailed.verdict.kind, "run_classification")
    assert.equal(detailed.verdict.authority, "local_result_authenticated")
    assert.equal(detailed.verdict.value, detailed.subject.data.view.classification)
    assert.equal(detailed.limits.merge_authorized, false)
    const ordinary = await client.request("tools/call", {
      name: "goppi_get_run",
      arguments: { run_alias: "native-run" },
    })
    assert.deepEqual(ordinary.result.structuredContent, before)
    const state = await client.request("tools/call", {
      name: "goppi_get_execution_state",
      arguments: { run_alias: "native-run", include_attempts: true },
    })
    assert.ok(state.error || state.result?.isError === true)
  } finally {
    await client.close()
  }
  assert.deepEqual(cli(project, [...args, "--json-envelope"]), before)
  const identifiers = cli(project, ["run", "diagnose", "--run", "native-run", "--json-envelope"])
  assert.equal(identifiers.data.schema, "goppi.diagnostic_bundle.v1")
  assert.equal(Object.hasOwn(identifiers.data, "attempt_diagnostics"), false)
}
function alive(pid) {
  if (pid === undefined) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error.code === "ESRCH") return false
    throw error
  }
}
async function waitFor(check, label, timeout = 45000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const result = await check()
    if (result) return result
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`Timed out: ${label}`)
}
