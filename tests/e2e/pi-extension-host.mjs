import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { isSupportedNodeVersion, supportedNodeText } from "../../scripts/supported-node.mjs"
import { PI_COMMANDS } from "./installed-surface.mjs"
import { openMcpClient } from "./mcp-client.mjs"
import {
  attemptIds,
  cleanupOwnedContainers,
  containerExists,
  copyHostDriver,
  dockerExecutable,
  installPackedPiConsumer,
  installUserPi,
  pathExists,
  preparePolicyProject,
  readAttempt,
  readRunReservation,
  readRunResult,
  removeContainer,
  startSentinel,
  waitForActiveDockerAttempt,
} from "./pi-host-fixture.mjs"

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url))
assert.equal(Reflect.get(process.env, "GOPPI_DOCKER_TESTS"), "1")
assert.ok(
  isSupportedNodeVersion(process.version),
  `Pi host acceptance requires ${supportedNodeText}`,
)

const temporaryRoot = await mkdtemp(join(tmpdir(), "goppi-pi-extension-host-"))
const originalDockerExecutable = Reflect.get(process.env, "GOPPI_DOCKER_EXECUTABLE")
const docker = dockerExecutable()
const sentinels = new Set()
const hosts = new Set()
const projectRoots = new Set()
let authGuard
let summary

try {
  execFileSync(docker, ["info"], { stdio: "pipe", timeout: 30_000 })
  const consumer = await installPackedPiConsumer(repositoryRoot, temporaryRoot)
  const { piPackageRoot } = await installUserPi(repositoryRoot, consumer.consumerRoot)
  await copyHostDriver(repositoryRoot, consumer.consumerRoot)
  const piVersion = JSON.parse(await readFile(join(piPackageRoot, "package.json"), "utf8")).version
  assert.equal(piVersion, "1.8.0")
  const sdk = await import(pathToFileURL(join(consumer.consumerRoot, "pi-host-sdk.mjs")).href)
  authGuard = sdk.guardModelRuntimeAuth()

  const evaluateSummary = await exerciseEvaluateAndReport(consumer, sdk)
  const cancelSummary = await exerciseCancelRecoveryAndShutdown(
    consumer,
    sdk,
    evaluateSummary.first_held_out_case_id,
  )
  summary = {
    schema: "goppi.pi_extension_host_acceptance.v1",
    package: consumer.tarball,
    pi_version: piVersion,
    node: process.version,
    evaluate: evaluateSummary,
    cancellation: cancelSummary,
    status: "passed",
  }
} finally {
  try {
    if (originalDockerExecutable === undefined) delete process.env.GOPPI_DOCKER_EXECUTABLE
    else process.env.GOPPI_DOCKER_EXECUTABLE = originalDockerExecutable
    for (const host of hosts) await host.close().catch(() => {})
    for (const sentinel of sentinels) removeContainer(docker, sentinel)
    await cleanupOwnedContainers(docker, projectRoots)
  } finally {
    try {
      await rm(temporaryRoot, { recursive: true, force: true })
    } finally {
      authGuard?.restore()
      authGuard?.assertNoCalls()
    }
  }
}

console.log(JSON.stringify({ ...summary, guarded_model_runtime_calls: 0 }))

