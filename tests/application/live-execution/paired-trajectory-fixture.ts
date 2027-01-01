import { createHash, randomUUID } from "node:crypto"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { ApplicationCommandRequest } from "../../../src/application/command-contracts.js"
import { initializeProject } from "../../../src/application/init.js"
import { createLocalDockerCommandPort } from "../../../src/application/live-execution/command.js"
import { runLocalNativeCycle } from "../../../src/application/live-execution/cycle.js"
import { fillLocalExampleApproval } from "../../../src/application/live-execution/example.js"
import { readNativePiBaseIdentityForProfile } from "../../../src/application/live-execution/native-pi-identity.js"
import {
  createLocalNativeCyclePlan,
  loadLocalNativeCyclePlan,
  storeLocalNativeCyclePlan,
} from "../../../src/application/live-execution/native-plan.js"
import type { PiThinkingLevel } from "../../../src/application/live-execution/pi-profile.js"
import { PI_1_8_0_PROFILE_DESCRIPTOR } from "../../../src/application/live-execution/pi-profile-descriptor.js"
import { LocalProposalImportSpecSchema } from "../../../src/application/live-execution/proposal-import.js"
import { resolveLocalReference } from "../../../src/application/live-execution/references.js"
import type { PackageMeasurement } from "../../../src/application/package-measurement.js"
import { assignSplit } from "../../../src/evalset/split.js"
import { developmentStageCaseIds } from "../../../src/evalset/stage-partition.js"
import { loadApprovedEvalset } from "../../../src/evalset/storage.js"
import { MeasurementPolicyV2Schema } from "../../../src/measurement/policy.js"
import type { LocalNativeExecutor } from "../../../src/runtime/native-contracts.js"
import {
  sealNativeProcessReceipt,
  validateAnyNativeProcessRequest,
} from "../../../src/runtime/native-contracts.js"
import { inspectNativeExecutable } from "../../../src/runtime/native-material.js"
import { capturedOutput } from "../../runtime/captured-output.js"
import { exampleDeclaredModel } from "../../support/provider-selection.js"
import { generatedFormSalt, keepSplitSalt } from "../split-salt-canary.js"
import {
  type PiToolLifecycleOptions,
  piToolLifecycleStream,
} from "./paired-trajectory-tool-events.js"

/**
 * A salt in the generated form that splits the 24 example cases exactly as the example's published
 * salt does. Its label's counter was found by searching; the fixture checks the split each time.
 */
const EXAMPLE_SPLIT_GENERATED_FORM_SALT = generatedFormSalt(
  "goppi-test-example-partition-salt-8520951",
)

/** The example's published salt puts 12 of its 24 cases in each split. */
const EXAMPLE_CASES_PER_SPLIT = 12
const DEFAULT_REPEATS = 2

