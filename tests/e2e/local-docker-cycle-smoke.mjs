import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { fileURLToPath } from "node:url"
import { isSupportedNodeVersion, supportedNodeText } from "../../scripts/supported-node.mjs"
import { installConsumerDependencies } from "./consumer-install.mjs"
import { releaseTarballIn } from "./release-tarball.mjs"

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url))
const dockerEnabled = Reflect.get(process.env, "GOPPI_DOCKER_TESTS")
assert.equal(
  dockerEnabled,
  "1",
  "Set GOPPI_DOCKER_TESTS=1 to run the explicit packaged Docker acceptance lane.",
)
assert.ok(
  isSupportedNodeVersion(process.version),
  `packaged Docker acceptance requires ${supportedNodeText}`,
)

const temporaryRoot = await mkdtemp(join(tmpdir(), "goppi-packaged-docker-cycle-"))
const summaries = []
const repeats = Number(Reflect.get(process.env, "GOPPI_ACCEPTANCE_REPEATS") ?? "1")
assert.ok(repeats === 1 || repeats === 2, "Acceptance exercises one or two repeats")
try {
  await releaseTarballIn(repositoryRoot, temporaryRoot)
  const tarball = await findTarball(temporaryRoot)
  const packageConsumer = join(temporaryRoot, "package-consumer")
  await mkdir(packageConsumer)
  await writeFile(
    join(packageConsumer, "package.json"),
    JSON.stringify({
      name: "goppi-packaged-docker-acceptance",
      private: true,
      dependencies: { "@ntts9990/goppi": `file:../${basename(tarball)}` },
    }),
  )
  installConsumerDependencies(packageConsumer)
  const bin = join(packageConsumer, "node_modules/.bin/goppi")
  const scenarios = selectedScenarios()
  for (const scenario of scenarios) {
    console.log(JSON.stringify({ phase: "scenario_started", scenario }))
    const summary =
      scenario === "holdout-receipt"
        ? await runHoldoutReceiptScenario(bin)
        : scenario === "signal-int-human" || scenario === "signal-term-json"
          ? await runSignalScenario(bin, scenario)
          : await runScenario(bin, scenario)
    summaries.push(summary)
    console.log(JSON.stringify({ phase: "scenario_passed", ...summary }))
  }

  console.log(
    JSON.stringify({
      schema: "goppi.packaged_docker_acceptance.v1",
      package: basename(tarball),
      package_sha256: createHash("sha256")
        .update(await readFile(tarball))
        .digest("hex"),
      node: process.version,
      scenarios: summaries,
      status: "passed",
    }),
  )
} finally {
  await rm(temporaryRoot, { recursive: true, force: true })
}