async function exerciseEvaluateAndReport(consumer, sdk) {
  const projectRoot = join(temporaryRoot, "evaluate-project")
  projectRoots.add(projectRoot)
  const fixture = await preparePolicyProject({
    backend: "docker",
    goppiBin: consumer.goppiBin,
    projectRoot,
    holdoutReceipt: true,
    // This installed-host smoke lowers its test-only information floor to one pair and omits the
    // held-in statistical gate so every stage runs. The separate full matrix retains the original
    // policy and owns statistical claims; this fixture owns host and evidence wiring.
    casesPerSplit: 1,
  })
  const host = await newHost(consumer, sdk, projectRoot, "agent-evaluate")
  assert.deepEqual(host.commandNames(), PI_COMMANDS.toSorted())

  const evaluateMessage = await within(
    host.prompt(
      `/goppi-evaluate --docker-plan ${fixture.plan} --for-self-improvement-gate --run pi-host-evaluate`,
    ),
    300_000,
    "Pi evaluate",
  )
  const evaluate = sdk.resultMessage(evaluateMessage)
  assert.equal(evaluate.command, "cycle")
  assert.equal(evaluate.status, "success")
  assert.equal(evaluate.code, "COMMAND_COMPLETED")
  assert.equal(evaluate.data.schema, "goppi.local_run_view.v6")
  assert.equal(evaluate.data.holdout_exposure.status, "recorded")
  assert.equal(evaluate.data.holdout_exposure.scan_status, "scan_complete")
  assert.equal(evaluate.data.holdout_exposure.actual_workload_reads, "not_measured")
  assert.equal(evaluate.data.holdout_exposure.freshness, "not_established")
  assert.equal(evaluate.data.profile, "synthetic_conformance")
  assert.equal(evaluate.data.classification, "indeterminate")
  assert.equal(evaluate.data.quality_exit_code, 2)
  assert.equal(evaluate.data.accounting.paired, 3)
  assert.equal(evaluate.data.accounting.missing, 0)
  assert.deepEqual(pickCriteria(evaluate.data.criteria), {
    primary_metric: "paired_binary_task_success_rate",
    minimum_meaningful_improvement: 0.05,
    non_inferiority_margin: 0.1,
    alpha: 0.05,
    method: "paired_binary_score_v1",
  })
  assert.match(evaluateMessage.content, /Run: pi-host-evaluate \(sha256:[a-f0-9]{64}\)/u)
  assert.match(evaluateMessage.content, /Pairs: 3; missing: 0/u)
  assert.match(evaluateMessage.content, /Primary metric: paired_binary_task_success_rate/u)
  assert.match(evaluateMessage.content, /Held-out exposure: recorded \(sha256:[a-f0-9]{64}\)/u)
  assert.match(
    evaluateMessage.content,
    /Actual workload reads of released held-out material are not measured/u,
  )
  assertNoCanaries(evaluateMessage, fixture.canaries)
  sdk.assertStatusCleared(host)

  const run = await readRunResult(projectRoot, evaluate.data.run_id)
  assert.equal(run.observations.length, 12)
  assert.equal(new Set(run.observations.map(({ receipt }) => receipt.attempt_id)).size, 12)
  assert.deepEqual(
    run.cycle.stage_artifacts.map(({ stage }) => stage),
    ["same_batch", "held_in", "held_out"],
  )
  for (const stage of run.cycle.stage_artifacts)
    assert.ok(stage.execution_attestation.case_ids.length > 0, `${stage.stage} must retain cases`)
  const attemptsBeforeReport = await attemptIds(projectRoot)
  process.env.GOPPI_DOCKER_EXECUTABLE = "/goppi/pi-host-missing-docker"
  const mcp = openMcpClient(consumer.goppiBin, projectRoot, { allowExecution: true })
  try {
    const replay = await mcp.request("tools/call", {
      name: "goppi_evaluate_plan",
      arguments: {
        plan: fixture.plan,
        for_self_improvement_gate: true,
        run_alias: "pi-host-evaluate",
      },
    })
    assert.equal(replay.result.resultType, "complete")
    assert.equal(replay.result.isError, undefined)
    // The MCP agent result wraps the same command result Pi received as its subject.
    assert.deepEqual(replay.result.structuredContent.subject, evaluate)
    assert.equal(replay.result.structuredContent.verdict.value, evaluate.data.classification)
    const stored = await mcp.request("tools/call", {
      name: "goppi_get_run",
      arguments: { run_alias: "pi-host-evaluate" },
    })
    const storedData = stored.result.structuredContent.subject.data
    assert.equal(storedData.view.run_id, evaluate.data.run_id)
    assert.equal(storedData.view.schema, "goppi.local_run_view.v6")
    assertNoCanaries(mcp.frames, fixture.canaries)
    assert.deepEqual(await attemptIds(projectRoot), attemptsBeforeReport)
  } finally {
    await mcp.close()
  }
  const listMessage = await within(host.prompt("/goppi-runs"), 60_000, "Pi run list")
  const listed = sdk.resultMessage(listMessage)
  assert.equal(listed.status, "success")
  assert.equal(listed.data.schema, "goppi.run_list_result.v1")
  assert.ok(listed.data.items.some((item) => item.run_alias === "pi-host-evaluate"))
  assertNoCanaries(listMessage, fixture.canaries)
  const showMessage = await within(
    host.prompt("/goppi-runs show --run pi-host-evaluate"),
    60_000,
    "Pi run show",
  )
  const shown = sdk.resultMessage(showMessage)
  assert.equal(shown.status, "success")
  assert.equal(shown.data.view.run_id, evaluate.data.run_id)
  assert.match(showMessage.content, /Known exact overlap: 0 of \d+ held-out cases/u)
  assert.equal(shown.data.activity, "unknown")
  assertNoCanaries(showMessage, fixture.canaries)
  assert.deepEqual(await attemptIds(projectRoot), attemptsBeforeReport)
  const reportMessage = await within(
    host.prompt("/goppi-report --run pi-host-evaluate"),
    60_000,
    "Pi report",
  )
  const report = sdk.resultMessage(reportMessage)
  assert.equal(report.command, "report")
  assert.equal(report.status, "success")
  assert.equal(report.data.run_id, evaluate.data.run_id)
  assert.equal(report.data.classification, evaluate.data.classification)
  assert.deepEqual(pickCriteria(report.data.criteria), pickCriteria(evaluate.data.criteria))
  assert.deepEqual(await attemptIds(projectRoot), attemptsBeforeReport)
  assertNoCanaries(reportMessage, fixture.canaries)
  sdk.assertStatusCleared(host)

  await host.close()
  hosts.delete(host)
  const fresh = await newHost(consumer, sdk, projectRoot, "agent-evaluate-report")
  const freshAttempts = await attemptIds(projectRoot)
  const freshReportMessage = await within(
    fresh.prompt("/goppi-report --run pi-host-evaluate"),
    60_000,
    "fresh Pi report",
  )
  const freshReport = sdk.resultMessage(freshReportMessage)
  assert.equal(freshReport.data.run_id, evaluate.data.run_id)
  assert.deepEqual(freshReport.data.holdout_exposure, report.data.holdout_exposure)
  assert.deepEqual(await attemptIds(projectRoot), freshAttempts)
  assertNoCanaries(freshReportMessage, fixture.canaries)
  assert.deepEqual(host.errors, [])
  assert.deepEqual(fresh.errors, [])
  await fresh.close()
  hosts.delete(fresh)
  restoreDockerExecutable()

  const heldOutStage = run.cycle.stage_artifacts.find((artifact) => artifact.stage === "held_out")
  assert.equal(run.holdout_exposure.status, "recorded")
  assert.equal(run.holdout_exposure.receipt_digest, evaluate.data.holdout_exposure.receipt_digest)
  return {
    commands: 6,
    mcp_completed_replay: true,
    first_held_out_case_id: heldOutStage.execution_attestation.case_ids[0],
    held_out_receipt: "recorded",
    run_id: evaluate.data.run_id,
    classification: evaluate.data.classification,
    paired: evaluate.data.accounting.paired,
    observations: run.observations.length,
    report_new_attempts: 0,
  }
}

