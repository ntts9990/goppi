import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { type FileHandle, link, lstat, mkdir, open, readdir, unlink } from "node:fs/promises"
import { basename, dirname, join } from "node:path"

import { z } from "zod"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { assignSplit } from "../../evalset/split.js"
import {
  atomicWriteCanonicalJson,
  ensureIgnoreFile,
  ensurePrivateProjectDirectory,
  ensurePrivateProjectJsonTemplate,
  readProjectFile,
  resolveProjectArtifactPath,
} from "../../project/artifacts.js"
import { openNonBlockingNoFollow } from "../../project/file-descriptors.js"
import { isExisting, isMissing, syncDirectory } from "../../project/private-filesystem.js"
import { inspectNativeExecutable } from "../../runtime/native-material.js"
import { isSupportedNodeVersion, SUPPORTED_NODE_TEXT } from "../../runtime/node-version.js"

export const LocalExampleScenarioSchema = z.enum([
  "better",
  "worse",
  "unchanged",
  "incomplete",
  "policy-better",
])
export type LocalExampleScenario = z.infer<typeof LocalExampleScenarioSchema>

const NODE_24_IMAGE = "node@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e"
/** The one image every generated example pins for both its runner and its verifier. */
export const LOCAL_EXAMPLE_IMAGE = NODE_24_IMAGE
const CASE_COUNT = 24

type ExampleTimeLimits = Readonly<{ process_ms: number; docker_cli_ms: number }>
/**
 * How long one runner or judge process, and one Docker CLI call, of the example may take. Each ends
 * within a second or two, so these have to outlast a computer that stops for a while: goppi's
 * timers count that pause too, and a due one stops the process even if it has answered. A judge
 * stopped so leaves its pair missing; a runner stopped so counts as a wrong answer. The limits
 * also bound the first command a new user runs: when no judge ever ends, the first stage waits
 * the whole limit 24 times before the run is reported incomplete, 8 minutes of waiting at 20
 * seconds and 24 at 60.
 */
const TIME_LIMITS: ExampleTimeLimits = { process_ms: 20_000, docker_cli_ms: 20_000 }
/**
 * The limits goppi 0.0.3 to 0.0.5 wrote, the only difference between their generated files and
 * this version's. A file that still holds them is the generated example, not an edit: it is
 * accepted and runs as it is on disk, under the limits it names.
 */
const EARLIER_TIME_LIMITS: ExampleTimeLimits = { process_ms: 10_000, docker_cli_ms: 5_000 }
/**
 * Where the editable harness file is written before it is linked into place. Its temporaries are
 * mode 0644, not the private writers' 0600, so a private writer publishing straight into this
 * directory would take one a killed writer left for an unsafe file and refuse every write there:
 * nothing private is published into it, only into the directories below it.
 */
const EDITABLE_FILE_STAGING = ".goppi/examples"
/**
 * The fixed, published split salt of the generated synthetic example. The example's plans name its
 * explore cases before any draft exists, so its salt cannot be generated at drafting; only a
 * `synthetic_fixture` spec may fix one, and its split is public by design. A curated evaluation
 * set writes no salt and drafting generates a private one.
 */
const PUBLIC_SYNTHETIC_EXAMPLE_SPLIT_POLICY = {
  schema: "goppi.split_policy.v1",
  algorithm: "sha256_threshold_v1",
  salt: "local-docker-synthetic-split-18",
  confirm_fraction: 0.5,
} as const

function firstExploreCaseId(): string {
  const selected = createCases().find(
    (evalCase) =>
      assignSplit(evalCase.case_id, PUBLIC_SYNTHETIC_EXAMPLE_SPLIT_POLICY) === "explore",
  )
  if (selected === undefined) throw new Error("EXAMPLE_EXPLORE_PARTITION_MISSING")
  return selected.case_id
}
const EVOLVE_BLOCK = {
  id: "arithmetic-operation",
  start_marker: "// GOPPI:EVOLVE:arithmetic-operation:START",
  end_marker: "// GOPPI:EVOLVE:arithmetic-operation:END",
} as const