async function runScenario(bin, scenario) {
  const expectedChange = scenario === "policy-better" ? "better" : scenario
  const root = join(temporaryRoot, `scenario-${scenario}`)
  await mkdir(root)
  const environment = cleanEnvironment()
  const { example, sealed, authoringPath, taskRunnerPath, canaries } = await prepareExample(
    bin,
    root,
    environment,
    scenario,
  )
  const { inputCanary, verifierCanary, rawOutputCanary } = canaries

  const alias = `${scenario}-main`
  let cycleInvocation
  let concurrentStatuses = []
  if (scenario === "better" && repeats === 1) {
    const concurrent = await Promise.all([
      invokeAsync(bin, root, environment, [
        "cycle",
        "--for-self-improvement-gate",
        "--docker-plan",
        sealed.alias,
        "--run",
        alias,
        "--json",
      ]),
      invokeAsync(bin, root, environment, [
        "cycle",
        "--for-self-improvement-gate",
        "--docker-plan",
        sealed.alias,
        "--run",
        alias,
        "--json",
      ]),
    ])
    concurrentStatuses = concurrent.map((result) => result.status).sort()
    const completed = concurrent.find((result) => result.status === 0)
    assert.notEqual(completed, undefined, "one same-alias controller must complete")
    // The alias's execution claim lets one controller run it. The other is refused before it
    // prepares or runs anything, or replays the sealed run if it began after the first finished.
    for (const result of concurrent)
      if (result.status !== 0) {
        assert.equal(result.status, 3, `${result.stdout}\n${result.stderr}`)
        assert.equal(result.json.data.failure_code, "LOCAL_EVALUATION_ALREADY_RUNNING")
      }
    assert.deepEqual(await claimRecords(root, alias), [
      "00000000-claimed.json",
      "00000000-released.json",
    ])
    cycleInvocation = completed
  } else {
    cycleInvocation = invoke(bin, root, environment, [
      "cycle",
      "--for-self-improvement-gate",
      "--docker-plan",
      sealed.alias,
      "--run",
      alias,
      "--json",
    ])
  }
  const cycle = successful(cycleInvocation)
  assert.equal(cycle.data.schema, "goppi.local_run_view.v6")
  assert.equal(cycle.data.action, "cycle")
  assert.equal(cycle.data.command_completed, true)
  assert.equal(cycle.data.profile, "synthetic_conformance")
  await reportMissingUnits(root, cycle.data, scenario)
  assert.equal(cycle.data.observed_change, expectedChange)
  assert.equal(cycle.data.accounting.cost.status, "not_measured")
  // A receipt without a start time (Docker never reported the container started) leaves the
  // duration unmeasured; name those receipts, the steps their attempts journaled and the journaled
  // cause of an unstarted container (or its unrecorded mark), so a failure shows which and why.
  if (cycle.data.accounting.duration.status !== "measured") {
    const unmeasured = (await dockerObservations(root, cycle.data.run_id)).filter(
      ({ receipt }) => receipt.duration_ms === null,
    )
    const journals = await Promise.all(
      unmeasured.map(async ({ receipt }) => {
        const directory = join(root, ".goppi/docker-attempts", receipt.attempt_id)
        const journal = await readdir(directory).catch((cause) => `unreadable: ${cause?.code}`)
        // Both records hold only a step, a reason and codes, never Docker's own text.
        const record = (name) =>
          readFile(join(directory, name), "utf8").then(
            (text) => JSON.parse(text),
            () => null,
          )
        const cause = await record("27-unstarted-cause.json")
        const unrecorded = await record("28-unstarted-cause-unrecorded.json")
        return { journal, cause, unrecorded }
      }),
    )
    assert.fail(
      `duration not measured: ${JSON.stringify(unmeasured.map(({ operation, receipt }, index) => ({ operation, receipt, ...journals[index] })))}`,
    )
  }
  assert.ok(
    cycle.data.limitations.some((limitation) => limitation.includes("Synthetic conformance only")),
  )
  if (expectedChange === "better") {
    assert.equal(cycle.data.classification, "improvement_observed")
    assert.equal(cycle.data.quality_exit_code, 4)
    assert.equal(cycle.data.comparison_result, "better")
    assert.equal(cycle.data.accounting.paired, 36)
    assert.equal(cycle.data.accounting.missing, 0)
    if (repeats === 2) {
      assert.equal(cycle.data.repeat_accounting.runs_per_task, 2)
      assert.equal(cycle.data.repeat_accounting.all_complete_pairs, 72)
      assert.equal(cycle.data.repeat_accounting.runner_attempts, 144)
      assert.equal(cycle.data.repeat_accounting.verifier_attempts, 144)
    }
  }
  if (scenario === "policy-better") {
    assert.equal(cycle.data.criteria.primary_metric, "paired_binary_task_success_rate")
    assert.equal(cycle.data.criteria.minimum_meaningful_improvement, 0.05)
    assert.equal(cycle.data.criteria.non_inferiority_margin, 0.1)
    assert.equal(cycle.data.criteria.alpha, 0.05)
    assert.equal(cycle.data.criteria.method, "paired_binary_score_v1")
  }
  if (scenario === "incomplete") {
    assert.equal(cycle.data.classification, "incomplete")
    assert.equal(cycle.data.quality_exit_code, 2)
    assert.ok(cycle.data.accounting.missing > 0)
    // The example's runner ends itself for one case, once in each repeat. As the container's PID 1
    // its own SIGKILL is dropped, so it exits with SIGKILL's status, which no OOM report explains.
    const runners = (await dockerObservations(root, cycle.data.run_id)).filter(
      (observation) => observation.operation === "runner",
    )
    const ended = runners.filter(({ receipt }) => receipt.termination_reason !== "completed")
    assert.equal(ended.length, repeats, JSON.stringify(ended.map(({ receipt }) => receipt)))
    for (const { receipt } of ended) {
      assert.equal(receipt.termination_reason, "killed_cause_unknown")
      assert.equal(receipt.exit_code, 137)
      assert.equal(receipt.oom_killed, false)
    }
    const killed = new Set(ended.map(({ receipt }) => receipt))
    assert.ok(runners.every(({ receipt }) => killed.has(receipt) || receipt.exit_code === 0))
  }

  const viewEnvironment = { ...environment, GOPPI_DOCKER_EXECUTABLE: "/missing-docker" }
  const report = successful(
    invoke(bin, root, viewEnvironment, ["report", "--run", alias, "--json"]),
  )
  const measurement = successful(
    invoke(bin, root, viewEnvironment, ["measure", "--run", alias, "--json"]),
  )
  const gateInvocation = invoke(bin, root, viewEnvironment, ["gate", "--run", alias, "--json"])
  assert.equal(gateInvocation.status, cycle.data.quality_exit_code)
  assert.equal(gateInvocation.json.status, "success")
  const gate = gateInvocation.json
  for (const view of [report, measurement, gate]) {
    assert.equal(view.data.run_id, cycle.data.run_id)
    assert.equal(view.data.observed_change, expectedChange)
    assert.equal(view.data.classification, cycle.data.classification)
  }
  assert.match(report.data.markdown, /Synthetic conformance only/u)

  const observationsBeforeReplay = await observationCount(root, cycle.data.run_id)
  const replay = successful(
    invoke(bin, root, { ...environment, GOPPI_DOCKER_EXECUTABLE: "/missing-docker" }, [
      "cycle",
      "--for-self-improvement-gate",
      "--docker-plan",
      sealed.plan_digest,
      "--run",
      alias,
      "--json",
    ]),
  )
  assert.deepEqual(replay.data, cycle.data)
  assert.equal(await observationCount(root, cycle.data.run_id), observationsBeforeReplay)

  let fresh
  let recovery
  if (scenario === "better") {
    if (repeats === 1) {
      fresh = successful(
        invoke(bin, root, environment, [
          "cycle",
          "--for-self-improvement-gate",
          "--docker-plan",
          sealed.plan_digest,
          "--run",
          "better-fresh",
          "--json",
        ]),
      )
      assert.notEqual(fresh.data.run_id, cycle.data.run_id)
      assert.equal(await observationCount(root, fresh.data.run_id), observationsBeforeReplay)
    }
    recovery = await interruptAndRecover(bin, root, environment, sealed.plan_digest)

    const changedPlanPath = ".goppi/examples/local/better/docker-plan-changed.json"
    const changedPlan = JSON.parse(
      await readFile(join(root, example.paths.docker_plan_authoring), "utf8"),
    )
    changedPlan.resources.pids += 1
    await writeFile(join(root, changedPlanPath), JSON.stringify(changedPlan), { mode: 0o600 })
    const changedSeal = successfulRaw(
      invoke(bin, root, environment, [
        "config",
        "docker-plan",
        "seal",
        "--for-self-improvement-gate",
        "--spec",
        changedPlanPath,
        "--json",
      ]),
    )
    assert.notEqual(changedSeal.plan_digest, sealed.plan_digest)
    const conflict = invoke(bin, root, environment, [
      "cycle",
      "--for-self-improvement-gate",
      "--docker-plan",
      changedSeal.alias,
      "--run",
      alias,
      "--json",
    ])
    assert.equal(conflict.status, 3)
    assert.equal(conflict.json.status, "refused")
  }

  const runDirectory = join(root, ".goppi/runs", cycle.data.run_id.slice("sha256:".length))
  const publicRunBytes = await readTree(runDirectory)
  for (const canary of [inputCanary, verifierCanary, rawOutputCanary]) {
    assert.doesNotMatch(publicRunBytes, new RegExp(canary, "u"))
  }
  const privateBytes = await readFile(authoringPath, "utf8")
  assert.match(privateBytes, new RegExp(verifierCanary, "u"))
  assert.match(await readFile(taskRunnerPath, "utf8"), new RegExp(rawOutputCanary, "u"))

  const resultPath = join(runDirectory, "local-result.json")
  const originalResult = await readFile(resultPath, "utf8")
  const tampered = JSON.parse(originalResult)
  for (const stage of tampered.cycle.stage_artifacts.filter(
    (artifact) => artifact.status === "evaluated",
  )) {
    const receiptDigest = stage.measurement_reference.receipt_digest
    const receipt = JSON.parse(
      await readFile(
        join(root, `.goppi/evidence/measurements/${receiptDigest.slice(7)}.json`),
        "utf8",
      ),
    )
    assert.deepEqual(
      receipt,
      stage.measurement_receipt,
      "measurement references must reopen the exact sealed receipt",
    )
    assert.equal(receipt.content_digest, receiptDigest)
    assert.doesNotMatch(JSON.stringify(receipt), /PRIVATE_(?:INPUT|VERIFIER|RAW_OUTPUT)_CANARY/u)
    const registry =
      repeats === 1 ? [stage.execution_attestation] : stage.execution_attestation.repeats
    for (const entry of registry)
      for (const variant of ["baseline", "candidate"]) {
        const digest = entry[variant].evidence_digest
        const bundle = JSON.parse(
          await readFile(join(root, `.goppi/evidence/verifier/${digest.slice(7)}.json`), "utf8"),
        )
        assert.equal(
          bundle.content_digest,
          digest,
          "every stage's verifier evidence reference must be readable",
        )
        assert.doesNotMatch(JSON.stringify(bundle), /PRIVATE_(?:INPUT|VERIFIER|RAW_OUTPUT)_CANARY/u)
        if (repeats === 2)
          assert.ok(bundle.outcomes.every((outcome) => outcome.run_id === entry.repeat_run_id))
      }
  }
  if (repeats === 2) {
    const stage = tampered.cycle.stage_artifacts.find((artifact) => artifact.status === "evaluated")
    const digest = stage.execution_attestation.repeats[1].candidate.evidence_digest
    const path = join(root, `.goppi/evidence/verifier/${digest.slice(7)}.json`)
    const original = await readFile(path, "utf8")
    await rm(path)
    for (const args of [
      ["report", "--run", alias, "--json"],
      [
        "cycle",
        "--for-self-improvement-gate",
        "--docker-plan",
        sealed.plan_digest,
        "--run",
        alias,
        "--json",
      ],
    ]) {
      const missingRead = invoke(bin, root, viewEnvironment, args)
      assert.equal(missingRead.status, 3, "missing repeat evidence must not initiate execution")
    }
    await rm(resultPath)
    const resumeMissing = invoke(bin, root, viewEnvironment, [
      "cycle",
      "--for-self-improvement-gate",
      "--docker-plan",
      sealed.plan_digest,
      "--run",
      alias,
      "--json",
    ])
    assert.equal(resumeMissing.status, 3, "stage reuse must validate references before proceeding")
    await assert.rejects(() => readFile(resultPath), { code: "ENOENT" })
    await writeFile(resultPath, originalResult, { mode: 0o600 })
    await writeFile(path, original, { mode: 0o600 })
    assert.equal(await observationCount(root, cycle.data.run_id), observationsBeforeReplay)
  }
  tampered.profile = "pi_0_84_4"
  await writeFile(resultPath, JSON.stringify(tampered))
  const tamperRead = invoke(bin, root, environment, ["report", "--run", alias, "--json"])
  assert.equal(tamperRead.status, 3)
  assert.doesNotMatch(
    tamperRead.stdout + tamperRead.stderr,
    /PRIVATE_(?:INPUT|VERIFIER|RAW_OUTPUT)_CANARY/u,
  )

  return {
    scenario,
    repeats,
    classification: cycle.data.classification,
    quality_exit_code: cycle.data.quality_exit_code,
    observed_change: cycle.data.observed_change,
    paired: cycle.data.accounting.paired,
    missing: cycle.data.accounting.missing,
    observations: observationsBeforeReplay,
    same_alias_replay_new_observations: 0,
    ...(fresh === undefined ? {} : { fresh_alias_run_id: fresh.data.run_id }),
    ...(concurrentStatuses.length === 0 ? {} : { concurrent_statuses: concurrentStatuses }),
    ...(recovery === undefined ? {} : { recovery }),
    tamper_rejected: true,
  }
}