export async function preparePairedTrajectoryCycleFixture(
  root: string,
  options: Readonly<{
    prepareHarness?: () => Promise<void>
    comparison?: boolean
    /** Runner calls after this count are unavailable, which closes that stage as a partial stop. */
    runnerUnavailableAfter?: number
    /** Baseline passes and candidate fails, so held_in's target improvement fails. */
    candidateRegresses?: boolean
    /** Keeps only this many explore cases. The example has 12. */
    exploreCases?: number
    /** Keeps only this many confirm cases. The example has 12. */
    confirmCases?: number
    /** Runs of each case in each arm. The default is 2. */
    repeats?: number
    /**
     * Drafts the example without its published salt, reusing a kept salt as for one goppi
     * generated. That salt splits the cases as the published one does, so the run is the same.
     */
    generatedSplitSalt?: boolean
    /** Seals this analysis plan with the native plan. */
    analysisPlan?: unknown
    /** Seals the plan from the authoring version that carries a per-case arm schedule. */
    armSchedule?: boolean
    /** Replaces fields of the Pi runner that the native plan seals; `undefined` removes a field. */
    runner?: Readonly<Record<string, unknown>>
    /** Replaces the approved rollout cost cap of the paired run. */
    rolloutCostUsd?: number
    /** Replaces the time limit of one attempt. The example has 10 seconds. */
    attemptTimeoutMs?: number
    /** Replaces the step limit of each case. The fixture has 4. */
    caseMaxSteps?: number
    /** Replaces the output limit of each case. */
    caseMaxTokens?: number
    /** Replaces `resources.stdout_bytes`. The example has 65,536. */
    stdoutBytes?: number
    /** Appends extra text (such as non-ASCII characters) to each case instruction. */
    instructionSuffix?: string
    /** Replaces the smallest number of pairs and the error rate of the improvement rule. */
    improvementRule?: Readonly<{ minimum_pairs: number; alpha: number }>
    /** Declares this thinking level in the plan, and the request field that carries it. */
    thinkingLevel?: PiThinkingLevel
    /** What the messages of a runner call say about the API and the model that answered. */
    answeredBy?: AnsweredBy
  }> = {},
) {
  const command = createLocalDockerCommandPort({
    resolveCredential: async () => ({}),
    dockerExecutable: "/never-docker",
  })
  if (
    (await command(request(root, "init", ["example", "--scenario", "better"]))).status !== "success"
  )
    throw new Error("init failed")
  await initializeProject(root, "./harness")
  await options.prepareHarness?.()
  await fillLocalExampleApproval(root, {
    scenario: "better",
    approval: { reviewer_id: "trajectory-fixture", decided_at: "2026-10-18T00:00:00.000Z" },
  })
  const base = ".goppi/examples/local/better"
  const evalsetPath = join(root, base, "evalset-authoring.json")
  const evalset = JSON.parse(await readFile(evalsetPath, "utf8"))
  const repeats = options.repeats ?? DEFAULT_REPEATS
  const remaining = {
    explore: options.exploreCases ?? EXAMPLE_CASES_PER_SPLIT,
    confirm: options.confirmCases ?? EXAMPLE_CASES_PER_SPLIT,
  }
  const cases = evalset.cases.filter((item: { case_id: string }) => {
    const split = assignSplit(item.case_id, evalset.split_policy)
    remaining[split] -= 1
    return remaining[split] >= 0
  })
  const { salt: publishedSalt, ...generatedSplitPolicy } = evalset.split_policy
  if (options.generatedSplitSalt) {
    const kept = { ...evalset.split_policy, salt: EXAMPLE_SPLIT_GENERATED_FORM_SALT }
    if (
      evalset.cases.some(
        (item: { case_id: string }) =>
          assignSplit(item.case_id, kept) !== assignSplit(item.case_id, evalset.split_policy),
      )
    )
      throw new Error(`the generated-form salt no longer splits the example as ${publishedSalt}`)
    await keepSplitSalt(root, evalset.evalset_id, kept.salt)
  }
  await writeFile(
    evalsetPath,
    JSON.stringify({
      ...evalset,
      split_policy: options.generatedSplitSalt ? generatedSplitPolicy : evalset.split_policy,
      cases: cases.map((item: { instruction: string; budget: Record<string, unknown> }) => ({
        ...item,
        ...(options.instructionSuffix === undefined
          ? {}
          : { instruction: `${item.instruction}\n${options.instructionSuffix}` }),
        budget: {
          ...item.budget,
          max_steps: options.caseMaxSteps ?? 4,
          max_cost_usd: 1,
          ...(options.attemptTimeoutMs === undefined
            ? {}
            : { timeout_ms: options.attemptTimeoutMs }),
          ...(options.caseMaxTokens === undefined ? {} : { max_tokens: options.caseMaxTokens }),
        },
      })),
    }),
  )
  if (cases.length < evalset.cases.length) {
    const approvalPath = join(root, base, "evalset-approval.json")
    const approval = JSON.parse(await readFile(approvalPath, "utf8"))
    const kept = new Set(cases.map((item: { case_id: string }) => item.case_id))
    await writeFile(
      approvalPath,
      JSON.stringify({
        ...approval,
        case_ids: approval.case_ids.filter((caseId: string) => kept.has(caseId)),
      }),
    )
  }
  const proposalPath = join(root, base, "proposal-import.json")
  const proposal = LocalProposalImportSpecSchema.parse(
    JSON.parse(await readFile(proposalPath, "utf8")),
  )
  await writeFile(
    proposalPath,
    JSON.stringify({
      ...proposal,
      rollout_budget: {
        ...proposal.rollout_budget,
        max_runs: 200,
        max_cost_usd: options.rolloutCostUsd ?? 200,
      },
    }),
  )
  const identity = await readNativePiBaseIdentityForProfile(PI_1_8_0_PROFILE_DESCRIPTOR)
  const executableDigest = (await inspectNativeExecutable(process.execPath)).contentDigest
  const piRunner = {
    profile: "pi_1_8_0",
    executable: { path: process.execPath, content_digest: executableDigest },
    profile_identity_digest: identity.base_profile_identity_digest,
    provider: "openai_compatible",
    endpoint: "https://models.example.com/v1",
    model: "example-model-1",
    ordinary_environment_names: [],
    credential_environment_names: ["EXAMPLE_PROVIDER_API_KEY"],
    pi_resources: { extension_entrypoints: ["harness/tools/task-runner.mjs"] },
    declared_model: exampleDeclaredModel({ reasoning: options.thinkingLevel !== undefined }),
    ...(options.thinkingLevel === undefined ? {} : { thinking_level: options.thinkingLevel }),
  } as const
  for (const [name, args] of [
    ["evalset", ["draft", "--spec", `${base}/evalset-authoring.json`]],
    [
      "evalset",
      [
        "approve",
        "--draft",
        "synthetic-local-better-v1",
        "--spec",
        `${base}/evalset-approval.json`,
      ],
    ],
    ["propose", ["import", "--spec", `${base}/proposal-import.json`]],
    [
      "config",
      [
        "plan",
        "seal",
        "--for-self-improvement-gate",
        "--spec",
        `${base}/native-plan-authoring.json`,
      ],
    ],
  ] as const) {
    const response = await command(request(root, name, args))
    if (response.status !== "success") throw new Error(`${name}: ${JSON.stringify(response)}`)
  }
  const digest = await resolveLocalReference(
    root,
    "plan",
    "synthetic-local-better-proposal-v1-native-plan",
  )
  const original = await loadLocalNativeCyclePlan(root, digest)
  const {
    content_digest: _digest,
    measurement_policy_digest: _measurement,
    gate_policy_digest: _gateDigest,
    arm_schedule: _armSchedule,
    ...stored
  } = original
  const { content_digest: _gateContent, ...gate } = stored.gate_policy
  const plan = createLocalNativeCyclePlan(
    {
      ...stored,
      schema: "goppi.local_native_cycle_plan_authoring.v2",
      runner: Object.fromEntries(
        Object.entries({ ...piRunner, ...options.runner }).filter(
          ([, value]) => value !== undefined,
        ),
      ),
      repeats,
      ...(options.comparison
        ? {
            measurement_policy: {
              schema: "goppi.measurement_policy.v3",
              one_means: "pass",
              question: "improvement",
              improvement_threshold: "0.05",
            },
            gate_policy: {
              schema: "goppi.gate_claim_policy.v1",
              required_claims: { same_batch: [], held_in: [], held_out: [] },
            },
            independence_declared: true,
          }
        : {
            measurement_policy: {
              ...stored.measurement_policy,
              expected_repeats: repeats,
              fixed_horizon: {
                ...MeasurementPolicyV2Schema.parse(stored.measurement_policy).fixed_horizon,
                ...options.improvementRule,
              },
            },
            gate_policy: gate,
          }),
      resources: {
        ...stored.resources,
        ...(options.attemptTimeoutMs === undefined
          ? {}
          : { workload_timeout_ms: options.attemptTimeoutMs }),
        ...(options.stdoutBytes === undefined ? {} : { stdout_bytes: options.stdoutBytes }),
      },
      ...(options.analysisPlan === undefined ? {} : { analysis_plan: options.analysisPlan }),
    },
    {
      forSelfImprovementGate: !options.comparison,
      approvedDraftDigest: stored.approved_draft,
      proposalDigest: stored.proposal,
      stageCases: developmentStageCaseIds(
        (await loadApprovedEvalset(join(root, "goppi.project.json"), stored.approved_draft))
          .partition,
      ),
    },
  )
  await storeLocalNativeCyclePlan(root, plan, { forSelfImprovementGate: !options.comparison })
  let credentialCallCount = 0
  const resolveCredential = async () => {
    credentialCallCount += 1
    return { EXAMPLE_PROVIDER_API_KEY: "synthetic-only" }
  }
  const defaultModel =
    plan.runner.profile === "pi_1_8_0" && plan.runner.provider !== undefined
      ? { provider: plan.runner.provider, model: plan.runner.model }
      : undefined
  const controlled = controlledExecutor(
    options.runnerUnavailableAfter,
    options.candidateRegresses,
    options.answeredBy,
    plan.arm_schedule.stages[0]?.repeats[0]?.first_arms[0] ?? "baseline",
    defaultModel,
  )
  return {
    root,
    plan,
    resolveCredential,
    executor: controlled.executor,
    calls: controlled.calls,
    caseIds: controlled.caseIds,
    credentialCalls: () => credentialCallCount,
  }
}