export const LOCAL_EXAMPLE_VERIFIER_SCRIPT = [
  "const fs=require('node:fs');",
  "const request=JSON.parse(fs.readFileSync(0,'utf8'));",
  "const expected=JSON.parse(request.material.verifierBody);",
  "let actual;",
  "try { actual=JSON.parse(request.task.assistant_output); } catch { actual=null; }",
  "const pass=actual!==null&&actual.schema==='goppi.synthetic_arithmetic_answer.v1'&&actual.case_id===request.expected.case_id&&actual.answer===expected.expected_answer;",
  "const identity=request.expected;",
  "process.stdout.write(JSON.stringify({schema:'goppi.verifier_response.v2',case_id:identity.case_id,run_id:identity.run_id,variant_id:identity.variant_id,config_hash:identity.config_hash,trace_digest:identity.trace_digest,verifier:identity.verifier,verifier_runtime_digest:identity.verifier_runtime_digest,outcome:{kind:'binary',value:pass}}));",
].join("")

export type LocalExampleResult = Readonly<{
  scenario: LocalExampleScenario
  created: readonly string[]
  existing: readonly string[]
  paths: Readonly<{
    evalset_authoring: string
    evalset_approval: string
    proposal_import: string
    aa_plan_authoring: string
    native_plan_authoring: string
    docker_plan_authoring: string
    comparison_native_plan_authoring: string
    comparison_docker_plan_authoring: string
    synthetic_evidence: string
    task_runner: string
  }>
}>

export async function initLocalExample(
  projectRoot: string,
  input: Readonly<{ scenario: LocalExampleScenario }>,
): Promise<LocalExampleResult> {
  if (!isSupportedNodeVersion(process.versions.node))
    throw new LocalExampleError("NODE_VERSION_UNSUPPORTED")
  const scenario = LocalExampleScenarioSchema.parse(input.scenario)
  const paths = localExamplePaths(scenario)
  await assertCompatibleActiveScenario(projectRoot, scenario)
  const templates = await jsonTemplates(scenario, TIME_LIMITS)
  const outcomes = await Promise.all(
    templates.map(([path, value]) => ensurePrivateProjectJsonTemplate(projectRoot, path, value)),
  )
  const taskRunnerState = await ensureEditableProjectFile(
    projectRoot,
    paths.task_runner,
    taskRunnerSource(scenario),
  )
  const allPaths = [...templates.map(([path]) => path), paths.task_runner]
  const allStates = [...outcomes, taskRunnerState]
  return {
    scenario,
    created: allPaths.filter((_path, index) => allStates[index] === "created"),
    existing: allPaths.filter((_path, index) => allStates[index] === "existing"),
    paths,
  }
}

function localExamplePaths(scenario: LocalExampleScenario): LocalExampleResult["paths"] {
  const prefix = `.goppi/examples/local/${scenario}`
  return {
    evalset_authoring: `${prefix}/evalset-authoring.json`,
    evalset_approval: `${prefix}/evalset-approval.json`,
    proposal_import: `${prefix}/proposal-import.json`,
    aa_plan_authoring: `${prefix}/aa-plan-authoring.json`,
    native_plan_authoring: `${prefix}/native-plan-authoring.json`,
    docker_plan_authoring: `${prefix}/docker-plan-authoring.json`,
    comparison_native_plan_authoring: `${prefix}/comparison-native-plan-authoring.json`,
    comparison_docker_plan_authoring: `${prefix}/comparison-docker-plan-authoring.json`,
    synthetic_evidence: `${prefix}/evidence/synthetic-hypothesis.json`,
    task_runner: "harness/tools/task-runner.mjs",
  }
}

async function jsonTemplates(scenario: LocalExampleScenario, limits: ExampleTimeLimits) {
  const paths = localExamplePaths(scenario)
  const evalsetId = `synthetic-local-${scenario}-v1`
  const proposalId = `synthetic-local-${scenario}-proposal-v1`
  return [
    [paths.evalset_authoring, evalsetAuthoringTemplate(scenario, limits)],
    [paths.evalset_approval, evalsetApprovalTemplate()],
    [paths.synthetic_evidence, syntheticEvidence(scenario)],
    [paths.proposal_import, proposalSpec(scenario, proposalId, paths.synthetic_evidence)],
    [paths.docker_plan_authoring, dockerPlanSpec(evalsetId, proposalId, scenario, limits)],
    [paths.native_plan_authoring, await nativePlanSpec(evalsetId, proposalId, scenario, limits)],
    [
      paths.comparison_docker_plan_authoring,
      comparisonDockerPlanSpec(evalsetId, proposalId, scenario, limits),
    ],
    [
      paths.comparison_native_plan_authoring,
      await comparisonNativePlanSpec(evalsetId, proposalId, scenario, limits),
    ],
    [paths.aa_plan_authoring, await nativeAaPlanSpec(evalsetId, proposalId, scenario, limits)],
  ] as const
}