/**
 * Initializes a packaged example project with private canaries, approves its evalset,
 * imports its proposal, and seals its plan. A plan transform may opt the plan into a
 * newer authoring schema after the repeat-count adjustment. A runner transform
 * changes only the disposable synthetic source before its plan is sealed.
 */
async function prepareExample(bin, root, environment, scenario, transformPlan, transformRunner) {
  const initialized = invoke(bin, root, environment, ["init", "--target", "harness", "--json"])
  assert.equal(initialized.status, 0)
  const example = invoke(bin, root, environment, [
    "init",
    "example",
    "--scenario",
    scenario,
    "--json",
  ])
  assert.equal(example.status, 0)
  assert.equal(example.json.schema, "goppi.local_command_output.v1")
  assert.equal(example.json.action, "init_example")
  assert.equal(example.json.scenario, scenario)
  const planPath = join(root, example.json.paths.docker_plan_authoring)
  if (repeats === 2) {
    const proposalPath = join(root, example.json.paths.proposal_import)
    const spec = JSON.parse(await readFile(proposalPath, "utf8"))
    spec.rollout_budget.max_runs *= repeats
    await writeFile(proposalPath, JSON.stringify(spec))
    const plan = JSON.parse(await readFile(planPath, "utf8"))
    plan.schema = "goppi.local_docker_cycle_plan_authoring.v5"
    plan.repeats = repeats
    plan.measurement_policy.expected_repeats = repeats
    await writeFile(planPath, JSON.stringify(plan))
  }
  if (transformPlan !== undefined) {
    const plan = JSON.parse(await readFile(planPath, "utf8"))
    await writeFile(planPath, JSON.stringify(transformPlan(plan)))
  }

  const authoringPath = join(root, example.json.paths.evalset_authoring)
  const approvalPath = join(root, example.json.paths.evalset_approval)
  const taskRunnerPath = join(root, example.json.paths.task_runner)
  const authoring = JSON.parse(await readFile(authoringPath, "utf8"))
  const inputCanary = `PRIVATE_INPUT_CANARY_${scenario}`
  const verifierCanary = `PRIVATE_VERIFIER_CANARY_${scenario}`
  const rawOutputCanary = `PRIVATE_RAW_OUTPUT_CANARY_${scenario}`
  for (const evalCase of authoring.cases) {
    const instruction = JSON.parse(evalCase.instruction)
    evalCase.instruction = JSON.stringify({ ...instruction, input_canary: inputCanary })
    const verifierBody = JSON.parse(evalCase.verifier_body)
    evalCase.verifier_body = JSON.stringify({ ...verifierBody, private_canary: verifierCanary })
  }
  await writeFile(authoringPath, JSON.stringify(authoring))
  const source = await readFile(taskRunnerPath, "utf8")
  assert.match(source, /case_id: task\.case_id, answer/u)
  const runnerSource = transformRunner === undefined ? source : transformRunner(source)
  if (transformRunner !== undefined) assert.notEqual(runnerSource, source)
  await writeFile(
    taskRunnerPath,
    runnerSource.replace(
      "case_id: task.case_id, answer",
      `case_id: task.case_id, answer, raw_output_canary: "${rawOutputCanary}"`,
    ),
  )

  const approval = JSON.parse(await readFile(approvalPath, "utf8"))
  approval.reviewer_id = "synthetic-conformance-test-operator"
  approval.decided_at = "2026-09-10T02:00:00Z"
  approval.case_ids = authoring.cases.map((evalCase) => evalCase.case_id)
  approval.leakage_checklist = {
    no_solution_diffs: true,
    no_hidden_verifier_in_authoring: true,
    split_fixed_before_candidate_results: true,
    private_confirm_separated: true,
  }
  await writeFile(approvalPath, JSON.stringify(approval))

  const drafted = successful(
    invoke(bin, root, environment, [
      "evalset",
      "draft",
      "--spec",
      example.json.paths.evalset_authoring,
      "--json",
    ]),
  )
  assert.equal(drafted.data.action, "evalset_draft")
  assert.equal(drafted.data.case_ids.length, 24)
  const approved = successful(
    invoke(bin, root, environment, [
      "evalset",
      "approve",
      "--draft",
      drafted.data.alias,
      "--spec",
      example.json.paths.evalset_approval,
      "--json",
    ]),
  )
  assert.equal(approved.data.action, "evalset_approve")
  assert.equal(approved.data.decision, "approved")
  const proposal = successful(
    invoke(bin, root, environment, [
      "propose",
      "import",
      "--spec",
      example.json.paths.proposal_import,
      "--json",
    ]),
  )
  assert.equal(proposal.data.action, "proposal_import")
  const sealed = successfulRaw(
    invoke(bin, root, environment, [
      "config",
      "docker-plan",
      "seal",
      "--for-self-improvement-gate",
      "--spec",
      example.json.paths.docker_plan_authoring,
      "--json",
    ]),
  )
  assert.equal(sealed.action, "docker_plan_seal")
  assert.equal(sealed.model_contacted, false)
  return {
    example: example.json,
    sealed,
    drafted,
    authoringPath,
    approvalPath,
    taskRunnerPath,
    canaries: { inputCanary, verifierCanary, rawOutputCanary },
  }
}