function request(
  root: string,
  command: ApplicationCommandRequest["command"],
  args: readonly string[],
): ApplicationCommandRequest {
  return {
    schema: "goppi.command_request.v1",
    command,
    args,
    format: "json",
    host: { kind: "pi_extension", trusted: true, has_ui: true },
    system: { cwd: root, env: {}, node_version: process.versions.node, platform: process.platform },
  }
}

function controlledExecutor(
  runnerUnavailableAfter?: number,
  candidateRegresses = false,
  answeredBy?: AnsweredBy,
  firstScheduledArm: "baseline" | "candidate" = "baseline",
  defaultModel?: Readonly<{ provider: string; model: string }>,
): {
  executor: LocalNativeExecutor
  calls: () => number
  caseIds: () => readonly string[]
} {
  let calls = 0
  let runnerCalls = 0
  let firstInstruction: string | undefined
  let firstSnapshot: string | undefined
  const firstCaseIds: string[] = []
  const armCalls = { baseline: 0, candidate: 0 }
  const executor: LocalNativeExecutor = {
    execute: async (raw, options) => {
      calls += 1
      const checked = validateAnyNativeProcessRequest(raw)
      if (!checked.ok) return { kind: "unavailable", code: checked.code, retryable: false }
      const request = checked.request
      let stdout: string
      if (request.operation === "runner") {
        runnerCalls += 1
        if (runnerUnavailableAfter !== undefined && runnerCalls > runnerUnavailableAfter)
          return { kind: "unavailable", code: "NATIVE_PLATFORM_UNSUPPORTED", retryable: false }
        firstInstruction ??= request.stdin.content
        firstSnapshot ??= request.harness_snapshot.source_digest
        const isFirstArm = request.harness_snapshot.source_digest === firstSnapshot
        const isBaseline = firstScheduledArm === "baseline" ? isFirstArm : !isFirstArm
        const arm = isBaseline ? "baseline" : "candidate"
        const override = answeredBy?.(arm, armCalls[arm]++)
        stdout = piStream(
          request.stdin.content === firstInstruction && isBaseline,
          override === undefined && defaultModel === undefined
            ? undefined
            : { api: "openai-responses", ...defaultModel, ...override },
        )
        options?.onStdoutChunk?.(new TextEncoder().encode(stdout), String(1_000 + calls))
      } else {
        const input = JSON.parse(request.stdin.content)
        if (!firstCaseIds.includes(input.expected.case_id) && firstCaseIds.length < 2)
          firstCaseIds.push(input.expected.case_id)
        stdout = JSON.stringify({
          schema: "goppi.verifier_response.v2",
          case_id: input.expected.case_id,
          run_id: input.expected.run_id,
          variant_id: input.expected.variant_id,
          config_hash: input.expected.config_hash,
          trace_digest: input.expected.trace_digest,
          verifier: input.expected.verifier,
          verifier_runtime_digest: input.expected.verifier_runtime_digest,
          outcome: {
            kind: "binary",
            value:
              input.expected.variant_id === (candidateRegresses ? "baseline" : "candidate") ||
              input.expected.case_id === firstCaseIds[1],
          },
        })
      }
      const digest = (value: string) => `sha256:${createHash("sha256").update(value).digest("hex")}`
      return {
        kind: "observed",
        process: { kind: "completed", exitCode: 0, stdout, stderr: "" },
        output: capturedOutput(stdout),
        cleanup: "complete",
        receipt: sealNativeProcessReceipt({
          schema: "goppi.native_process_receipt.v1",
          backend: "native",
          evidence_class: "trusted_local_operator_observation",
          attempt_id: request.attempt_id,
          request_digest: checked.requestDigest,
          executable_digest: request.executable.content_digest,
          executable_source: "verified_host_system_path",
          profile_identity_digest: request.profile_identity_digest,
          snapshot_digest: request.harness_snapshot.source_digest,
          platform: process.platform === "linux" ? "linux" : "darwin",
          architecture: process.arch,
          process_instance_id: randomUUID(),
          observed_pid: 1,
          observed_pgid: 1,
          observed_start_token: "fixture",
          termination_reason: "completed",
          exit_code: 0,
          exit_signal: null,
          output_available: true,
          stdout: { bytes: Buffer.byteLength(stdout), digest: digest(stdout), truncated: false },
          stderr: { bytes: 0, digest: digest(""), truncated: false },
          observed_started_at: "2026-10-18T00:00:00.000Z",
          observed_finished_at: "2026-10-18T00:00:01.000Z",
          duration_ms: 1_000,
        }),
      }
    },
    recover: async () => ({ kind: "unavailable", code: "STORAGE_FAILED", retryable: false }),
  }
  return { executor, calls: () => calls, caseIds: () => firstCaseIds }
}

