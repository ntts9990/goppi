import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { isSupportedNodeVersion, supportedNodeText } from "../../scripts/supported-node.mjs"
import { installedVersionLine } from "./package-dir-hash.mjs"
import { reservePreviewEvidence } from "./preview-evidence.mjs"
import { releaseTarballIn } from "./release-tarball.mjs"
import {
  assertStoredTryView,
  assertTryJson,
  assertTryProgress,
  assertTryReceipt,
  assertUncheckedGate,
  pathWithoutEosa,
} from "./try-comparison-output.mjs"

assert.ok(isSupportedNodeVersion(process.version), `preview smoke requires ${supportedNodeText}`)

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url))
const exampleRoot = ".goppi/examples/local/better"
const draftAlias = "synthetic-local-better-v1"
const planAlias = "synthetic-local-better-proposal-v1-native-plan"
const started = Date.now()
const temporaryRoot = await mkdtemp(join(tmpdir(), "goppi-preview-"))
const evidenceDirectory = process.env.GOPPI_PREVIEW_EVIDENCE_DIR
  ? resolve(process.env.GOPPI_PREVIEW_EVIDENCE_DIR)
  : undefined
const commands = []
let packageSha256
let reportText
let evidence

try {
  if (evidenceDirectory !== undefined) {
    evidence = await reservePreviewEvidence(evidenceDirectory)
  }
  const home = join(temporaryRoot, "home")
  const consumer = join(temporaryRoot, "consumer")
  const project = join(temporaryRoot, "project")
  await mkdir(home)
  await mkdir(consumer)
  await mkdir(project)
  const environment = {
    HOME: home,
    PATH: process.env.PATH ?? "",
    TMPDIR: temporaryRoot,
    npm_config_userconfig: join(home, "empty.npmrc"),
    npm_config_cache: join(home, "npm-cache"),

    ...(process.env.GOPPI_DOCKER_EXECUTABLE === undefined
      ? {}
      : { GOPPI_DOCKER_EXECUTABLE: process.env.GOPPI_DOCKER_EXECUTABLE }),
  }
  await writeFile(environment.npm_config_userconfig, "")

  await releaseTarballIn(repositoryRoot, temporaryRoot)
  const tarballs = (await readdir(temporaryRoot)).filter((entry) => entry.endsWith(".tgz"))
  assert.equal(tarballs.length, 1, "pack must produce exactly one tarball")
  const tarball = join(temporaryRoot, tarballs[0])
  packageSha256 = createHash("sha256")
    .update(await readFile(tarball))
    .digest("hex")
  run("npm", ["init", "-y"], consumer, environment, 60_000)
  run(
    "npm",
    ["install", tarball, "--ignore-scripts", "--no-audit", "--no-fund"],
    consumer,
    environment,
    300_000,
  )
  const packagedDocs = join(consumer, "node_modules/@ntts9990/goppi/docs")
  const quickstart = await readFile(join(packagedDocs, "QUICKSTART.md"), "utf8")
  await readFile(join(packagedDocs, "PREVIEW_EXAMPLE.md"))
  assertDocumentedCommands(quickstart)
  const bin = join(consumer, "node_modules/.bin/goppi")
  const cliEnvironment = {
    ...environment,
    PATH: `${join(consumer, "node_modules/.bin")}:${environment.PATH}`,
  }
  const cli = (args, expected = 0, env = cliEnvironment, timeout = 60_000, cwd = project) => {
    const result = run(bin, args, cwd, env, timeout, expected)
    return args.includes("--json") || args.includes("--json-envelope")
      ? JSON.parse(result.stdout)
      : result.stdout
  }

  const version = run(bin, ["--version"], project, cliEnvironment, 60_000)
  assert.equal(
    version.stdout,
    await installedVersionLine(join(consumer, "node_modules/@ntts9990/goppi")),
  )
  assert.equal(version.stderr, "")
  assert.deepEqual(await readdir(project), [], "version lookup must not initialize the project")

  assert.match(cli(["init", "--target", "harness", "--human"]), /success/u)
  assert.match(cli(["init", "example", "--scenario", "better", "--human"]), /success/u)
  const drafted = cli([
    "evalset",
    "draft",
    "--spec",
    `${exampleRoot}/evalset-authoring.json`,
    "--json",
  ])
  assert.equal(drafted.data.approval_spec_status, "created")
  assert.match(
    drafted.data.approval_spec_path,
    /^\.goppi\/authoring\/evalset-approval-[a-f0-9]{64}\.json$/u,
  )
  assert.equal(
    drafted.data.next_command,
    `goppi evalset approve --draft ${drafted.data.draft_digest} --spec ${drafted.data.approval_spec_path}`,
  )
  const approveArgs = [
    "evalset",
    "approve",
    "--draft",
    drafted.data.draft_digest,
    "--spec",
    drafted.data.approval_spec_path,
    "--human",
  ]
  const untouched = cli(approveArgs, 3)
  assert.match(untouched, /refused/u, "untouched review template must be refused")
  assert.match(untouched, /reviewer_id/u)
  assert.match(untouched, /decided_at/u)
  assert.match(untouched, /leakage_checklist/u)
  assert.match(untouched, /Do not mark unverified checks true/u)

  // This actor exists only in the synthetic test. Public instructions require a real review.
  const approvalPath = join(project, drafted.data.approval_spec_path)
  const approval = JSON.parse(await readFile(approvalPath, "utf8"))
  const generatedCaseIds = [...approval.case_ids]
  approval.decision = "approved"
  approval.reviewer_id = "synthetic-preview-smoke-operator"
  approval.decided_at = "2026-09-20T00:00:00Z"
  approval.leakage_checklist = {
    no_solution_diffs: true,
    no_hidden_verifier_in_authoring: true,
    split_fixed_before_candidate_results: true,
    private_confirm_separated: true,
  }
  await writeFile(approvalPath, JSON.stringify(approval))
  assert.deepEqual(approval.case_ids, generatedCaseIds)
  assert.match(cli(approveArgs), /Decision: approved/u)
  assert.match(
    cli(["propose", "import", "--spec", `${exampleRoot}/proposal-import.json`, "--human"]),
    /success/u,
  )
  const plan = JSON.parse(
    await readFile(join(project, exampleRoot, "native-plan-authoring.json"), "utf8"),
  )
  assert.equal(plan.runner.profile, "deterministic_node_conformance")
  assert.equal(plan.backend, "native")
  assert.deepEqual(plan.runner.credential_environment_names, [])
  assert.equal(plan.verifier.protocol, "json_stdio_v2")
  assert.match(
    cli([
      "config",
      "plan",
      "seal",
      "--for-self-improvement-gate",
      "--spec",
      `${exampleRoot}/native-plan-authoring.json`,
      "--human",
    ]),
    /success/u,
  )

  // Separate negative probe: the documented first run remains the positive flow below.
  const configPath = join(project, ".goppi", "config.json")
  const configBytes = await readFile(configPath)
  await rm(configPath)
  const beforeRefusal = await projectFiles(project)
  const refusedCycle = cli(
    ["cycle", "--for-self-improvement-gate", "--plan", planAlias, "--run", "preview-1", "--json"],
    3,
  )
  assert.equal(refusedCycle.status, "refused")
  assert.equal(refusedCycle.code, "COMMAND_FAILED")
  assert.equal(refusedCycle.data.failure_code, "PROJECT_CONFIG_MISSING")
  assert.match(refusedCycle.data.remediation, /goppi init --target/u)
  assert.deepEqual(await projectFiles(project), beforeRefusal)
  await writeFile(configPath, configBytes, { flag: "wx", mode: 0o600 })
  assert.equal((await lstat(configPath)).mode & 0o777, 0o600)
  assert.deepEqual(await readFile(configPath), configBytes)

  const cycleText = cli(
    ["cycle", "--for-self-improvement-gate", "--plan", planAlias, "--run", "preview-1", "--human"],
    0,
    cliEnvironment,
    600_000,
  )
  assert.match(
    cycleText,
    /^goppi cycle: improvement_observed \(command completed; quality exit 4\)$/mu,
  )
  const readOnlyEnvironment = { ...cliEnvironment, GOPPI_DOCKER_EXECUTABLE: "/missing-docker" }
  reportText = cli(["report", "--run", "preview-1", "--human"], 0, readOnlyEnvironment)
  assert.match(reportText, /Synthetic conformance only/u)
  const gateText = cli(["gate", "--run", "preview-1", "--human"], 4, readOnlyEnvironment)
  assert.match(gateText, /improvement_observed/u)
  const stored = cli(["run", "show", "--run", "preview-1", "--json"], 0, readOnlyEnvironment)
  const storedHuman = cli(["run", "show", "--run", "preview-1", "--human"], 0, readOnlyEnvironment)
  assert.match(storedHuman, /improvement_observed/u)
  assert.equal(stored.data.assessment_status, "complete")
  assert.ok(stored.data.evidence_refs.length > 0)
  for (const reference of stored.data.evidence_refs) assert.ok(storedHuman.includes(reference))
  assert.match(
    storedHuman,
    /Command authority: human review required; merge and revert not authorized\./u,
  )
  const sourceFilesBeforeExchange = await projectFiles(project)
  const pairedOutput = join(temporaryRoot, "paired-exchange")
  const pairedExport = cli(
    ["run", "export-paired", "--run", "preview-1", "--output", pairedOutput, "--json"],
    0,
    readOnlyEnvironment,
  )
  assert.equal(pairedExport.data.schema, "goppi.paired_run_export_result.v2")
  assert.equal(pairedExport.data.format, "v1")
  assert.equal(pairedExport.data.layout, "paired_trajectory_handoff")
  assert.equal(pairedExport.data.paired_output, join(pairedExport.data.output, "paired"))
  assert.equal(pairedExport.data.trajectory.output, join(pairedExport.data.output, "trajectory"))
  assert.equal(
    pairedExport.data.trajectory.availability_counts.unsupported,
    pairedExport.data.row_count,
  )
  assert.equal(pairedExport.data.trajectory.availability_counts.retained, 0)
  const pairedVerify = cli(
    ["run", "verify-paired", "--input", pairedOutput, "--json"],
    0,
    readOnlyEnvironment,
  )
  assert.equal(pairedVerify.data.schema, "goppi.paired_run_verification_result.v2")
  assert.equal(pairedVerify.data.status, "valid")
  assert.equal(pairedVerify.data.trajectory.status, "valid")
  assert.equal(pairedVerify.data.producer_projection_independently_verified, false)
  const pairedOnly = cli(
    ["run", "verify-paired", "--input", pairedExport.data.paired_output, "--json"],
    0,
    readOnlyEnvironment,
  )
  assert.equal(pairedOnly.data.trajectory.status, "not_supplied")
  assert.equal(pairedVerify.data.row_count, pairedExport.data.row_count)
  const refusedPairedOutput = join(temporaryRoot, "paired-obsolete-format")
  const obsoleteFormat = cli(
    [
      "run",
      "export-paired",
      "--run",
      "preview-1",
      "--output",
      refusedPairedOutput,
      "--format",
      "v2",
      "--json",
    ],
    3,
    readOnlyEnvironment,
  )
  assert.equal(obsoleteFormat.code, "COMMAND_INPUT_INVALID")
  await assert.rejects(lstat(refusedPairedOutput), { code: "ENOENT" })
  assert.deepEqual(await projectFiles(project), sourceFilesBeforeExchange)
  const view = stored.data.view
  assert.equal(
    view.next_action,
    "Run goppi report --run preview-1 --human; a person must review the observed improvement. It is not confirmed and it authorizes no merge.",
  )
  assert.ok(cycleText.includes(`Next: ${view.next_action}\n`))
  assert.ok(gateText.includes(`Next: ${view.next_action}\n`))
  assert.match(reportText, /## Gate and lifecycle/u)
  assert.match(reportText, /Confirmation readiness:/u)
  assert.match(reportText, /## Local execution accounting/u)
  assert.match(reportText, /Native call duration \(runNativeProcess entry to finish\):/u)
  assert.match(reportText, /Native attempt receipt duration by stage/u)
  assert.match(
    reportText,
    /- Time: \*\*measured\*\* \([0-9]+ microseconds across recorded executeStage calls/u,
  )
  assert.equal(view.classification, "improvement_observed")
  assert.equal(view.quality_exit_code, 4)
  assert.equal(view.observed_change, "better")
  assert.equal(view.profile, "synthetic_conformance")
  assert.equal(view.accounting.paired, 36)
  assert.equal(view.accounting.missing, 0)
  assert.equal(stored.human_review, "required")
  assert.equal(stored.merge_authorized, false)
  assert.equal(stored.revert_authorized, false)
  const replay = cli(
    ["cycle", "--for-self-improvement-gate", "--plan", planAlias, "--run", "preview-1", "--json"],
    0,
    readOnlyEnvironment,
  )
  assert.equal(replay.data.run_id, view.run_id)
  assert.equal(replay.data.classification, view.classification)

  // Reuse the approved synthetic fixture through installed commands, without model credentials.
  const inspectedEvalset = cli(
    ["evalset", "inspect", "--draft", drafted.data.draft_digest, "--json"],
    0,
    readOnlyEnvironment,
  )
  const baselineCaseIds = inspectedEvalset.data.explore_case_ids
  assert.ok(baselineCaseIds.length > 0)
  const baselineAlias = "preview-baseline"
  const baselinePlanPath = ".goppi/authoring/preview-baseline-plan.json"
  const baselineBudget = {
    max_fresh_runner_attempts: baselineCaseIds.length,
    max_reported_cost_usd: 0,
    reported_cost_is_not_provider_billing_cap: true,
  }
  await writeFile(
    join(project, baselinePlanPath),
    JSON.stringify({
      schema: "goppi.baseline_discovery_plan_authoring.v1",
      plan_id: "preview-baseline-plan",
      approved_draft: drafted.data.draft_digest,
      backend: "native",
      runner: plan.runner,
      verifier: plan.verifier,
      resources: plan.resources,
      rollout_budget: baselineBudget,
      retention_profile: "audit_private",
    }),
    { flag: "wx", mode: 0o600 },
  )
  const preparedBaseline = cli([
    "baseline",
    "prepare",
    "--spec",
    baselinePlanPath,
    "--run",
    baselineAlias,
    "--json-envelope",
  ])
  const preparedData = preparedBaseline.data?.data ?? preparedBaseline.data
  assert.equal(preparedData.action, "baseline_prepare")
  assert.equal(preparedData.model_contacted, false)
  assert.equal(preparedData.authorization_created, false)
  const grantPath = ".goppi/authoring/preview-baseline-grant.json"
  await writeFile(
    join(project, grantPath),
    JSON.stringify({
      schema: "goppi.baseline_execution_grant.v1",
      authorization_id: "synthetic-preview-baseline-grant",
      run_alias: baselineAlias,
      input_binding_digest: preparedData.preparation.input_binding_digest,
      authorized_by: "synthetic-preview-smoke-operator",
      authorized_at: "2020-01-01T00:00:00.000Z",
      expires_at: "2099-01-01T00:00:00.000Z",
      ...baselineBudget,
    }),
    { flag: "wx", mode: 0o600 },
  )
  const executedBaseline = cli([
    "baseline",
    "execute",
    "--run",
    baselineAlias,
    "--authorization",
    grantPath,
    "--json-envelope",
  ])
  const baselineResult = (executedBaseline.data?.data ?? executedBaseline.data).result
  assert.equal(baselineResult.status, "complete")
  assert.equal(baselineResult.terminal_reason, "completed")
  assert.equal(baselineResult.fresh_runner_attempts_started, baselineCaseIds.length)
  assert.equal(baselineResult.pi_reported_cost_usd, 0)
  const baselineNextDiscovery = (executedBaseline.data?.data ?? executedBaseline.data)
    .next_discovery
  assert.equal(baselineNextDiscovery.schema, "goppi.baseline_next_discovery.v1")
  assert.equal(baselineNextDiscovery.state, "check_recorded_failure")
  assert.equal(baselineNextDiscovery.eligibility, "not_checked")
  assert.equal(baselineNextDiscovery.source_result_digest, baselineResult.content_digest)
  const baselineSourceBeforeReads = await projectFiles(project)
  const inspectedBaseline = cli(
    ["baseline", "inspect", "--run", baselineAlias, "--json-envelope"],
    0,
    readOnlyEnvironment,
  )
  const inspectedBaselineData = inspectedBaseline.data?.data ?? inspectedBaseline.data
  assert.deepEqual(inspectedBaselineData.result, baselineResult)
  assert.deepEqual(inspectedBaselineData.next_discovery, baselineNextDiscovery)
  assert.equal(inspectedBaselineData.fresh_attempts_started_by_inspection, 0)
  assert.deepEqual(await projectFiles(project), baselineSourceBeforeReads)
  const baselineOutput = join(temporaryRoot, "baseline-exchange")
  const baselineExport = cli(
    ["run", "export-baseline", "--run", baselineAlias, "--output", baselineOutput, "--json"],
    0,
    readOnlyEnvironment,
  )
  const exportedRoot = baselineExport.data.output
  assert.equal(baselineExport.data.manifest.schema, "goppi.baseline_case_exchange.manifest.v2")
  assert.deepEqual((await readdir(exportedRoot)).sort(), [
    "export.json",
    "manifest.json",
    "rows.jsonl",
    "schema.json",
    "scope.json",
  ])
  assert.equal((await lstat(exportedRoot)).mode & 0o777, 0o700)
  for (const member of await readdir(exportedRoot)) {
    assert.equal((await lstat(join(exportedRoot, member))).mode & 0o777, 0o600)
  }
  const baselineScope = JSON.parse(await readFile(join(exportedRoot, "scope.json"), "utf8"))
  assert.deepEqual(baselineScope.selection.case_ids, baselineCaseIds)
  const baselineRows = (await readFile(join(exportedRoot, "rows.jsonl"), "utf8"))
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line))
  assert.equal(baselineRows.length, baselineCaseIds.length)
  assert.ok(
    baselineRows.every((row) => row.answer.included === false && row.answer.value === undefined),
  )
  const inspectedStorage = cli(["run", "storage-check", "--json"], 0, readOnlyEnvironment)
  assert.equal(inspectedStorage.data.complete, true)
  assert.equal(inspectedStorage.data.action, "none")
  assert.equal(inspectedStorage.data.deletion_authorized, false)
  assert.match(
    cli(["run", "storage-check", "--human"], 0, readOnlyEnvironment),
    /Canonical observation storage inspection: complete/u,
  )
  for (const retiredFormat of ["v1", "v2"]) {
    const refusedOutput = join(temporaryRoot, `refused-baseline-${retiredFormat}`)
    const retired = cli(
      [
        "run",
        "export-baseline",
        "--run",
        baselineAlias,
        "--output",
        refusedOutput,
        "--format",
        retiredFormat,
        "--json",
      ],
      3,
      readOnlyEnvironment,
    )
    assert.equal(retired.status, "refused")
    await assert.rejects(lstat(refusedOutput), { code: "ENOENT" })
    assert.equal(
      cli(["run", "storage-check", "--format", retiredFormat, "--json"], 3, readOnlyEnvironment)
        .status,
      "refused",
    )
  }
  assert.deepEqual(await projectFiles(project), baselineSourceBeforeReads)

  // Turn one authenticated synthetic baseline failure into a private worksheet. The command
  // fills only source-bound identity; an unchanged worksheet must remain invalid for import.
  const failedBaselineRow = baselineRows.find(
    (row) => row.outcome.primary_status === "observed_false",
  )
  assert.notEqual(failedBaselineRow, undefined, "the better fixture must expose a baseline failure")
  const proposalDraft = cli([
    "propose",
    "draft",
    "--run",
    baselineAlias,
    "--case",
    failedBaselineRow.case_id,
    "--json-envelope",
  ])
  assert.equal(proposalDraft.status, "success")
  assert.equal(proposalDraft.code, "COMMAND_COMPLETED")
  assert.equal(proposalDraft.data.draft_status, "created")
  assert.equal(proposalDraft.data.case_id, failedBaselineRow.case_id)
  assert.equal(proposalDraft.data.import_readiness, "not_checked")
  assert.match(
    proposalDraft.data.output_path,
    /^\.goppi\/authoring\/proposal-draft-[a-f0-9]{64}\.json$/u,
  )
  const proposalDraftPath = join(project, proposalDraft.data.output_path)
  assert.equal((await lstat(proposalDraftPath)).mode & 0o777, 0o600)
  const unchangedDraft = cli(
    ["propose", "import", "--spec", proposalDraft.data.output_path, "--json-envelope"],
    3,
    readOnlyEnvironment,
  )
  assert.equal(unchangedDraft.status, "refused")
  assert.equal(unchangedDraft.code, "COMMAND_INPUT_INVALID")
  assert.ok(unchangedDraft.data.invalid_fields.includes("failure_summary.evidence_strength"))
  assert.ok(unchangedDraft.data.invalid_fields.length > 0)
  assert.ok(unchangedDraft.data.invalid_fields.length <= 8)

  // This completion is a deterministic acceptance actor, not model evidence or human approval.
  const draftSpec = JSON.parse(await readFile(proposalDraftPath, "utf8"))
  const syntheticExampleProposal = JSON.parse(
    await readFile(join(project, exampleRoot, "proposal-import.json"), "utf8"),
  )
  draftSpec.failure_summary.evidence_strength = "strong"
  draftSpec.failure_summary.failure_code = "synthetic_arithmetic_baseline_failure"
  draftSpec.failure_summary.hypothesis =
    "The synthetic baseline subtracts where the declared arithmetic fixture expects addition."
  draftSpec.target = syntheticExampleProposal.target
  draftSpec.prediction = syntheticExampleProposal.prediction
  draftSpec.rollout_budget = syntheticExampleProposal.rollout_budget
  draftSpec.provider = { configuration_label: "synthetic-preview-proposal-draft" }
  await writeFile(proposalDraftPath, JSON.stringify(draftSpec), { mode: 0o600 })
  const importedDraft = cli([
    "propose",
    "import",
    "--spec",
    proposalDraft.data.output_path,
    "--json-envelope",
  ])
  assert.equal(importedDraft.status, "success")
  assert.equal(importedDraft.data.action, "proposal_import")
  assert.equal(importedDraft.data.alias, proposalDraft.data.proposal_id)

  // The same synthetic flow as one command from the installed package, in a directory of its own.
  const tryWorkspace = join(temporaryRoot, "try-workspace")
  await mkdir(tryWorkspace)
  const tryProject = join(tryWorkspace, "goppi-try")
  const missingDocker = cli(
    ["try", "--backend", "docker", "--json"],
    3,
    readOnlyEnvironment,
    60_000,
    tryWorkspace,
  )
  assert.equal(missingDocker.status, "refused")
  assert.equal(missingDocker.failure_code, "DOCKER_EXECUTABLE_UNAVAILABLE")
  assert.deepEqual(await readdir(tryWorkspace), [], "a refused try must not create its directory")
  const beforeForeignTry = await projectFiles(project)
  const foreign = cli(["try", "--dir", project, "--json"], 3, cliEnvironment, 60_000, tryWorkspace)
  assert.equal(foreign.failure_code, "TRY_DIRECTORY_NOT_OWNED")
  assert.deepEqual(await projectFiles(project), beforeForeignTry)

  const tryEnvironment = {
    ...cliEnvironment,
    PATH: pathWithoutEosa(cliEnvironment.PATH, temporaryRoot),
  }
  const tryStarted = Date.now()
  const tryResult = run(bin, ["try", "--human"], tryWorkspace, tryEnvironment, 600_000, 0)
  const tryText = tryResult.stdout
  const tryProgress = tryResult.stderr
  const tryWallTimeMs = Date.now() - tryStarted
  assertTryProgress(tryProgress, "native")
  for (const stage of ["same-batch", "held-in", "held-out"])
    for (const state of ["started", "completed"])
      assert.match(
        tryProgress,
        new RegExp(`^goppi cycle: ${stage} stage ${state} \\(run sha256:[a-f0-9]{64}\\)$`, "mu"),
      )
  assertTryReceipt(tryText, "native")
  const tryStored = cli(
    ["run", "show", "--run", "try-1", "--json"],
    0,
    readOnlyEnvironment,
    60_000,
    tryProject,
  )
  assertStoredTryView(tryStored.data.view, "native")
  assertUncheckedGate(
    cli(["gate", "--run", "try-1", "--human"], 3, tryEnvironment, 60_000, tryProject),
    "native",
  )

  const tryReplayStarted = Date.now()
  const tryReplay = cli(["try", "--json"], 0, tryEnvironment, 120_000, tryWorkspace)
  const tryReplayWallTimeMs = Date.now() - tryReplayStarted
  assertTryJson(tryReplay, tryStored.data.view, "native")
  assert.equal(tryReplay.approved_evalset.alias, draftAlias)
  assert.equal(tryReplay.approved_evalset.draft_digest, drafted.data.draft_digest)
  assert.equal(tryReplay.next_command_working_directory, await realpath(tryProject))
  assert.equal(tryReplay.documentation, await realpath(join(packagedDocs, "QUICKSTART.en.md")))
  assert.match(tryReplay.next_commands[0], / report --run try-1 --human$/u)
  const followupReport = run(
    "sh",
    ["-c", tryReplay.next_commands[0]],
    tryReplay.next_command_working_directory,
    readOnlyEnvironment,
    60_000,
  )
  assert.ok(
    followupReport.stdout.startsWith(
      "better (improvement_met, held_in). The improvement rule was met. Gate not checked (eosa check uninspected).\n",
    ),
    followupReport.stdout,
  )
  assert.match(
    followupReport.stdout,
    /^Eosa check: uninspected \(not run by this command; prior eosa checks are not loaded\)\. No pass or approval is implied; merge is not authorized\. Run goppi gate --run try-1 to check with eosa\.$/mu,
  )
  assert.match(followupReport.stdout, /^### Native attempt receipt duration by stage$/mu)
  for (const stage of ["same_batch", "held_in", "held_out"])
    assert.match(
      followupReport.stdout,
      new RegExp(`^\\| ${stage} \\| 48 \\| \\d+(?:\\.\\d+)? ms \\|$`, "mu"),
    )
  assert.ok(
    !(await readdir(tryProject)).includes(".goppi-try.lock"),
    "a finished try releases its directory lock",
  )
  assert.ok(
    tryReplayWallTimeMs < 60_000,
    `a replayed try reuses the stored run; it took ${tryReplayWallTimeMs} ms`,
  )

  const summary = {
    schema: "goppi.preview_quickstart_smoke.v1",
    status: "passed",
    package: basename(tarball),
    package_sha256: packageSha256,
    backend: "native",
    node: process.version,
    platform: process.platform,
    wall_time_ms: Date.now() - started,
    run_id: view.run_id,
    classification: view.classification,
    observed_change: view.observed_change,
    paired: view.accounting.paired,
    missing: view.accounting.missing,
    baseline_exchange: {
      profile: plan.runner.profile,
      row_count: baselineRows.length,
      answers_included: false,
      source_unchanged_after_reads: true,
    },
    try_run_id: tryStored.data.view.run_id,
    try_wall_time_ms: tryWallTimeMs,
    try_replay_wall_time_ms: tryReplayWallTimeMs,
    commands,
  }
  if (evidenceDirectory !== undefined) {
    await evidence.publish({ tarball, reportText, summary })
  }
  console.log(JSON.stringify(summary))
} finally {
  try {
    await evidence?.cleanup()
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true })
  }
}