/**
 * Opt-in plan-v4 held-out exposure receipts through the packaged CLI and real Docker:
 * receipt before the first held-out attempt, exact overlap for a relabelled second run,
 * frozen earlier reports, zero-write replay and reads, and fail-closed receipt tampering.
 */
async function runHoldoutReceiptScenario(bin) {
  const scenario = "holdout-receipt"
  const root = join(temporaryRoot, `scenario-${scenario}`)
  await mkdir(root)
  const environment = cleanEnvironment()
  const viewEnvironment = { ...environment, GOPPI_DOCKER_EXECUTABLE: "/missing-docker" }
  const { example, sealed, authoringPath, approvalPath, canaries } = await prepareExample(
    bin,
    root,
    environment,
    "policy-better",
    (plan) => ({
      ...plan,
      schema: "goppi.local_docker_cycle_plan_authoring.v5",
      holdout_exposure: { mode: "local_receipt_v1" },
    }),
  )

  const first = successful(
    invoke(bin, root, environment, [
      "cycle",
      "--for-self-improvement-gate",
      "--docker-plan",
      sealed.alias,
      "--run",
      "holdout-first",
      "--json",
    ]),
  )
  assert.equal(first.data.schema, "goppi.local_run_view.v6")
  await reportMissingUnits(root, first.data, "holdout-first")
  assert.equal(first.data.observed_change, "better")
  const firstExposure = first.data.holdout_exposure
  assert.equal(firstExposure.status, "recorded")
  assert.equal(firstExposure.scan_status, "scan_complete")
  assert.equal(firstExposure.captured_reference_count, 0)
  assert.equal(firstExposure.known_overlap_count, 0)
  assert.equal(firstExposure.actual_workload_reads, "not_measured")
  assert.equal(firstExposure.freshness, "not_established")
  assert.equal(firstExposure.independence, "not_established")
  const heldOutAttempts = await heldOutAttemptIds(root, first.data.run_id)
  assert.equal(heldOutAttempts.length, firstExposure.case_count * 2 * repeats * 2)
  const receiptPath = holdoutReceiptPath(root, first.data.run_id)
  const receiptWritten = (await lstat(receiptPath)).mtimeMs
  for (const attempt of heldOutAttempts) {
    const reserved = await lstat(join(root, ".goppi/docker-attempts", attempt, "00-reserved.json"))
    assert.ok(
      receiptWritten <= reserved.mtimeMs,
      "the exposure receipt must be durable before any held-out attempt is reserved",
    )
  }

  const views = async () =>
    Promise.all(
      ["report", "measure", "gate"].map((command) => {
        const invocation = invoke(bin, root, viewEnvironment, [
          command,
          "--run",
          "holdout-first",
          "--json",
        ])
        assert.equal(invocation.json.status, "success")
        return invocation.json.data
      }),
    )
  const beforeReads = await storageInventory(root)
  const firstViews = await views()
  assert.deepEqual(await storageInventory(root), beforeReads, "stored views must not write")
  assert.match(firstViews[0].markdown, /## Held-out exposure receipts/u)
  assert.match(
    firstViews[0].markdown,
    /Actual workload reads of released held-out material are not measured/u,
  )

  const observations = await observationCount(root, first.data.run_id)
  const beforeReplay = await storageInventory(join(root, ".goppi/holdout-exposures"))
  const replay = successful(
    invoke(bin, root, viewEnvironment, [
      "cycle",
      "--for-self-improvement-gate",
      "--docker-plan",
      sealed.plan_digest,
      "--run",
      "holdout-first",
      "--json",
    ]),
  )
  assert.deepEqual(replay.data, first.data)
  assert.equal(await observationCount(root, first.data.run_id), observations)
  assert.deepEqual(await storageInventory(join(root, ".goppi/holdout-exposures")), beforeReplay)

  // A relabelled evalset carrying the same private held-out material is a separate exposure.
  const renamedAuthoringPath = ".goppi/examples/local/policy-better/evalset-authoring-renamed.json"
  const renamedApprovalPath = ".goppi/examples/local/policy-better/evalset-approval-renamed.json"
  const renamedPlanPath = ".goppi/examples/local/policy-better/docker-plan-renamed.json"
  const authoring = JSON.parse(await readFile(authoringPath, "utf8"))
  authoring.evalset_id = "synthetic-local-policy-better-renamed-v1"
  for (const evalCase of authoring.cases) {
    evalCase.family = "relabelled-arithmetic-conformance"
    evalCase.source.reference = `relabelled/${evalCase.case_id}`
    evalCase.verifier.verifier_id = "relabelled-arithmetic-verifier-v1"
  }
  await writeFile(join(root, renamedAuthoringPath), JSON.stringify(authoring), { mode: 0o600 })
  await writeFile(join(root, renamedApprovalPath), await readFile(approvalPath, "utf8"), {
    mode: 0o600,
  })
  const renamedDraft = successful(
    invoke(bin, root, environment, ["evalset", "draft", "--spec", renamedAuthoringPath, "--json"]),
  )
  successful(
    invoke(bin, root, environment, [
      "evalset",
      "approve",
      "--draft",
      renamedDraft.data.alias,
      "--spec",
      renamedApprovalPath,
      "--json",
    ]),
  )
  const plan = JSON.parse(await readFile(join(root, example.paths.docker_plan_authoring), "utf8"))
  await writeFile(
    join(root, renamedPlanPath),
    JSON.stringify({
      ...plan,
      plan_id: "holdout-relabelled-plan",
      approved_draft: renamedDraft.data.alias,
    }),
    { mode: 0o600 },
  )
  const renamedSeal = successfulRaw(
    invoke(bin, root, environment, [
      "config",
      "docker-plan",
      "seal",
      "--for-self-improvement-gate",
      "--spec",
      renamedPlanPath,
      "--json",
    ]),
  )
  const second = successful(
    invoke(bin, root, environment, [
      "cycle",
      "--for-self-improvement-gate",
      "--docker-plan",
      renamedSeal.alias,
      "--run",
      "holdout-relabelled",
      "--json",
    ]),
  )
  const secondExposure = second.data.holdout_exposure
  assert.equal(secondExposure.status, "recorded")
  assert.equal(secondExposure.scan_status, "scan_complete")
  assert.equal(secondExposure.captured_reference_count, 1)
  assert.equal(secondExposure.verified_reference_count, 1)
  assert.equal(secondExposure.case_count, firstExposure.case_count)
  assert.equal(secondExposure.known_overlap_count, secondExposure.case_count)
  assert.equal(secondExposure.distinct_prior_run_count, 1)
  for (const row of secondExposure.overlap) assert.deepEqual(row.prior_run_ids, [first.data.run_id])

  assert.deepEqual(await views(), firstViews, "later receipts must not change an earlier report")

  const exposureBytes = await readTree(join(root, ".goppi/holdout-exposures"))
  for (const canary of Object.values(canaries))
    assert.doesNotMatch(exposureBytes, new RegExp(canary, "u"))

  // Replay runs with the real Docker executable. Whether the refusal happens when the
  // stored result loads or at the completion binding, no replacement execution may
  // occur; the loader-level unit tests pin which layer refuses.
  const originalReceipt = await readFile(receiptPath, "utf8")
  const attemptsBeforeDamage = (await readdir(join(root, ".goppi/docker-attempts"))).sort()
  for (const damage of ["tampered", "deleted"]) {
    if (damage === "tampered")
      await writeFile(receiptPath, originalReceipt.replace('"held_out"', '"held_in"'))
    else await rm(receiptPath)
    for (const [args, env] of [
      [["report", "--run", "holdout-first", "--json"], viewEnvironment],
      [
        [
          "cycle",
          "--for-self-improvement-gate",
          "--docker-plan",
          sealed.plan_digest,
          "--run",
          "holdout-first",
          "--json",
        ],
        environment,
      ],
    ]) {
      const refused = invoke(bin, root, env, args)
      assert.equal(refused.status, 3, `a ${damage} receipt must not initiate execution`)
      assert.equal(refused.json.data.failure_code, "LOCAL_HOLDOUT_EXPOSURE_BINDING_INVALID")
      assert.doesNotMatch(
        refused.stdout + refused.stderr,
        /PRIVATE_(?:INPUT|VERIFIER|RAW_OUTPUT)_CANARY/u,
      )
    }
    assert.equal(await observationCount(root, first.data.run_id), observations)
    assert.deepEqual(
      (await readdir(join(root, ".goppi/docker-attempts"))).sort(),
      attemptsBeforeDamage,
    )
    await writeFile(receiptPath, originalReceipt, { mode: 0o600 })
  }
  assert.deepEqual(
    successful(invoke(bin, root, viewEnvironment, ["report", "--run", "holdout-first", "--json"]))
      .data,
    firstViews[0],
  )

  return {
    scenario,
    repeats,
    classification: first.data.classification,
    held_out_cases: firstExposure.case_count,
    receipt_before_held_out_attempts: heldOutAttempts.length,
    relabelled_known_overlap: secondExposure.known_overlap_count,
    earlier_report_stable_after_append: true,
    replay_new_observations: 0,
    tamper_rejected: true,
    deleted_receipt_rejected: true,
  }
}

async function heldOutAttemptIds(root, runId) {
  const directory = join(root, ".goppi/runs", runId.slice("sha256:".length), "docker-observations")
  const ids = []
  for (const name of (await readdir(directory)).filter((entry) => entry.endsWith(".json"))) {
    const envelope = JSON.parse(await readFile(join(directory, name), "utf8"))
    if (envelope.observation.stage === "held_out") ids.push(envelope.observation.receipt.attempt_id)
  }
  return ids
}

function holdoutReceiptPath(root, runId) {
  return join(root, ".goppi/holdout-exposures", runId.slice("sha256:".length), "receipt.json")
}

async function runSignalScenario(bin, scenario) {
  const root = join(temporaryRoot, `scenario-${scenario}`)
  await mkdir(root)
  const environment = cleanEnvironment()
  const signal = scenario === "signal-int-human" ? "SIGINT" : "SIGTERM"
  const format = signal === "SIGINT" ? "--human" : "--json"
  const alias = scenario
  const { sealed } = await prepareExample(bin, root, environment, "better", undefined, (source) =>
    source.replace(
      "  const task = JSON.parse(instruction)",
      [
        "  const task = JSON.parse(instruction)",
        "  if (task.case_id.endsWith('-001'))",
        "    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 6000)",
      ].join("\n"),
    ),
  )
  const args = [
    "cycle",
    "--for-self-improvement-gate",
    "--docker-plan",
    sealed.plan_digest,
    "--run",
    alias,
    format,
  ]
  const attemptsRoot = join(root, ".goppi/docker-attempts")
  const child = spawn(bin, args, { cwd: root, env: environment, stdio: ["ignore", "pipe", "pipe"] })
  let stdout = ""
  let stderr = ""
  child.stdout.setEncoding("utf8")
  child.stderr.setEncoding("utf8")
  child.stdout.on("data", (chunk) => (stdout += chunk))
  child.stderr.on("data", (chunk) => (stderr += chunk))
  let exited = false
  const closed = new Promise((resolve, reject) => {
    child.on("error", reject)
    child.on("close", (status, exitSignal) => {
      exited = true
      resolve({ status, exitSignal })
    })
  })
  let ownerInstance
  let runningWitness = false
  try {
    const docker = environment.GOPPI_DOCKER_EXECUTABLE ?? "docker"
    const startDeadline = Date.now() + 60_000
    while (Date.now() < startDeadline && !exited && !runningWitness) {
      for (const attempt of await readdir(attemptsRoot).catch((cause) => {
        if (cause?.code === "ENOENT") return []
        throw cause
      })) {
        try {
          const owner = dockerReservationOwner(
            JSON.parse(await readFile(join(attemptsRoot, attempt, "00-reserved.json"), "utf8")),
          )
          if (owner.pid !== child.pid) continue
          await readFile(join(attemptsRoot, attempt, "20-start-intended.json"), "utf8")
          ownerInstance = owner.instance_id
          const running = execFileSync(
            docker,
            [
              "ps",
              "-q",
              "--filter",
              `label=dev.goppi.owner-instance=${ownerInstance}`,
              "--filter",
              "status=running",
            ],
            { encoding: "utf8", timeout: 10_000 },
          ).trim()
          runningWitness = running.length > 0
          if (runningWitness) break
        } catch (cause) {
          if (cause?.code !== "ENOENT" && !(cause instanceof SyntaxError)) throw cause
        }
      }
      if (!runningWitness) await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.equal(
      runningWitness,
      true,
      `owned Docker container must be running before ${signal}; output:\n${stdout}\n${stderr}`,
    )
    assert.equal(child.kill(signal), true)
    const result = await boundedClose(closed, `${signal} did not settle within 30 seconds`)
    assert.equal(result.status, signal === "SIGINT" ? 130 : 143)
    assert.equal(result.exitSignal, null)
    if (format === "--json") {
      const response = JSON.parse(stdout)
      assert.equal(response.status, "refused")
      assert.equal(response.exit_code, 3)
      assert.equal(response.data.failure_code, "LOCAL_EXECUTION_CANCELLED")
    } else {
      assert.match(stdout, /LOCAL_EXECUTION_CANCELLED/u)
      assert.match(stdout, /refused/u)
    }
    assert.equal(ownedContainerIds(docker, ownerInstance).length, 0)
    // The cancelled controller released the alias's claim on its way out.
    assert.deepEqual(await claimRecords(root, alias), [
      "00000000-claimed.json",
      "00000000-released.json",
    ])

    const recovered = finishedCycle(
      invoke(bin, root, environment, [
        "cycle",
        "--for-self-improvement-gate",
        "--docker-plan",
        sealed.plan_digest,
        "--run",
        alias,
        "--json",
      ]),
    )
    assert.equal(recovered.data.classification, "incomplete")
    assert.ok(recovered.data.accounting.missing > 0)
    const observations = await observationCount(root, recovered.data.run_id)
    const replayed = finishedCycle(
      invoke(bin, root, { ...environment, GOPPI_DOCKER_EXECUTABLE: "/missing-docker" }, [
        "cycle",
        "--for-self-improvement-gate",
        "--docker-plan",
        sealed.plan_digest,
        "--run",
        alias,
        "--json",
      ]),
    )
    assert.deepEqual(replayed.data, recovered.data)
    assert.equal(await observationCount(root, recovered.data.run_id), observations)
    // Recovery took the next generation of the claim; replaying the sealed run took none.
    assert.deepEqual(await claimRecords(root, alias), [
      "00000000-claimed.json",
      "00000000-released.json",
      "00000001-claimed.json",
      "00000001-released.json",
    ])
    return {
      scenario,
      signal,
      shell_status: result.status,
      running_container_witness: true,
      classification: recovered.data.classification,
      missing: recovered.data.accounting.missing,
      replay_new_observations: 0,
    }
  } finally {
    if (!exited) {
      child.kill("SIGKILL")
      await closed
    }
    if (ownerInstance !== undefined) {
      const docker = environment.GOPPI_DOCKER_EXECUTABLE ?? "docker"
      const ids = ownedContainerIds(docker, ownerInstance)
      if (ids.length > 0)
        execFileSync(docker, ["rm", "-f", ...ids], { stdio: "pipe", timeout: 15_000 })
    }
  }
}

function ownedContainerIds(docker, ownerInstance) {
  return execFileSync(
    docker,
    ["ps", "-aq", "--filter", `label=dev.goppi.owner-instance=${ownerInstance}`],
    { encoding: "utf8", timeout: 10_000 },
  )
    .trim()
    .split(/\s+/u)
    .filter(Boolean)
}

async function boundedClose(closed, message) {
  let timeout
  try {
    return await Promise.race([
      closed,
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error(message)), 30_000)
      }),
    ])
  } finally {
    clearTimeout(timeout)
  }
}