function evalsetAuthoringTemplate(scenario: LocalExampleScenario, limits: ExampleTimeLimits) {
  return {
    schema: "goppi.evalset_authoring_spec.v1",
    evalset_id: `synthetic-local-${scenario}-v1`,
    created_at: "2026-09-10T00:00:00Z",
    classification: "synthetic_fixture",
    split_policy: PUBLIC_SYNTHETIC_EXAMPLE_SPLIT_POLICY,
    cases: createCases(limits),
  }
}

function evalsetApprovalTemplate() {
  return {
    schema: "goppi.evalset_approval_spec.v1",
    decision: "approved",
    reviewer_id: "TODO",
    decided_at: "TODO",
    leakage_checklist: {
      no_solution_diffs: false,
      no_hidden_verifier_in_authoring: false,
      split_fixed_before_candidate_results: false,
      private_confirm_separated: false,
    },
    case_ids: createCases().map(({ case_id: caseId }) => caseId),
  }
}

export type LocalExampleApproval = Readonly<{ reviewer_id: string; decided_at: string }>

/**
 * Fills the approval fields a generated example leaves as `TODO`, for a caller that drives the
 * shipped synthetic example end to end with nobody at the keyboard (`goppi try`, and the
 * same-condition export under `scripts/`). The caller names itself in `reviewer_id`, because
 * what this writes is a mechanical fill for a generated fixture, not a human leakage review.
 *
 * It only ever fills the scenario's own generated files. Both the evalset authoring file and the
 * approval template must still be what `initLocalExample` writes, or wrote in 0.0.3 to 0.0.5
 * (`EARLIER_TIME_LIMITS`) — the approval may also already carry exactly this fill, so a replay is
 * a no-op — and anything else is refused with `EXAMPLE_TEMPLATE_CHANGED`. An evalset somebody
 * wrote, or edited, is therefore never approved here, whatever directory it sits in.
 */
export async function fillLocalExampleApproval(
  projectRoot: string,
  input: Readonly<{ scenario: LocalExampleScenario; approval: LocalExampleApproval }>,
): Promise<"filled" | "already_filled"> {
  const scenario = LocalExampleScenarioSchema.parse(input.scenario)
  const approval = z
    .object({ reviewer_id: z.string().trim().min(1), decided_at: z.string().datetime() })
    .strict()
    .parse(input.approval)
  const paths = localExamplePaths(scenario)
  const authoring = canonicalJson(await readProjectJson(projectRoot, paths.evalset_authoring))
  const generated = [TIME_LIMITS, EARLIER_TIME_LIMITS].map((limits) =>
    canonicalJson(evalsetAuthoringTemplate(scenario, limits)),
  )
  if (!generated.includes(authoring)) {
    throw new LocalExampleError("EXAMPLE_TEMPLATE_CHANGED")
  }
  const template = evalsetApprovalTemplate()
  const filled = filledApproval(approval)
  const current = canonicalJson(await readProjectJson(projectRoot, paths.evalset_approval))
  if (current === canonicalJson(filled)) return "already_filled"
  if (current !== canonicalJson(template)) throw new LocalExampleError("EXAMPLE_TEMPLATE_CHANGED")
  await ensureIgnoreFile(projectRoot, paths.evalset_approval)
  await atomicWriteCanonicalJson({
    target: await resolveProjectArtifactPath(projectRoot, paths.evalset_approval),
    value: filled,
  })
  return "filled"
}

function filledApproval(approval: LocalExampleApproval) {
  return {
    ...evalsetApprovalTemplate(),
    ...approval,
    leakage_checklist: {
      no_solution_diffs: true,
      no_hidden_verifier_in_authoring: true,
      split_fixed_before_candidate_results: true,
      private_confirm_separated: true,
    },
  }
}