async function projectFiles(root) {
  const files = {}
  const visit = async (directory, prefix) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const relative = join(prefix, entry.name)
      const absolute = join(directory, entry.name)
      const stats = await lstat(absolute)
      const identity = `${stats.ino}:${stats.mode}:${stats.mtimeMs}`
      if (entry.isDirectory()) {
        files[relative] = `directory:${identity}`
        await visit(absolute, relative)
      } else if (entry.isFile()) {
        const digest = createHash("sha256")
          .update(await readFile(absolute))
          .digest("hex")
        files[relative] = `${identity}:${digest}`
      } else throw new Error(`unexpected project entry: ${relative}`)
    }
  }
  await visit(root, ".")
  return files
}

function run(file, args, cwd, env, timeout, expected = 0) {
  const commandStarted = Date.now()
  const result = spawnSync(file, args, {
    cwd,
    env,
    encoding: "utf8",
    timeout,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  })
  commands.push({
    command: basename(file),
    args,
    status: result.status,
    wall_time_ms: Date.now() - commandStarted,
  })
  assert.equal(result.error, undefined, `Could not run ${file}: ${result.error?.message}`)
  assert.equal(
    result.status,
    expected,
    `${file} ${args.join(" ")} failed\n${result.stdout}\n${result.stderr}`,
  )
  return result
}

function assertDocumentedCommands(quickstart) {
  assert.ok(
    quickstart.includes("goppi try"),
    "Packed QUICKSTART must document the native first run",
  )
  const commands = [
    "goppi try --human",
    "goppi --version",
    "goppi init --target harness --human",
    "goppi init example --scenario better --human",
    `goppi evalset draft --spec ${exampleRoot}/evalset-authoring.json --human`,
    `goppi evalset approve --draft ${draftAlias} --spec ${exampleRoot}/evalset-approval.json --human`,
    `goppi propose import --spec ${exampleRoot}/proposal-import.json --human`,
    `goppi config plan seal --spec ${exampleRoot}/native-plan-authoring.json --for-self-improvement-gate --human`,
    `goppi cycle --plan ${planAlias} --run preview-1 --for-self-improvement-gate --human`,
    "goppi report --run preview-1 --human",
    "goppi gate --run preview-1 --human",
    "goppi run show --run preview-1 --human",
  ]
  let previous = -1
  for (const command of commands) {
    const current = quickstart.indexOf(command, previous + 1)
    assert.ok(current > previous, `Packed QUICKSTART omits or reorders: ${command}`)
    previous = current
  }
}