/** Content, inode, mode, and mtime inventory used to prove read paths never write. */
async function storageInventory(directory) {
  const inventory = {}
  const walk = async (path, relative) => {
    const stats = await lstat(path)
    const identity = `${stats.ino}:${(stats.mode & 0o7777).toString(8)}:${stats.mtimeMs}`
    if (stats.isDirectory()) {
      inventory[relative] = `dir:${identity}`
      for (const name of (await readdir(path)).sort())
        await walk(join(path, name), `${relative}/${name}`)
    } else {
      const digest = stats.isFile()
        ? createHash("sha256")
            .update(await readFile(path))
            .digest("hex")
        : "link"
      inventory[relative] = `${identity}:${digest}`
    }
  }
  await walk(directory, ".")
  return inventory
}

async function interruptAndRecover(bin, root, environment, planDigest) {
  const alias = "better-interrupted"
  const attemptRoot = join(root, ".goppi/docker-attempts")
  const existing = new Set(await readdir(attemptRoot))
  const args = [
    "cycle",
    "--for-self-improvement-gate",
    "--docker-plan",
    planDigest,
    "--run",
    alias,
    "--json",
  ]
  const child = spawn(bin, args, { cwd: root, env: environment, stdio: ["ignore", "pipe", "pipe"] })
  child.stdout.resume()
  child.stderr.resume()
  let exited = false
  const closed = new Promise((resolve, reject) => {
    child.on("error", reject)
    child.on("close", (status, signal) => {
      exited = true
      resolve({ status, signal })
    })
  })
  let ownerInstance
  try {
    const deadline = Date.now() + (repeats === 2 ? 180_000 : 60_000)
    while (Date.now() < deadline && !exited && ownerInstance === undefined) {
      if (repeats === 2 && !(await laterRepeatStarted(root, alias))) {
        await new Promise((resolve) => setTimeout(resolve, 20))
        continue
      }
      for (const attempt of (await readdir(attemptRoot)).filter((name) => !existing.has(name))) {
        try {
          const owner = dockerReservationOwner(
            JSON.parse(await readFile(join(attemptRoot, attempt, "00-reserved.json"), "utf8")),
          )
          await readFile(join(attemptRoot, attempt, "20-start-intended.json"), "utf8")
          assert.equal(owner.pid, child.pid, "crash probe must target only its owned controller")
          ownerInstance = owner.instance_id
          break
        } catch (cause) {
          if (cause?.code !== "ENOENT" && !(cause instanceof SyntaxError)) throw cause
        }
      }
      if (ownerInstance === undefined) await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.notEqual(ownerInstance, undefined, "owned controller must reach a durable start marker")
    child.kill("SIGKILL")
    assert.equal((await closed).signal, "SIGKILL")
    const recovered = finishedCycle(invoke(bin, root, environment, args))
    assert.equal(recovered.data.classification, "incomplete")
    const count = await observationCount(root, recovered.data.run_id)
    if (recovered.data.accounting.missing === 0) {
      assert.equal(repeats, 1, "the second-repeat probe already witnessed a stored observation")
      // Start intent can precede the first recorded observation. Counts cover evaluated
      // stages only, so this early crash must remain explicitly unmeasured, not successful.
      assert.equal(count, 0)
      assert.deepEqual(recovered.data.accounting, {
        paired: 0,
        missing: 0,
        effects: [],
        cost: { status: "not_measured" },
        duration: { status: "not_measured" },
        observed_effect: { status: "not_measured" },
      })
      assert.ok(
        recovered.data.limitations.some((item) =>
          item.startsWith("The runner did not yield a usable execution result."),
        ),
      )
      assert.ok(
        recovered.data.limitations.includes(
          "Pair and missing counts cover evaluated stages only; no completed stage evidence is included in these counts.",
        ),
      )
    } else {
      assert.ok(recovered.data.accounting.missing > 0)
      assert.ok(count > 0)
    }
    const replayed = finishedCycle(
      invoke(bin, root, { ...environment, GOPPI_DOCKER_EXECUTABLE: "/missing-docker" }, args),
    )
    assert.deepEqual(replayed.data, recovered.data)
    assert.equal(await observationCount(root, recovered.data.run_id), count)
    // The killed controller never released its generation; recovery found its process gone and
    // took the alias over with the next one, and the replay took none.
    assert.deepEqual(await claimRecords(root, alias), [
      "00000000-claimed.json",
      "00000001-claimed.json",
      "00000001-released.json",
    ])
    return {
      classification: recovered.data.classification,
      missing: recovered.data.accounting.missing,
      replay_new_observations: 0,
    }
  } finally {
    if (!exited) {
      child.kill("SIGKILL")
      await closed
    }
    if (ownerInstance !== undefined) {
      const docker = environment.GOPPI_DOCKER_EXECUTABLE ?? "docker"
      const ids = execFileSync(
        docker,
        ["ps", "-aq", "--filter", `label=dev.goppi.owner-instance=${ownerInstance}`],
        { encoding: "utf8" },
      )
        .trim()
        .split(/\s+/u)
        .filter(Boolean)
      if (ids.length > 0) execFileSync(docker, ["rm", "-f", ...ids], { stdio: "pipe" })
    }
  }
}

async function laterRepeatStarted(root, alias) {
  try {
    const reservation = JSON.parse(
      await readFile(join(root, `.goppi/runs/by-alias/${alias}.json`), "utf8"),
    )
    const directory = join(root, `.goppi/runs/${reservation.run_id.slice(7)}/docker-observations`)
    for (const name of (await readdir(directory)).filter((entry) =>
      /^[a-f0-9]{64}\.json$/u.test(entry),
    )) {
      const envelope = JSON.parse(await readFile(join(directory, name), "utf8"))
      if (envelope.observation.repeat_index === 1 && envelope.observation.operation === "runner")
        return true
    }
    return false
  } catch (cause) {
    if (cause?.code === "ENOENT") return false
    throw cause
  }
}

function dockerReservationOwner(stored) {
  assert.ok(stored !== null && typeof stored === "object" && !Array.isArray(stored))
  const reservation =
    stored.schema === "goppi.docker_attempt_reservation_bound.v1" ? stored.reservation : stored
  assert.ok(
    reservation !== null && typeof reservation === "object" && !Array.isArray(reservation),
    "bound Docker reservation must contain a reservation object",
  )
  const owner = reservation.owner
  assert.ok(
    owner !== null && typeof owner === "object" && !Array.isArray(owner),
    "Docker reservation must contain an owner object",
  )
  assert.equal(typeof owner.pid, "number", "Docker reservation owner must contain a numeric pid")
  assert.equal(
    typeof owner.instance_id,
    "string",
    "Docker reservation owner must contain an instance id",
  )
  return owner
}

function successful(invocation) {
  assert.equal(
    invocation.status,
    0,
    `command failed\nstdout:\n${invocation.stdout}\nstderr:\n${invocation.stderr}`,
  )
  assert.equal(invocation.json.status, "success")
  assert.equal(invocation.json.exit_code, 0)
  return invocation.json
}

/**
 * A finished cycle, also one that a kill left without a single complete pair: that one is recorded
 * but measured nothing, so it exits with 3 and says so. The moment of the kill decides which.
 */
function finishedCycle(invocation) {
  if (invocation.json.data.accounting?.paired !== 0) return successful(invocation)
  assert.equal(invocation.status, 3, `${invocation.stdout}\n${invocation.stderr}`)
  assert.equal(invocation.json.status, "refused")
  assert.equal(invocation.json.data.failure_code, "RUN_MEASURED_NOTHING")
  return invocation.json
}

function successfulRaw(invocation) {
  assert.equal(
    invocation.status,
    0,
    `command failed\nstdout:\n${invocation.stdout}\nstderr:\n${invocation.stderr}`,
  )
  assert.equal(invocation.json.schema, "goppi.local_command_output.v1")
  return invocation.json
}

function invoke(bin, cwd, env, args) {
  const result = execFileSyncResult(bin, args, { cwd, env })
  return {
    ...result,
    json: JSON.parse(result.stdout || result.stderr),
  }
}

function execFileSyncResult(bin, args, options) {
  try {
    const stdout = execFileSync(bin, args, {
      ...options,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    })
    return { status: 0, stdout, stderr: "" }
  } catch (cause) {
    if (cause && typeof cause === "object" && "status" in cause) {
      return {
        status: cause.status,
        stdout: String(cause.stdout ?? ""),
        stderr: String(cause.stderr ?? ""),
      }
    }
    throw cause
  }
}

/**
 * When a run is incomplete or left units missing, prints why, so a remote failure names its cause
 * instead of only `incomplete`: each stage's missing-unit and endpoint-failure counts by reason,
 * each verifier outcome left unknown or indeterminate with its reason and detail, each attempt
 * that did not complete with exit 0, with its termination reason, exit code, container, observed
 * start, finish and duration and unknown-cost kind, and the run's earliest observed start.
 * The incomplete scenario prints it on every run, which keeps this reading of the sealed result
 * exercised. It prints no stream, answer, prompt or private input, and a diagnosis that fails says
 * so without failing the scenario.
 */
async function reportMissingUnits(root, view, label) {
  if (view.observed_change !== "incomplete" && view.accounting.missing === 0) return
  let diagnosis
  try {
    diagnosis = await missingUnitCauses(root, view.run_id)
  } catch (cause) {
    diagnosis = { diagnosis_unavailable: String(cause?.message ?? cause) }
  }
  console.log(
    JSON.stringify({
      phase: "missing_units",
      label,
      observed_change: view.observed_change,
      classification: view.classification,
      accounting: view.accounting,
      limitations: view.limitations,
      ...diagnosis,
    }),
  )
}

async function missingUnitCauses(root, runId) {
  const result = JSON.parse(
    await readFile(join(root, ".goppi/runs", runId.slice(7), "local-result.json"), "utf8"),
  )
  const evidence = new Set()
  const stages = result.cycle.stage_artifacts.map((artifact) => {
    const receipt = artifact.measurement_receipt
    for (const digest of [
      receipt?.baseline_evidence_digest,
      receipt?.candidate_evidence_digest,
      ...(receipt?.repeats ?? []).flatMap((repeat) => [
        repeat.baseline?.evidence_digest,
        repeat.candidate?.evidence_digest,
      ]),
    ])
      if (typeof digest === "string") evidence.add(digest)
    return {
      stage: artifact.stage,
      status: artifact.status,
      ...(artifact.stop_receipt === undefined ? {} : { stop_reason: artifact.stop_receipt.reason }),
      ...(receipt?.accounting === undefined
        ? {}
        : {
            missing_units: receipt.accounting.missing_units,
            endpoint_failures: receipt.accounting.endpoint_failures?.by_reason,
          }),
    }
  })
  const unresolvedOutcomes = []
  for (const digest of evidence) {
    const bundle = JSON.parse(
      await readFile(join(root, ".goppi/evidence/verifier", `${digest.slice(7)}.json`), "utf8"),
    )
    for (const item of bundle.outcomes)
      if (item.outcome.kind === "unknown" || item.outcome.kind === "indeterminate")
        unresolvedOutcomes.push({
          stage: item.split,
          variant: item.variant_id,
          case_id: item.case_id,
          kind: item.outcome.kind,
          reason: item.outcome.reason,
          ...(item.outcome.detail === undefined ? {} : { detail: item.outcome.detail }),
        })
  }
  const unsettledAttempts = result.observations
    .filter(
      (observation) =>
        observation.receipt.termination_reason !== "completed" ||
        observation.receipt.exit_code !== 0 ||
        observation.unknown_cost !== undefined ||
        observation.provider_outage !== undefined,
    )
    .map((observation) => ({
      operation: observation.operation,
      stage: observation.stage,
      variant: observation.variant,
      case_id: observation.case_id,
      ...(observation.repeat_index === undefined ? {} : { repeat_index: observation.repeat_index }),
      termination_reason: observation.receipt.termination_reason,
      exit_code: observation.receipt.exit_code,
      ...(observation.receipt.oom_killed === undefined
        ? {}
        : { oom_killed: observation.receipt.oom_killed }),
      // Docker receipts only: the daemon log names a container by this prefix, and null says no
      // container was found. A native receipt has no container and leaves the key out.
      ...(observation.receipt.container_id === undefined
        ? {}
        : {
            container:
              observation.receipt.container_id === null
                ? null
                : observation.receipt.container_id.slice(0, 12),
          }),
      observed_started_at: observation.receipt.observed_started_at,
      observed_finished_at: observation.receipt.observed_finished_at,
      duration_ms: observation.receipt.duration_ms,
      ...(observation.unknown_cost === undefined
        ? {}
        : { unknown_cost: observation.unknown_cost.kind }),
      ...(observation.provider_outage === undefined ? {} : { provider_outage: true }),
    }))
  // The stored observations follow their attempt IDs, which are digests, not the run's order. The
  // run's earliest observed start shows whether an attempt that never started ended before any did.
  const starts = result.observations.flatMap(({ receipt }) =>
    receipt.observed_started_at === null ? [] : [receipt.observed_started_at],
  )
  return {
    stages,
    unresolved_outcomes: unresolvedOutcomes,
    unsettled_attempts: unsettledAttempts,
    first_observed_started_at:
      starts.length === 0
        ? null
        : starts.reduce((first, start) => (Date.parse(start) < Date.parse(first) ? start : first)),
    attempts: result.observations.length,
    resume_replays: result.resume_replays?.length ?? 0,
    transport_waits: result.transport_waits?.length ?? 0,
  }
}

/** The alias's execution claim records, in generation order. */
async function claimRecords(root, alias) {
  return (await readdir(join(root, ".goppi/run-claims", alias))).sort()
}

function invokeAsync(bin, cwd, env, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk) => {
      stdout += chunk
    })
    child.stderr.on("data", (chunk) => {
      stderr += chunk
    })
    child.on("error", reject)
    child.on("close", (status) => {
      try {
        resolve({ status, stdout, stderr, json: JSON.parse(stdout || stderr) })
      } catch (cause) {
        reject(cause)
      }
    })
  })
}