async function exerciseCancelRecoveryAndShutdown(consumer, sdk, slowHeldOutCaseId) {
  const projectRoot = join(temporaryRoot, "cancel-project")
  projectRoots.add(projectRoot)
  const fixture = await preparePolicyProject({
    backend: "docker",
    goppiBin: consumer.goppiBin,
    projectRoot,
    controlled: true,
    holdoutReceipt: true,
    slowCaseIds: [slowHeldOutCaseId],
    casesPerSplit: 1,
  })
  assert.ok(
    fixture.caseIds.includes(slowHeldOutCaseId),
    "cancel fixture must retain the previous held-out slow case",
  )
  const sentinel = `goppi-pi-host-sentinel-${process.pid}`
  startSentinel(docker, fixture.runnerImage, sentinel)
  sentinels.add(sentinel)
  assert.equal(containerExists(docker, sentinel), true)

  for (const signal of [undefined, "SIGTERM"]) {
    const alias = signal === undefined ? "mcp-eof" : "mcp-sigterm"
    const before = await attemptIds(projectRoot)
    const client = openMcpClient(consumer.goppiBin, projectRoot, { allowExecution: true })
    const request = client
      .request("tools/call", {
        name: "goppi_evaluate_plan",
        arguments: { plan: fixture.plan, for_self_improvement_gate: true, run_alias: alias },
      })
      .catch((error) => error)
    const attempt = await waitForActiveDockerAttempt(projectRoot, before)
    await client.close(signal)
    assert.ok((await request) instanceof Error, "closed request must not receive a late result")
    const terminal = await readAttempt(projectRoot, attempt.attemptId)
    assert.equal(terminal.receipt.termination_reason, "aborted")
    assert.equal(containerExists(docker, attempt.container.container_id), false)
    assert.equal(containerExists(docker, sentinel), true)
    assert.equal((await attemptIds(projectRoot)).size, before.size + 1)
    assertNoCanaries(client.frames, fixture.canaries)
  }

  const host = await newHost(consumer, sdk, projectRoot, "agent-cancel")
  const beforeCancel = await attemptIds(projectRoot)
  const evaluatePromise = within(
    host.prompt(
      `/goppi-evaluate --docker-plan ${fixture.plan} --for-self-improvement-gate --run cancel-a`,
    ),
    90_000,
    "cancelled Pi evaluate",
  )
  const active = await waitForActiveDockerAttempt(projectRoot, beforeCancel)
  assert.equal(containerExists(docker, active.container.container_id), true)
  const cancelMessage = await within(
    host.prompt("/goppi-cancel --run cancel-a"),
    90_000,
    "Pi cancel",
  )
  assert.equal(cancelMessage.customType, "goppi-cancel")
  assert.equal(cancelMessage.display, true)
  assert.equal(cancelMessage.details.run_alias, "cancel-a")
  assert.equal(cancelMessage.details.status, "cancelled")
  const cancelledMessage = await evaluatePromise
  const cancelled = sdk.resultMessage(cancelledMessage)
  assert.equal(cancelled.status, "refused")
  assert.equal(cancelled.code, "COMMAND_FAILED")
  assert.equal(cancelled.exit_code, 3)
  assert.equal(cancelled.data.failure_code, "LOCAL_EXECUTION_CANCELLED")
  for (const field of ["classification", "quality_exit_code", "command_completed", "run_id"]) {
    assert.equal(Reflect.has(cancelled.data, field), false, `cancel failure must omit ${field}`)
  }
  assert.match(cancelledMessage.content, /LOCAL_EXECUTION_CANCELLED/u)
  const cancelledAttempt = await readAttempt(projectRoot, active.attemptId)
  assert.equal(cancelledAttempt.receipt.termination_reason, "aborted")
  assert.equal(cancelledAttempt.cleanup.container_id, active.container.container_id)
  assert.equal(containerExists(docker, active.container.container_id), false)
  assert.equal(containerExists(docker, sentinel), true)
  const afterCancel = await attemptIds(projectRoot)
  assert.equal(afterCancel.size, beforeCancel.size + 1, "cancel must prevent a later attempt")
  const reservation = await readRunReservation(projectRoot, "cancel-a")
  const resultPath = join(
    projectRoot,
    `.goppi/runs/${reservation.run_id.slice("sha256:".length)}/local-result.json`,
  )
  assert.equal(
    await pathExists(resultPath),
    false,
    "cancelled evaluation must not seal a final run",
  )
  assertNoSealedStage(projectRoot, reservation.run_id)
  assertNoCanaries(cancelledMessage, fixture.canaries)
  sdk.assertStatusCleared(host)
  await host.close()
  hosts.delete(host)

  const fresh = await newHost(consumer, sdk, projectRoot, "agent-cancel-recovery")
  const retryMessage = await within(
    fresh.prompt(
      `/goppi-evaluate --docker-plan ${fixture.planDigest} --for-self-improvement-gate --run cancel-a`,
    ),
    300_000,
    "fresh Pi recovery",
  )
  const retry = sdk.resultMessage(retryMessage)
  // The cancelled attempt is reused, so no case has an outcome for both versions: the run is stored,
  // but the command is refused.
  assert.equal(retry.status, "refused")
  assert.equal(retry.exit_code, 3)
  assert.equal(retry.data.failure_code, "RUN_MEASURED_NOTHING")
  assert.ok(["incomplete", "indeterminate"].includes(retry.data.classification))
  assert.equal(retry.data.accounting.paired, 0)
  assert.ok(retry.data.accounting.missing > 0)
  const recovered = await readRunResult(projectRoot, retry.data.run_id)
  const matchingAborted = recovered.observations.filter(
    ({ receipt }) => receipt.attempt_id === active.attemptId,
  )
  assert.equal(matchingAborted.length, 1, "cancelled terminal attempt must be reused exactly once")
  assert.equal(matchingAborted[0].receipt.termination_reason, "aborted")
  assert.equal(
    new Set(recovered.observations.map(({ receipt }) => receipt.attempt_id)).size,
    recovered.observations.length,
  )
  assert.ok(recovered.observations.every((observation) => observation.usage === undefined))
  assertNoCanaries(retryMessage, fixture.canaries)

  const beforeRecoveryReport = await attemptIds(projectRoot)
  process.env.GOPPI_DOCKER_EXECUTABLE = "/goppi/pi-host-missing-docker"
  const reportMessage = await within(
    fresh.prompt("/goppi-report --run cancel-a"),
    60_000,
    "recovery report",
  )
  const report = sdk.resultMessage(reportMessage)
  assert.equal(report.status, "success")
  assert.equal(report.data.run_id, retry.data.run_id)
  assert.deepEqual(await attemptIds(projectRoot), beforeRecoveryReport)
  assertNoCanaries(reportMessage, fixture.canaries)

  const stored = await readFile(resultPath, "utf8")
  const tampered = JSON.parse(stored)
  tampered.authentication_tag = `sha256:${"0".repeat(64)}`
  await writeFile(resultPath, JSON.stringify(tampered))
  const tamperedMessage = await within(
    fresh.prompt("/goppi-report --run cancel-a"),
    60_000,
    "tampered report",
  )
  const refused = sdk.resultMessage(tamperedMessage)
  assert.equal(refused.status, "refused")
  assert.notEqual(refused.exit_code, 0)
  await writeFile(resultPath, stored)
  await fresh.close()
  hosts.delete(fresh)
  restoreDockerExecutable()

  const shutdown = await newHost(consumer, sdk, projectRoot, "agent-shutdown")
  const beforeShutdown = await attemptIds(projectRoot)
  const shutdownEvaluation = shutdown.session.prompt(
    `/goppi-evaluate --docker-plan ${fixture.plan} --for-self-improvement-gate --run shutdown-a`,
  )
  const shutdownActive = await waitForActiveDockerAttempt(projectRoot, beforeShutdown)
  await within(shutdown.session.reload(), 90_000, "Pi session shutdown")
  await within(shutdownEvaluation, 90_000, "shutdown evaluation settlement")
  const shutdownAttempt = await readAttempt(projectRoot, shutdownActive.attemptId)
  assert.equal(shutdownAttempt.receipt.termination_reason, "aborted")
  assert.equal(containerExists(docker, shutdownActive.container.container_id), false)
  const shutdownReservation = await readRunReservation(projectRoot, "shutdown-a")
  assert.equal(
    (await attemptIds(projectRoot)).size,
    beforeShutdown.size + 1,
    "session shutdown must prevent a later attempt",
  )
  await assertNoSealedStage(projectRoot, shutdownReservation.run_id)
  assert.equal(
    await pathExists(
      join(
        projectRoot,
        `.goppi/runs/${shutdownReservation.run_id.slice("sha256:".length)}/local-result.json`,
      ),
    ),
    false,
  )
  assert.equal(containerExists(docker, sentinel), true)
  assert.deepEqual(host.errors, [])
  assert.deepEqual(fresh.errors, [])
  assert.deepEqual(shutdown.errors, [])
  await shutdown.close()
  hosts.delete(shutdown)

  const heldOut = await exerciseHeldOutCancellation(consumer, sdk, projectRoot, fixture)
  assert.equal(containerExists(docker, sentinel), true)

  removeContainer(docker, sentinel)
  sentinels.delete(sentinel)
  return {
    held_out: heldOut,
    cancelled_attempt: active.attemptId,
    durable_termination: cancelledAttempt.receipt.termination_reason,
    recovered_classification: retry.data.classification,
    recovered_missing: retry.data.accounting.missing,
    report_new_attempts: 0,
    tamper_refused: true,
    shutdown_cancelled: true,
    sentinel_preserved: true,
  }
}