/**
 * Refuses with `EXAMPLE_TEMPLATE_CHANGED` unless every file `initLocalExample` generated for the
 * scenario is still exactly what it wrote, in this version or in 0.0.3 to 0.0.5
 * (`EARLIER_TIME_LIMITS`): the evalset, the synthetic evidence, the proposal, the plan authoring
 * files and the harness task runner, which is also the harness's only file. The approval may be
 * the template or the template carrying exactly `approval`'s fill. A caller that reports its run
 * as "the synthetic example" (`goppi try`) checks this before sealing, so an edited plan or runner
 * is never sealed and reported under that name.
 */
export async function assertLocalExampleUnchanged(
  projectRoot: string,
  input: Readonly<{ scenario: LocalExampleScenario; approval: LocalExampleApproval }>,
): Promise<void> {
  const scenario = LocalExampleScenarioSchema.parse(input.scenario)
  const paths = localExamplePaths(scenario)
  let earlier: Awaited<ReturnType<typeof jsonTemplates>> | undefined
  for (const [index, [path, template]] of (await jsonTemplates(scenario, TIME_LIMITS)).entries()) {
    const current = canonicalJson(await readProjectJson(projectRoot, path))
    const accepted =
      path === paths.evalset_approval
        ? [canonicalJson(template), canonicalJson(filledApproval(input.approval))]
        : [canonicalJson(template)]
    if (accepted.includes(current)) continue
    // File by file, because `initLocalExample` completes a set an earlier version left unfinished.
    earlier ??= await jsonTemplates(scenario, EARLIER_TIME_LIMITS)
    if (canonicalJson(earlier[index]?.[1]) !== current)
      throw new LocalExampleError("EXAMPLE_TEMPLATE_CHANGED")
  }
  const expectedTaskRunner = taskRunnerSource(scenario)
  if (
    (await readEditableProjectText(
      projectRoot,
      paths.task_runner,
      Buffer.byteLength(expectedTaskRunner, "utf8"),
    )) !== expectedTaskRunner
  ) {
    throw new LocalExampleError("EXAMPLE_TEMPLATE_CHANGED")
  }
  // A file added to the harness is not the generated example either: each directory on the way
  // to the task runner holds only the next step towards it.
  const segments = paths.task_runner.split("/")
  for (let depth = 1; depth < segments.length; depth += 1) {
    const directory = segments.slice(0, depth).join("/")
    const entries = await readdir(await resolveProjectArtifactPath(projectRoot, directory))
    if (entries.length !== 1 || entries[0] !== segments[depth]) {
      throw new LocalExampleError("EXAMPLE_TEMPLATE_CHANGED")
    }
  }
}

/** Reads the operator-editable harness file without following a link at its final component. */
async function readEditableProjectText(
  projectRoot: string,
  path: string,
  maxBytes: number,
): Promise<string | undefined> {
  const target = await resolveProjectArtifactPath(projectRoot, path)
  const handle = await openNonBlockingNoFollow(target)
  try {
    const before = await handle.stat()
    if (!before.isFile() || before.nlink !== 1) throw new LocalExampleError("HARNESS_PATH_INVALID")
    if (before.size > maxBytes) return undefined
    const chunks: Uint8Array[] = []
    let totalBytes = 0
    for (;;) {
      const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes - totalBytes + 1))
      const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, null)
      if (bytesRead === 0) break
      totalBytes += bytesRead
      if (totalBytes > maxBytes) return undefined
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)))
    }
    const [after, current] = await Promise.all([handle.stat(), lstat(target)])
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      after.dev !== current.dev ||
      after.ino !== current.ino ||
      current.isSymbolicLink()
    )
      throw new LocalExampleError("HARNESS_PATH_INVALID")
    return Buffer.concat(chunks).toString("utf8")
  } finally {
    await handle.close()
  }
}

async function readProjectJson(projectRoot: string, path: string): Promise<unknown> {
  try {
    return JSON.parse(await readProjectFile(projectRoot, path))
  } catch (cause) {
    if (cause instanceof SyntaxError) throw new LocalExampleError("EXAMPLE_TEMPLATE_CHANGED")
    throw cause
  }
}