type AnsweredBy = (
  arm: "baseline" | "candidate",
  callIndex: number,
) => NonNullable<PiToolLifecycleOptions["answeredBy"]>

function piStream(isError: boolean, answeredBy?: PiToolLifecycleOptions["answeredBy"]): string {
  return piToolLifecycleStream({
    isError,
    ...(answeredBy === undefined ? {} : { answeredBy }),
    finalText: isError ? "synthetic first answer" : "synthetic answer",
  })
}

/** Test-only deterministic composition source; caller owns this private directory and cleanup. */
export async function createPairedTrajectoryFixture(
  input: Readonly<{ projectRoot: string; alias?: string }>,
) {
  const fixture = await preparePairedTrajectoryCycleFixture(input.projectRoot)
  const alias = input.alias ?? "trajectory-f2"
  const result = await runLocalNativeCycle({
    forSelfImprovementGate: true,
    projectRoot: fixture.root,
    plan: fixture.plan,
    runAlias: alias,
    resolveCredential: fixture.resolveCredential,
    nativeExecutor: fixture.executor,
  })
  if (
    result.cycle.stage_artifacts.length !== 3 ||
    result.cycle.stage_artifacts.some((stage) => stage.status !== "evaluated")
  )
    throw new Error("trajectory fixture did not reach expected evaluated terminal prefix")
  return {
    projectRoot: fixture.root,
    alias,
    expectedCounts: { units: 12, rows: 144, stages: 3, repeats: 2 },
    executorCalls: fixture.calls(),
  }
}