/**
 * Cancels a plan-v4 run during its held-out stage, then resumes it in a fresh Pi
 * session: the receipt published before release is reused byte-for-byte, every
 * exposure receipt belongs to a reserved run, and a tampered receipt is refused.
 */
async function exerciseHeldOutCancellation(consumer, sdk, projectRoot, fixture) {
  const alias = "cancel-held-out"
  const host = await newHost(consumer, sdk, projectRoot, "agent-held-out-cancel")
  const evaluatePromise = within(
    host.prompt(
      `/goppi-evaluate --docker-plan ${fixture.plan} --for-self-improvement-gate --run ${alias}`,
    ),
    300_000,
    "held-out Pi evaluate",
  )
  const reservation = await eventually(() => readRunReservation(projectRoot, alias), 60_000)
  const receiptPath = join(
    projectRoot,
    ".goppi/holdout-exposures",
    reservation.run_id.slice("sha256:".length),
    "receipt.json",
  )
  await eventually(() => stat(receiptPath), 240_000)
  const active = await waitForActiveDockerAttempt(
    projectRoot,
    await attemptIds(projectRoot),
    120_000,
  )
  const cancelMessage = await within(
    host.prompt(`/goppi-cancel --run ${alias}`),
    90_000,
    "held-out Pi cancel",
  )
  assert.equal(cancelMessage.details.status, "cancelled")
  const cancelled = sdk.resultMessage(await evaluatePromise)
  assert.equal(cancelled.data.failure_code, "LOCAL_EXECUTION_CANCELLED")
  assert.equal(
    (await readAttempt(projectRoot, active.attemptId)).receipt.termination_reason,
    "aborted",
  )
  assert.equal(
    await pathExists(
      join(
        projectRoot,
        `.goppi/runs/${reservation.run_id.slice("sha256:".length)}/local-result.json`,
      ),
    ),
    false,
    "a cancelled held-out stage must not seal a final run",
  )
  const published = await receiptIdentity(receiptPath)
  sdk.assertStatusCleared(host)
  await host.close()
  hosts.delete(host)

  const fresh = await newHost(consumer, sdk, projectRoot, "agent-held-out-resume")
  const resumedMessage = await within(
    fresh.prompt(
      `/goppi-evaluate --docker-plan ${fixture.planDigest} --for-self-improvement-gate --run ${alias}`,
    ),
    300_000,
    "held-out Pi resume",
  )
  const resumed = sdk.resultMessage(resumedMessage)
  assert.equal(resumed.status, "success")
  assert.equal(resumed.data.schema, "goppi.local_run_view.v6")
  assert.equal(resumed.data.holdout_exposure.status, "recorded")
  assert.deepEqual(await receiptIdentity(receiptPath), published, "resume must reuse the receipt")
  assert.equal(
    resumed.data.holdout_exposure.receipt_digest,
    JSON.parse(await readFile(receiptPath, "utf8")).content_digest,
  )
  const reservedRuns = new Set()
  for (const name of await readdir(join(projectRoot, ".goppi/runs/by-alias")))
    reservedRuns.add(
      (await readRunReservation(projectRoot, name.slice(0, -5))).run_id.slice("sha256:".length),
    )
  for (const directory of await readdir(join(projectRoot, ".goppi/holdout-exposures"))) {
    assert.ok(reservedRuns.has(directory), "every exposure receipt must belong to a reserved run")
    assert.deepEqual(await readdir(join(projectRoot, ".goppi/holdout-exposures", directory)), [
      "receipt.json",
    ])
  }
  assertNoCanaries(resumedMessage, fixture.canaries)
  assertNoCanaries(await readFile(receiptPath, "utf8"), fixture.canaries)

  process.env.GOPPI_DOCKER_EXECUTABLE = "/goppi/pi-host-missing-docker"
  const original = await readFile(receiptPath, "utf8")
  await writeFile(receiptPath, original.replace('"held_out"', '"held_in"'))
  const refused = sdk.resultMessage(
    await within(fresh.prompt(`/goppi-report --run ${alias}`), 60_000, "tampered receipt report"),
  )
  assert.equal(refused.status, "refused")
  assert.equal(refused.data.failure_code, "LOCAL_HOLDOUT_EXPOSURE_BINDING_INVALID")
  await writeFile(receiptPath, original)
  const restored = sdk.resultMessage(
    await within(fresh.prompt(`/goppi-report --run ${alias}`), 60_000, "restored receipt report"),
  )
  assert.equal(restored.status, "success")
  restoreDockerExecutable()
  assert.deepEqual(fresh.errors, [])
  await fresh.close()
  hosts.delete(fresh)
  return {
    cancelled_attempt: active.attemptId,
    receipt_reused_after_resume: true,
    resumed_classification: resumed.data.classification,
    tamper_refused: true,
  }
}