function createCases(limits: ExampleTimeLimits = TIME_LIMITS) {
  return Array.from({ length: CASE_COUNT }, (_, index) => {
    const position = index + 1
    const caseId = `synthetic-arithmetic-${String(position).padStart(3, "0")}`
    const left = position * 3
    const right = position + 7
    return {
      case_id: caseId,
      family: "synthetic-arithmetic-conformance",
      instruction: JSON.stringify({
        schema: "goppi.synthetic_arithmetic_task.v1",
        case_id: caseId,
        left,
        right,
        operator: "add",
      }),
      verifier: { verifier_id: "synthetic-arithmetic-verifier-v1", outcome: "binary" },
      budget: {
        max_steps: 1,
        max_tokens: 256,
        max_cost_usd: 0,
        timeout_ms: limits.process_ms,
      },
      source: { kind: "synthetic", reference: `synthetic-conformance/${caseId}` },
      verifier_body: JSON.stringify({
        schema: "goppi.synthetic_arithmetic_verifier_body.v1",
        expected_answer: left + right,
      }),
    }
  })
}

function syntheticEvidence(scenario: LocalExampleScenario) {
  return {
    schema: "goppi.synthetic_hypothesis_fixture.v1",
    scenario,
    classification: "synthetic_conformance",
    statement:
      "Predeclared deterministic hypothesis fixture; this is neither model-execution evidence nor human approval.",
  }
}

function proposalSpec(scenario: LocalExampleScenario, proposalId: string, evidencePath: string) {
  return {
    schema: "goppi.proposal_import_spec.v1",
    proposal_id: proposalId,
    created_at: "2026-09-10T00:05:00Z",
    failure_summary: {
      summary_id: `synthetic-${scenario}-hypothesis-v1`,
      evidence_strength: "strong",
      failure_code: "arithmetic_behavior_hypothesis",
      hypothesis: "The arithmetic operation in the bounded task runner should be changed.",
      evidence_refs: [{ kind: "evidence", path: evidencePath }],
    },
    target: {
      component: "tool_implementations",
      path: "harness/tools/task-runner.mjs",
      evolve_block: EVOLVE_BLOCK,
      replacement: candidateOperation(scenario),
    },
    prediction: {
      benefit: "The deterministic arithmetic observations should match the declared scenario.",
      regressions: [
        {
          risk: "The changed arithmetic operation may reduce matching outputs.",
          case_ids: [`explore:${firstExploreCaseId()}`],
        },
      ],
    },
    rollout_budget: { max_runs: 72, max_cost_usd: 0 },
    provider: { configuration_label: `synthetic-${scenario}-import-v1` },
  }
}

function dockerPlanSpec(
  evalsetId: string,
  proposalId: string,
  _scenario: LocalExampleScenario,
  limits: ExampleTimeLimits,
) {
  return {
    schema: "goppi.local_docker_cycle_plan_authoring.v5",
    plan_id: `${proposalId}-plan`,
    approved_draft: evalsetId,
    proposal: proposalId,
    runner: {
      profile: "deterministic_node_conformance",
      image_repo_digest: NODE_24_IMAGE,
      executable: "/usr/local/bin/node",
      network: "none",
      ordinary_environment_names: [],
      credential_environment_names: [],
    },
    verifier: {
      image_repo_digest: NODE_24_IMAGE,
      executable: "/usr/local/bin/node",
      argv: ["-e", LOCAL_EXAMPLE_VERIFIER_SCRIPT],
      protocol: "json_stdio_v2",
      network: "none",
    },
    resources: {
      workload_timeout_ms: limits.process_ms,
      docker_cli_timeout_ms: limits.docker_cli_ms,
      output_bytes: 65_536,
      memory_bytes: 134_217_728,
      cpu_count: 1,
      pids: 64,
      tmpfs_bytes: 16_777_216,
      work_tmpfs_bytes: 16_777_216,
    },
    repeats: 1,
    measurement_policy: {
      schema: "goppi.measurement_policy.v2",
      profile: "stable",
      expected_repeats: 1,
      stable_claims: [
        "catastrophe_absence",
        "target_improvement",
        "non_regression",
        "confirmation_readiness",
        "evaluation_reliability",
        "data_completeness",
        "selection_validity",
      ],
      primary_metric: {
        kind: "paired_binary_task_success_rate",
        success_source: "independent_verifier",
        analysis_unit: "case",
        contrast: "candidate_minus_baseline",
      },
      primary_inference_repeat_index: 0,
      confirmation: { mode: "disabled" },
      fixed_horizon: {
        alpha: 0.05,
        minimum_meaningful_improvement: 0.05,
        non_inferiority_margin: 0.1,
        minimum_pairs: 12,
      },
      completeness: { maximum_case_drop_rate: 0 },
      aa: { alpha: 0.05, minimum_splits: 20, minimum_agreement: 0.8 },
    },
    gate_policy: {
      schema: "goppi.gate_claim_policy.v1",
      required_claims: {
        same_batch: [
          { claim_id: "catastrophe_absence", effect: "disqualifying" },
          { claim_id: "data_completeness", effect: "validity" },
        ],
        held_in: [
          { claim_id: "catastrophe_absence", effect: "disqualifying" },
          { claim_id: "data_completeness", effect: "validity" },
          { claim_id: "target_improvement", effect: "disqualifying" },
        ],
        held_out: [
          { claim_id: "data_completeness", effect: "validity" },
          { claim_id: "non_regression", effect: "disqualifying" },
          { claim_id: "confirmation_readiness", effect: "validity" },
        ],
      },
    },
  }
}