/**
 * Test-only stopped source with 12 explore and 5 confirm cases: same_batch is screened, then the
 * candidate regresses, so held_in is evaluated as rejected and held_out is never run.
 */
export async function createHeldInRejectedPairedTrajectoryFixture(
  input: Readonly<{ projectRoot: string; alias?: string }>,
) {
  const fixture = await preparePairedTrajectoryCycleFixture(input.projectRoot, {
    candidateRegresses: true,
    confirmCases: 5,
  })
  const alias = input.alias ?? "trajectory-held-in-rejected"
  const result = await runLocalNativeCycle({
    forSelfImprovementGate: true,
    projectRoot: fixture.root,
    plan: fixture.plan,
    runAlias: alias,
    resolveCredential: fixture.resolveCredential,
    nativeExecutor: fixture.executor,
  })
  const [sameBatch, heldIn, ...rest] = result.cycle.stage_artifacts
  if (
    sameBatch?.status !== "evaluated" ||
    sameBatch.decision.classification !== "screened" ||
    heldIn?.status !== "evaluated" ||
    heldIn.decision.classification !== "rejected" ||
    rest.length !== 0
  )
    throw new Error("trajectory fixture did not stop with a rejected held_in stage")
  return { projectRoot: fixture.root, alias, expectedCounts: { explore: 12, confirm: 5 } }
}