async function receiptIdentity(path) {
  const stats = await stat(path)
  return { ino: stats.ino, mtimeMs: stats.mtimeMs, bytes: await readFile(path, "utf8") }
}

async function eventually(read, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (true) {
    try {
      return await read()
    } catch (cause) {
      if (cause?.code !== "ENOENT" || Date.now() > deadline) throw cause
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

async function newHost(consumer, sdk, projectRoot, agentName) {
  const agentDir = join(temporaryRoot, agentName)
  await mkdir(agentDir)
  const host = await sdk.createPiHost({
    cwd: projectRoot,
    agentDir,
    extensionPath: consumer.extensionPath,
  })
  hosts.add(host)
  return host
}

function pickCriteria(criteria) {
  return {
    primary_metric: criteria.primary_metric,
    minimum_meaningful_improvement: criteria.minimum_meaningful_improvement,
    non_inferiority_margin: criteria.non_inferiority_margin,
    alpha: criteria.alpha,
    method: criteria.method,
  }
}

function assertNoCanaries(message, canaries) {
  const serialized = JSON.stringify(message)
  assert.equal(serialized.includes(canaries.input), false)
  assert.equal(serialized.includes(canaries.verifier), false)
}

async function assertNoSealedStage(projectRoot, runId) {
  const stageRoot = join(projectRoot, ".goppi/runs", runId.slice("sha256:".length), "local-stages")
  assert.equal(await jsonFileCount(stageRoot), 0, "cancelled stage must not be sealed")
}

async function jsonFileCount(root) {
  let count = 0
  for (const entry of await optionalEntries(root)) {
    const path = join(root, entry.name)
    if (entry.isDirectory()) count += await jsonFileCount(path)
    else if (entry.isFile() && entry.name.endsWith(".json")) count += 1
  }
  return count
}

async function optionalEntries(path) {
  try {
    return await readdir(path, { withFileTypes: true })
  } catch (cause) {
    if (cause?.code === "ENOENT") return []
    throw cause
  }
}

function restoreDockerExecutable() {
  if (originalDockerExecutable === undefined) delete process.env.GOPPI_DOCKER_EXECUTABLE
  else process.env.GOPPI_DOCKER_EXECUTABLE = originalDockerExecutable
}

async function within(promise, timeoutMs, label) {
  let timeout
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error(`${label} timed out after ${timeoutMs} ms`)),
          timeoutMs,
        )
      }),
    ])
  } finally {
    clearTimeout(timeout)
  }
}