function taskRunnerSource(scenario: LocalExampleScenario): string {
  return [
    "export async function runTask(instruction) {",
    "  const task = JSON.parse(instruction)",
    '  if (task.schema !== "goppi.synthetic_arithmetic_task.v1" || task.operator !== "add" || !Number.isFinite(task.left) || !Number.isFinite(task.right)) {',
    '    throw new TypeError("invalid synthetic arithmetic instruction")',
    "  }",
    EVOLVE_BLOCK.start_marker,
    `  ${baselineOperation(scenario)}`,
    EVOLVE_BLOCK.end_marker,
    '  return JSON.stringify({ schema: "goppi.synthetic_arithmetic_answer.v1", case_id: task.case_id, answer })',
    "}",
    "",
  ].join("\n")
}

function baselineOperation(scenario: LocalExampleScenario): string {
  return scenario === "better" || scenario === "policy-better"
    ? "const answer = task.left - task.right"
    : "const answer = task.left + task.right"
}

function candidateOperation(scenario: LocalExampleScenario): string {
  switch (scenario) {
    case "better":
    case "policy-better":
      return "  const answer = task.left + task.right"
    case "worse":
      return "  const answer = task.left - task.right"
    case "unchanged":
      return "  const answer = Number(task.left) + Number(task.right)"
    case "incomplete":
      // The runner ends its own process for one case with an end goppi cannot tell from a kill
      // sent from outside, so it never counts it against the candidate and leaves the case
      // missing, which this scenario shows. That end is a signal natively, where any exit status
      // is the candidate's own, and SIGKILL's exit status in a container. There the runner is PID 1,
      // the kernel drops a SIGKILL it sends itself (pid_namespaces(7), kernel/signal.c), and a
      // fault's signal would be the candidate's. A runner that is not PID 1 and is still running
      // had its kill refused, and `abort()` ends it with a signal all the same, its own SIGABRT or
      // the fault it falls back to.
      return [
        `  if (task.case_id === ${JSON.stringify(firstExploreCaseId())}) {`,
        "    try {",
        '      process.kill(process.pid, "SIGKILL")',
        "    } catch {}",
        "    if (process.pid === 1) process.exit(137)",
        "    process.abort()",
        "  }",
        "  const answer = task.left + task.right",
      ].join("\n")
  }
}

async function assertCompatibleActiveScenario(
  projectRoot: string,
  scenario: LocalExampleScenario,
): Promise<void> {
  const path = ".goppi/examples/local/active-scenario.json"
  await ensurePrivateProjectJsonTemplate(projectRoot, path, {
    schema: "goppi.local_example_selection.v1",
    scenario,
  })
  const selected = z
    .object({
      schema: z.literal("goppi.local_example_selection.v1"),
      scenario: LocalExampleScenarioSchema,
    })
    .strict()
    .parse(JSON.parse(await readProjectFile(projectRoot, path)))
  if (selected.scenario !== scenario) throw new LocalExampleError("SCENARIO_CONFLICT")
}

/**
 * Creates the operator-editable harness file whole or not at all, and never replaces one that
 * exists. The content is written and synced under a temporary in `.goppi/examples/`, then linked
 * into place, so a writer stopped before the link leaves no target and a rerun creates it; one
 * stopped after the link leaves the target at two links, which is refused. The temporary is
 * named as the private writers name theirs (`.<name>.<pid>.<uuid>.tmp`), so `goppi try` reports
 * one a killed writer left; it sits outside `harness/`, so no harness snapshot holds it.
 *
 * A harness on another filesystem than `.goppi/` (a mount point or bind mount) cannot be linked
 * to, and keeps the write it had before: created in place, then written, so a writer stopped
 * part way there can still leave a partial file.
 */