function cleanEnvironment() {
  const environment = {}
  for (const name of ["HOME", "PATH", "TMPDIR"]) {
    const value = Reflect.get(process.env, name)
    if (value !== undefined) Reflect.set(environment, name, value)
  }
  const docker = Reflect.get(process.env, "GOPPI_DOCKER_EXECUTABLE")
  if (docker !== undefined) environment.GOPPI_DOCKER_EXECUTABLE = docker
  return environment
}

async function dockerObservations(root, runId) {
  const directory = join(root, ".goppi/runs", runId.slice("sha256:".length), "docker-observations")
  const names = (await readdir(directory)).filter((name) => name.endsWith(".json")).sort()
  return Promise.all(
    names.map(
      async (name) => JSON.parse(await readFile(join(directory, name), "utf8")).observation,
    ),
  )
}

async function observationCount(root, runId) {
  const directory = join(root, ".goppi/runs", runId.slice("sha256:".length), "docker-observations")
  const names = await readdir(directory).catch((cause) => {
    if (cause?.code === "ENOENT") return []
    throw cause
  })
  return names.filter((name) => name.endsWith(".json")).length
}

async function readTree(root) {
  const chunks = []
  const walk = async (directory) => {
    const entries = await readdir(directory, { withFileTypes: true })
    for (const entry of entries) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) await walk(path)
      else if (entry.isFile()) chunks.push(await readFile(path, "utf8"))
    }
  }
  await walk(root)
  return chunks.join("\n")
}

async function findTarball(directory) {
  const tarballs = (await readdir(directory)).filter((name) => name.endsWith(".tgz"))
  assert.equal(tarballs.length, 1)
  return join(directory, tarballs[0])
}

function selectedScenarios() {
  const configured = Reflect.get(process.env, "GOPPI_ACCEPTANCE_SCENARIOS")
  const scenarios =
    configured === undefined
      ? ["better", "worse", "unchanged", "incomplete", "holdout-receipt"]
      : configured.split(",")
  for (const scenario of scenarios) {
    assert.ok(
      [
        "better",
        "worse",
        "unchanged",
        "incomplete",
        "policy-better",
        "holdout-receipt",
        "signal-int-human",
        "signal-term-json",
      ].includes(scenario),
      `unsupported acceptance scenario ${scenario}`,
    )
  }
  return scenarios
}