/**
 * Test-only stopped source: same_batch is evaluated, then the runner becomes unavailable, so
 * held_in closes as a partial stop and held_out is never run.
 */
export async function createHeldInClosedPairedTrajectoryFixture(
  input: Readonly<{
    projectRoot: string
    alias?: string
    generatedSplitSalt?: boolean
    packageMeasurement?: PackageMeasurement
    analysisPlan?: unknown
    armSchedule?: boolean
    thinkingLevel?: PiThinkingLevel
    /**
     * Runs one case per split, twice in each arm: the smallest source with the same stages. The
     * second repeat keeps the row values that only a repeated run has.
     */
    smallest?: boolean
    /** Runs this many explore cases, once in each arm, so that each pair is another case. */
    exploreCasesOnce?: number
    runner?: Readonly<Record<string, unknown>>
    answeredBy?: AnsweredBy
  }>,
) {
  const size =
    input.exploreCasesOnce !== undefined
      ? { exploreCases: input.exploreCasesOnce, confirmCases: 1, repeats: 1 }
      : input.smallest
        ? { exploreCases: 1, confirmCases: 1, repeats: 2 }
        : { exploreCases: EXAMPLE_CASES_PER_SPLIT, repeats: DEFAULT_REPEATS }
  const sameBatchRunnerCalls = size.exploreCases * 2 * size.repeats
  const fixture = await preparePairedTrajectoryCycleFixture(input.projectRoot, {
    ...size,
    runnerUnavailableAfter: sameBatchRunnerCalls,
    ...(input.armSchedule ? { armSchedule: true } : {}),
    ...(input.generatedSplitSalt ? { generatedSplitSalt: true } : {}),
    ...(input.analysisPlan === undefined ? {} : { analysisPlan: input.analysisPlan }),
    ...(input.thinkingLevel === undefined ? {} : { thinkingLevel: input.thinkingLevel }),
    ...(input.runner === undefined ? {} : { runner: input.runner }),
    ...(input.answeredBy === undefined ? {} : { answeredBy: input.answeredBy }),
  })
  const alias = input.alias ?? "trajectory-held-in-closed"
  const result = await runLocalNativeCycle({
    forSelfImprovementGate: true,
    projectRoot: fixture.root,
    plan: fixture.plan,
    runAlias: alias,
    resolveCredential: fixture.resolveCredential,
    nativeExecutor: fixture.executor,
    ...(input.packageMeasurement === undefined
      ? {}
      : { packageMeasurement: input.packageMeasurement }),
  })
  const [sameBatch, heldIn, ...rest] = result.cycle.stage_artifacts
  if (
    sameBatch?.status !== "evaluated" ||
    heldIn?.status !== "closed" ||
    heldIn.stop_receipt.reason !== "partial" ||
    rest.length !== 0
  )
    throw new Error("trajectory fixture did not stop with a closed held_in stage")
  return {
    projectRoot: fixture.root,
    alias,
    expectedCounts: {
      units: 2 * size.repeats,
      rows: sameBatchRunnerCalls,
      stages: 2,
      repeats: size.repeats,
    },
    executorCalls: fixture.calls(),
  }
}