async function ensureEditableProjectFile(
  projectRoot: string,
  relativePath: string,
  content: string,
): Promise<"created" | "existing"> {
  const initialTarget = await resolveProjectArtifactPath(projectRoot, relativePath)
  await mkdir(dirname(initialTarget), { recursive: true, mode: 0o755 })
  const target = await resolveProjectArtifactPath(projectRoot, relativePath)
  const staging = await ensurePrivateProjectDirectory(projectRoot, EDITABLE_FILE_STAGING)
  const staged = await linkStagedFile(staging, target, content)
  if (staged === "created") return "created"
  if (staged === "cross_device") return createInPlace(target, content)
  return existingEditableFile(target)
}

async function linkStagedFile(
  staging: string,
  target: string,
  content: string,
): Promise<"created" | "existing" | "cross_device"> {
  const temporary = join(staging, `.${basename(target)}.${process.pid}.${crypto.randomUUID()}.tmp`)
  const handle = await open(
    temporary,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o644,
  )
  let outcome: "created" | "existing" | "cross_device" = "existing"
  let failure: unknown
  try {
    await handle.writeFile(content, "utf8")
    await handle.sync()
    try {
      await link(temporary, target)
      outcome = "created"
    } catch (cause) {
      if (isCrossDevice(cause)) outcome = "cross_device"
      else if (!isExisting(cause)) throw cause
    }
    if (outcome === "created") {
      if (!(await namesHandle(target, handle))) throw new LocalExampleError("HARNESS_PATH_INVALID")
      await syncDirectory(dirname(target))
    }
  } catch (cause) {
    failure = cause
  }
  try {
    // Only this writer's own temporary, still naming the file it holds open, is removed.
    if (await namesHandle(temporary, handle)) {
      await unlink(temporary)
      await syncDirectory(staging)
    }
  } catch (cause) {
    failure ??= cause
  } finally {
    await handle.close()
  }
  if (failure !== undefined) throw failure
  return outcome
}

/** The write from before the staging, for a harness no link from `.goppi/` can reach. */
async function createInPlace(target: string, content: string): Promise<"created" | "existing"> {
  try {
    const handle = await open(
      target,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o644,
    )
    try {
      await handle.writeFile(content, "utf8")
      await handle.sync()
    } finally {
      await handle.close()
    }
    return "created"
  } catch (cause) {
    if (!isExisting(cause)) throw cause
    return existingEditableFile(target)
  }
}

async function existingEditableFile(target: string): Promise<"existing"> {
  const stats = await lstat(target)
  if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== 1) {
    throw new LocalExampleError("HARNESS_PATH_INVALID")
  }
  return "existing"
}

function isCrossDevice(cause: unknown): boolean {
  return cause instanceof Error && "code" in cause && cause.code === "EXDEV"
}

async function namesHandle(path: string, handle: FileHandle): Promise<boolean> {
  try {
    const [opened, current] = await Promise.all([handle.stat(), lstat(path)])
    return current.dev === opened.dev && current.ino === opened.ino
  } catch (cause) {
    if (isMissing(cause)) return false
    throw cause
  }
}

export type LocalExampleErrorCode =
  | "EXAMPLE_TEMPLATE_CHANGED"
  | "HARNESS_PATH_INVALID"
  | "NODE_VERSION_UNSUPPORTED"
  | "SCENARIO_CONFLICT"

/** The remediation for `NODE_VERSION_UNSUPPORTED`, naming the supported Node.js releases. */
export const LOCAL_EXAMPLE_NODE_REMEDIATION = `Use ${SUPPORTED_NODE_TEXT}.`

export class LocalExampleError extends Error {
  readonly code: LocalExampleErrorCode

  constructor(code: LocalExampleErrorCode) {
    super(code)
    this.name = "LocalExampleError"
    this.code = code
  }
}

const COMPARISON_MEASUREMENT_POLICY_V3 = {
  schema: "goppi.measurement_policy.v3",
  question: "improvement",
  one_means: "pass",
  error_per_direction: "0.05",
  improvement_threshold: "0.05",
  missing_outcomes: "count_against_candidate",
  minimum_pairs: 12,
  maximum_case_drop_rate: "0",
} as const

const COMPARISON_GATE_POLICY = {
  schema: "goppi.gate_claim_policy.v1",
  required_claims: {
    same_batch: [],
    held_in: [
      { claim_id: "data_completeness", effect: "validity" },
      { claim_id: "target_improvement", effect: "disqualifying" },
    ],
    held_out: [],
  },
} as const

function comparisonDockerPlanSpec(
  evalsetId: string,
  proposalId: string,
  scenario: LocalExampleScenario,
  limits: ExampleTimeLimits,
) {
  const base = dockerPlanSpec(evalsetId, proposalId, scenario, limits)
  return {
    ...base,
    plan_id: `${proposalId}-comparison-docker-plan`,
    measurement_policy: COMPARISON_MEASUREMENT_POLICY_V3,
    independence_declared: true,
    gate_policy: COMPARISON_GATE_POLICY,
  }
}

async function comparisonNativePlanSpec(
  evalsetId: string,
  proposalId: string,
  scenario: LocalExampleScenario,
  limits: ExampleTimeLimits,
) {
  const base = await nativePlanSpec(evalsetId, proposalId, scenario, limits)
  return {
    ...base,
    plan_id: `${proposalId}-comparison-native-plan`,
    measurement_policy: COMPARISON_MEASUREMENT_POLICY_V3,
    independence_declared: true,
    gate_policy: COMPARISON_GATE_POLICY,
  }
}

async function nativePlanSpec(
  evalsetId: string,
  proposalId: string,
  scenario: LocalExampleScenario,
  limits: ExampleTimeLimits,
) {
  const docker = dockerPlanSpec(evalsetId, proposalId, scenario, limits)
  const inspectedExecutable = await inspectNativeExecutable(process.execPath)
  const nodeDigest = inspectedExecutable.contentDigest
  const executable = { path: process.execPath, content_digest: nodeDigest }
  return {
    schema: "goppi.local_native_cycle_plan_authoring.v2",
    backend: "native",
    plan_id: `${proposalId}-native-plan`,
    approved_draft: evalsetId,
    proposal: proposalId,
    runner: {
      profile: "deterministic_node_conformance",
      executable,
      profile_identity_digest: nodeDigest,
      ordinary_environment_names: [],
      credential_environment_names: [],
    },
    verifier: {
      executable,
      profile_identity_digest: `sha256:${createHash("sha256").update(LOCAL_EXAMPLE_VERIFIER_SCRIPT).digest("hex")}`,
      argv: ["-e", LOCAL_EXAMPLE_VERIFIER_SCRIPT],
      protocol: "json_stdio_v2",
    },
    resources: {
      workload_timeout_ms: limits.process_ms,
      termination_grace_ms: 1000,
      stdout_bytes: 65536,
      stderr_bytes: 65536,
    },
    repeats: docker.repeats,
    measurement_policy: docker.measurement_policy,
    gate_policy: docker.gate_policy,
  }
}

async function nativeAaPlanSpec(
  evalsetId: string,
  proposalId: string,
  scenario: LocalExampleScenario,
  limits: ExampleTimeLimits,
) {
  const native = await nativePlanSpec(evalsetId, proposalId, scenario, limits)
  const measurement = native.measurement_policy
  return {
    schema: "goppi.local_aa_pair_plan_authoring.v2",
    backend: "native",
    plan_id: `${evalsetId}-aa-plan`,
    approved_draft: evalsetId,
    profile: "conformance_only",
    runner: native.runner,
    verifier: native.verifier,
    resources: native.resources,
    repeats: 1,
    arm_order: ["baseline", "candidate"],
    rollout_budget: {
      max_runner_attempts:
        2 *
        createCases().filter(
          (item) => assignSplit(item.case_id, PUBLIC_SYNTHETIC_EXAMPLE_SPLIT_POLICY) === "explore",
        ).length,
      max_cost_usd: 0,
    },
    measurement_policy: {
      ...measurement,
      schema: "goppi.measurement_policy.v2",
      primary_metric: {
        kind: "paired_binary_task_success_rate",
        success_source: "independent_verifier",
        analysis_unit: "case",
        contrast: "candidate_minus_baseline",
      },
      fixed_horizon: { ...measurement.fixed_horizon, minimum_meaningful_improvement: 0.05 },
    },
  }
}
