import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { CANDIDATE_JSON_SCORER_ID } from "../../evalset/candidate-call-contracts.js"
import { type LocalPrivateCase, loadLocalPrivateCases } from "../../evalset/local-authoring.js"
import {
  developmentStageCaseIds,
  orderedDevelopmentStageCaseIds,
  partitionForDevelopmentStage,
} from "../../evalset/stage-partition.js"
import { sealStageStopReceipt } from "../../measurement/receipts.js"
import { calculateRepeatRunId } from "../../measurement/repeat-evidence.js"
import type { LocalDockerExecutor } from "../../runtime/docker-contracts.js"
import type { LocalNativeExecutor } from "../../runtime/native-contracts.js"
import type { StageExecutionResult } from "../cycle/contracts.js"
import type { StageExecutionRequest } from "../cycle/service.js"
import type { FinishedSessionGrades } from "./arm-execution-contracts.js"
import { assertArmScheduleCases, sealedFirstArms } from "./arm-schedule.js"
import { recordedProviderOutage } from "./attempt-accounting-contracts.js"
import { calculateLocalAttemptId } from "./attempt-identity.js"
import type { LocalExecutionProgressEvent } from "./cancellation.js"
import { throwIfLocalExecutionCancelled } from "./cancellation.js"
import { assertCaseImageCoverage } from "./case-images.js"
import { type GradingEnd, ROLLOUT_BUDGET_LIMITATION } from "./early-stop.js"
import type { HarnessSnapshot } from "./harness-snapshot.js"
import { HoldoutExposureError } from "./holdout-exposure.js"
import type { IsolatedEvidencePort } from "./isolated-evidence-port.js"
import { createIsolatedScorerProgram } from "./isolated-scorer-program.js"
import { localPlanArmSchedule, localPlanRequiresHoldoutReceipt } from "./local-plan.js"
import type { AnyNativePiProfileMaterialization } from "./native-pi-profile.js"
import type { LocalNativeCyclePlan } from "./native-plan.js"
import type { NativeHarnessSnapshot } from "./native-snapshot.js"
import {
  executeLocalPairedEvaluation,
  LocalDockerStageError,
  type LocalRolloutBudgetLedger,
  type PairedExecutionInput,
  type PairedProcessFact,
  type PairedSettledAnswerFact,
  type PairedTrajectoryCaptureFact,
  type UnfinishedArm,
} from "./paired-execution.js"
import type { AnyPiProfileMaterialization } from "./pi-profile.js"
import type { LocalDockerCyclePlan } from "./plan.js"
import { checkExecutionPolicy } from "./plan-policy.js"
import type { LocalReceiptObservation } from "./run-store.js"
import {
  projectStoppedStageGradeRows,
  type StoppedStageGradeRow,
  type StoppedStageGrades,
  stoppedStageGrades,
} from "./stopped-stage-grades.js"
import type { TransportWaitPorts, TransportWaitRecord } from "./transport-wait.js"

export type { LocalRolloutBudgetLedger }
export { LocalDockerStageError }

/**
 * The arms by position: baseline is position 0 and candidate position 1 in every attempt and
 * verifier identity. Under a plan without an arm schedule this is also the run order of the
 * arms; under a sealed schedule the sessions run per case, the sealed first arm first.
 */
export const LOCAL_PAIRED_ARM_ORDER = ["baseline", "candidate"] as const

export type GradeStoppedStage = () => Promise<StoppedStageGrades | undefined>

export type LocalSettledAnswer = PairedSettledAnswerFact &
  Readonly<{
    run_id: string
    stage: StageExecutionRequest["stage"]
    repeat_index: number
  }>

type LocalStageCommon = Readonly<{
  readonly forSelfImprovementGate?: boolean
  readonly projectRoot: string
  readonly privateEnvironment?: () =>
    | Readonly<Record<string, string>>
    | Promise<Readonly<Record<string, string>>>
  readonly budgetLedger: LocalRolloutBudgetLedger
  readonly maxRunnerAttempts?: number
  readonly recordSettledAnswer?: (fact: LocalSettledAnswer) => Promise<void> | void
  readonly recordObservation?: (record: LocalReceiptObservation) => Promise<void> | void
  readonly recordTransportWait?: (wait: TransportWaitRecord) => Promise<void> | void
  /** Injected in tests so a connectivity wait neither sleeps nor touches the network. */
  readonly transportWait?: TransportWaitPorts
  readonly onProgress?: (event: LocalExecutionProgressEvent) => void
  readonly recordResumeReplay?: (attemptId: string) => Promise<void> | void
  readonly recordPairedTrajectory?: (fact: PairedTrajectoryCaptureFact) => Promise<void> | void
  /**
   * Called when this stage stopped early, before any finished session of it is graded. `grade`
   * runs that grading; the caller stores the stop first and calls it once. Its result is nothing
   * when no session has a grade and none was cut off. The stage result, its stop receipt and its
   * artifact do not change.
   */
  readonly onStageStopped?: (grade: GradeStoppedStage) => void
  /** Durable exposure record awaited before plan-v4 held-out cases are released. */
  readonly admitHeldOutRelease?: (cases: readonly LocalPrivateCase[]) => Promise<void>
  readonly repeat?: Readonly<{ index: number; runId: string }>
  readonly signal?: AbortSignal
}>

export type LocalDockerStageContext = LocalStageCommon &
  Readonly<{
    backend?: "docker"
    plan: LocalDockerCyclePlan
    snapshots: Readonly<{ baseline: HarnessSnapshot; candidate: HarnessSnapshot }>
    execute: LocalDockerExecutor
    /** Cycle-owned authenticated evidence capability, freshly scoped for each repeat. */
    isolatedEvidencePort?: () => IsolatedEvidencePort
    piProfilesByCaseId?: ReadonlyMap<string, AnyPiProfileMaterialization>
  }>
export type LocalNativeStageContext = LocalStageCommon &
  Readonly<{
    backend: "native"
    plan: LocalNativeCyclePlan
    snapshots: Readonly<{ baseline: NativeHarnessSnapshot; candidate: NativeHarnessSnapshot }>
    execute: LocalNativeExecutor
    piProfilesByArm?: Readonly<
      Record<"baseline" | "candidate", ReadonlyMap<string, AnyNativePiProfileMaterialization>>
    >
    claudePromptByArm?: Readonly<
      Record<"baseline" | "candidate", Readonly<{ path: string; digest: string; bytes: number }>>
    >
  }>
export type LocalStageContext = LocalDockerStageContext | LocalNativeStageContext
export function executeLocalDockerStage(
  request: StageExecutionRequest,
  context: LocalDockerStageContext,
): Promise<StageExecutionResult> {
  return executeLocalStage(request, context)
}
export function executeLocalNativeStage(
  request: StageExecutionRequest,
  context: LocalNativeStageContext,
): Promise<StageExecutionResult> {
  return executeLocalStage(request, context)
}
export async function executeLocalStage(
  request: StageExecutionRequest,
  context: LocalStageContext,
): Promise<StageExecutionResult> {
  throwIfLocalExecutionCancelled(context.signal)
  await checkExecutionPolicy(context.projectRoot, context.plan, context, "start")
  if (context.plan.measurement_policy.schema === "goppi.measurement_policy.v3")
    assertArmScheduleCases(
      context.plan.arm_schedule,
      developmentStageCaseIds(request.approved.partition),
    )
  const isolatedDeclared = request.approved.evalset.cases.some(
    (item) => item.candidate_call_digest !== undefined,
  )
  if (isolatedDeclared && context.backend === "native")
    throw new LocalDockerStageError("ISOLATED_JSON_METHOD_INVALID")
  if (
    isolatedDeclared &&
    context.backend !== "native" &&
    context.isolatedEvidencePort === undefined
  )
    throw new LocalDockerStageError("ISOLATED_JSON_EXECUTION_NOT_READY")
  if (
    !isolatedDeclared &&
    context.backend !== "native" &&
    context.isolatedEvidencePort !== undefined
  )
    throw new LocalDockerStageError("EXECUTION_CONFLICT")
  const expectedCaseIds = orderedDevelopmentStageCaseIds(request.approved.partition, request.stage)
  if (isolatedDeclared && expectedCaseIds.length > 200)
    throw new LocalDockerStageError("ISOLATED_JSON_METHOD_INVALID")
  if (context.backend !== "native")
    assertCaseImageCoverage(
      context.plan.case_images,
      request.approved.evalset.cases.map((item) => item.case_id),
    )
  const beforeRelease = heldOutReleaseAdmission(request, context)
  const privateCases = await loadLocalPrivateCases(
    context.projectRoot,
    request.approved,
    request.stage,
    beforeRelease === undefined
      ? {}
      : {
          beforeRelease: async (cases) => {
            if (isolatedDeclared) assertIsolatedJsonStageAdmission(request, context, cases)
            await beforeRelease(cases)
          },
        },
  )
  if (
    privateCases.length !== expectedCaseIds.length ||
    privateCases.some((evalCase, index) => evalCase.case_id !== expectedCaseIds[index])
  ) {
    throw new LocalDockerStageError("PRIVATE_CASE_IDENTITY_MISMATCH")
  }
  assertIsolatedJsonStageAdmission(request, context, privateCases)
  if (context.plan.repeats > 1) {
    const repeats = []
    for (let index = 0; index < context.plan.repeats; index += 1) {
      throwIfLocalExecutionCancelled(context.signal)
      const runId = calculateRepeatRunId({
        runId: request.run_id,
        stage: request.stage,
        stageInputDigest: request.stage_input_digest,
        repeatIndex: index,
      })
      const result = await executeRepeat(
        request,
        { ...context, repeat: { index, runId } },
        privateCases,
      )
      if (result.kind === "stopped") {
        return closeStoppedStage(
          request,
          context,
          result,
          repeats.flatMap((repeat) =>
            (["baseline", "candidate"] as const).flatMap((arm) =>
              projectStoppedStageGradeRows(
                { repeatIndex: repeat.repeat_index, arm },
                repeat[arm].outcomes,
              ),
            ),
          ),
        )
      }
      repeats.push({
        repeat_index: index,
        repeat_run_id: runId,
        baseline: result.baseline,
        candidate: result.candidate,
      })
    }
    return { kind: "completed_repeats", repeats }
  }
  const result = await executeRepeat(request, context, privateCases)
  return result.kind === "stopped" ? closeStoppedStage(request, context, result, []) : result
}

type StoppedRepeat = Readonly<{
  kind: "stopped"
  execution: Extract<StageExecutionResult, { kind: "stopped" }>
  /** Grades every session of this repeat that has an outcome: a finished arm and the stopped arm. */
  grade: () => Promise<Readonly<{ rows: readonly StoppedStageGradeRow[]; endedBy?: GradingEnd }>>
}>

/**
 * Hands the grading of a stopped stage to the caller and returns the stop unchanged. The stage
 * closes exactly as before: the grades travel beside the stop, never inside it.
 */
function closeStoppedStage(
  request: StageExecutionRequest,
  context: LocalStageContext,
  stopped: StoppedRepeat,
  finishedRepeats: readonly StoppedStageGradeRow[],
): StoppedRepeat["execution"] {
  context.onStageStopped?.(async () => {
    const { rows, endedBy } = await stopped.grade()
    return stoppedStageGrades(request.stage, [...finishedRepeats, ...rows], endedBy)
  })
  return stopped.execution
}

function assertIsolatedJsonStageAdmission(
  request: StageExecutionRequest,
  context: LocalStageContext,
  privateCases: readonly LocalPrivateCase[],
): boolean {
  const publicCases = request.approved.evalset.cases
  const declared = publicCases.filter((item) => item.candidate_call_digest !== undefined)
  if (declared.length === 0) return false
  if (
    declared.length !== publicCases.length ||
    context.backend === "native" ||
    privateCases.some((item) => item.candidate_call === undefined || item.case_id.length > 256)
  ) {
    throw new LocalDockerStageError("ISOLATED_JSON_METHOD_INVALID")
  }
  for (const privateCase of privateCases) {
    const publicCase = publicCases.find((item) => item.case_id === privateCase.case_id)
    if (
      publicCase === undefined ||
      publicCase.verifier.verifier_id !== CANDIDATE_JSON_SCORER_ID ||
      publicCase.verifier.outcome !== "binary" ||
      privateCase.outcome !== "binary" ||
      privateCase.verifier_digest !== publicCase.verifier.verifier_digest
    ) {
      throw new LocalDockerStageError("ISOLATED_JSON_METHOD_INVALID")
    }
    let program: ReturnType<typeof createIsolatedScorerProgram>
    try {
      program = createIsolatedScorerProgram(privateCase.verifier_body, context.plan.verifier)
    } catch (cause) {
      if (cause instanceof TypeError && cause.message === "ISOLATED_JSON_VERIFIER_PLAN_MISMATCH") {
        throw new LocalDockerStageError("ISOLATED_JSON_VERIFIER_PLAN_MISMATCH")
      }
      throw new LocalDockerStageError("ISOLATED_JSON_METHOD_INVALID")
    }
    if (
      program.executable !== context.plan.verifier.executable ||
      canonicalJson(program.argv) !== canonicalJson(context.plan.verifier.argv)
    ) {
      throw new LocalDockerStageError("ISOLATED_JSON_VERIFIER_PLAN_MISMATCH")
    }
  }
  return true
}

function heldOutReleaseAdmission(
  request: StageExecutionRequest,
  context: LocalStageContext,
): LocalDockerStageContext["admitHeldOutRelease"] {
  if (
    partitionForDevelopmentStage(request.stage) !== "confirm" ||
    !localPlanRequiresHoldoutReceipt(context.plan)
  )
    return undefined
  if (context.admitHeldOutRelease === undefined)
    throw new HoldoutExposureError("HOLDOUT_EXPOSURE_ADMISSION_REQUIRED")
  return context.admitHeldOutRelease
}

async function gradeUnfinishedArm(arm: UnfinishedArm): Promise<FinishedSessionGrades> {
  return (await arm.gradeFinished?.()) ?? { outcomes: arm.partialOutcomes }
}

async function executeRepeat(
  request: StageExecutionRequest,
  context: LocalStageContext,
  privateCases: readonly LocalPrivateCase[],
): Promise<Extract<StageExecutionResult, { kind: "completed" }> | StoppedRepeat> {
  const paired = await executeLocalPairedEvaluation(
    createPairedInput(request, context, privateCases),
  )
  if (paired.kind === "completed") {
    return {
      kind: "completed",
      baseline: paired.arms.baseline,
      candidate: paired.arms.candidate,
    }
  }
  const repeatIndex = context.repeat?.index ?? 0
  return {
    kind: "stopped",
    execution:
      paired.reason === "budget" ? budgetStop(request) : partialStop(request, paired.limitation),
    grade: async () => {
      const { stoppedArm, interruptedArm, completedArms } = paired
      const stopped = await gradeUnfinishedArm(stoppedArm)
      // With a sealed per-case arm order both arms can be unfinished at the stop. Once the grading
      // of one arm was cut off, no verifier starts for the other arm either.
      const interrupted =
        interruptedArm === undefined
          ? undefined
          : stopped.endedBy === undefined
            ? await gradeUnfinishedArm(interruptedArm)
            : { outcomes: interruptedArm.partialOutcomes }
      const endedBy = stopped.endedBy ?? interrupted?.endedBy
      return {
        rows: LOCAL_PAIRED_ARM_ORDER.flatMap((arm) =>
          projectStoppedStageGradeRows(
            { repeatIndex, arm },
            arm === stoppedArm.arm
              ? stopped.outcomes
              : (interrupted?.outcomes ?? completedArms[arm]?.outcomes ?? []),
          ),
        ),
        ...(endedBy === undefined ? {} : { endedBy }),
      }
    },
  }
}

function createPairedInput(
  request: StageExecutionRequest,
  context: LocalStageContext,
  privateCases: readonly LocalPrivateCase[],
): PairedExecutionInput {
  const firstArms = sealedFirstArms(
    localPlanArmSchedule(context.plan),
    request.stage,
    context.repeat?.index ?? 0,
    privateCases.map((privateCase) => privateCase.case_id),
  )
  const common = {
    projectRoot: context.projectRoot,
    approved: request.approved,
    privateCases,
    identity: {
      runId: request.run_id,
      logicalStage: request.stage,
      stageInputDigest: request.stage_input_digest,
      projectConfigDigest: request.project_config_digest,
      armOrder: LOCAL_PAIRED_ARM_ORDER,
      firstArms,
      harnessIdentities: {
        baseline: {
          harnessVersion: request.patch.parent.harness_version,
          manifest: request.patch.parent.manifest,
        },
        candidate: {
          harnessVersion: request.patch.candidate.harness_version,
          manifest: request.patch.candidate.manifest,
        },
      },
      ...(context.repeat === undefined ? {} : { repeat: context.repeat }),
      ...(context.backend === "native" || context.isolatedEvidencePort === undefined
        ? {}
        : { repeatCount: context.plan.repeats }),
      attemptId: (
        arm: "baseline" | "candidate",
        _position: 0 | 1,
        caseId: string,
        operation: "runner" | "verifier",
      ) => attemptIdFor(request, arm, caseId, operation, context.repeat, context.backend),
    },
    budget: {
      maxRunnerAttempts: Math.min(
        request.patch.constraints.rollout_budget.max_runs,
        context.maxRunnerAttempts ?? request.patch.constraints.rollout_budget.max_runs,
      ),
      maxCostUsd: request.patch.constraints.rollout_budget.max_cost_usd,
    },
    budgetLedger: context.budgetLedger,
    ...(context.recordTransportWait === undefined
      ? {}
      : { recordTransportWait: context.recordTransportWait }),
    ...(context.transportWait === undefined ? {} : { transportWait: context.transportWait }),
    ...(context.onProgress === undefined ? {} : { onProgress: context.onProgress }),
    ...(context.recordResumeReplay === undefined
      ? {}
      : { recordResumeReplay: context.recordResumeReplay }),
    ...(context.recordPairedTrajectory === undefined
      ? {}
      : { recordPairedTrajectory: context.recordPairedTrajectory }),
    ...(context.recordSettledAnswer === undefined
      ? {}
      : {
          recordSettledAnswer: (fact: PairedSettledAnswerFact) =>
            context.recordSettledAnswer?.({
              ...fact,
              run_id: request.run_id,
              stage: request.stage,
              repeat_index: context.repeat?.index ?? 0,
            }),
        }),
    ...(context.privateEnvironment === undefined
      ? {}
      : { privateEnvironment: context.privateEnvironment }),
    ...(context.signal === undefined ? {} : { signal: context.signal }),
    ...(context.recordObservation === undefined
      ? {}
      : {
          recordObservation: (
            fact: PairedProcessFact<
              import("./execution-port.js").AnyLocalProcessRequest,
              import("./execution-port.js").LocalProcessReceipt
            >,
          ) =>
            context.recordObservation?.({
              ...(context.repeat === undefined
                ? {}
                : {
                    schema: "goppi.local_process_observation.v2" as const,
                    repeat_index: context.repeat.index,
                    repeat_run_id: context.repeat.runId,
                  }),
              stage: request.stage,
              variant: fact.arm,
              case_id: fact.caseId,
              operation: fact.operation,
              receipt: fact.receipt,
              ...(fact.usage === undefined ? {} : { usage: fact.usage }),
              ...(fact.runnerUsage === undefined ? {} : { runner_usage: fact.runnerUsage }),
              ...(fact.unknownCost === undefined ? {} : { unknown_cost: fact.unknownCost }),
              ...(fact.runnerUnknownCost === undefined
                ? {}
                : { runner_unknown_cost: fact.runnerUnknownCost }),
              ...(fact.providerOutage === undefined
                ? {}
                : { provider_outage: recordedProviderOutage(fact.providerOutage) }),
              ...(fact.answerStop === undefined ? {} : { answer_stop: fact.answerStop }),
              ...(fact.imageDelivery === undefined ? {} : { image_delivery: fact.imageDelivery }),
              ...(fact.runnerReport === undefined ? {} : { runner_report: fact.runnerReport }),
              ...(fact.responseModel === undefined ? {} : { response_model: fact.responseModel }),
              ...(fact.selectedModel === undefined ? {} : { selected_model: fact.selectedModel }),
            }),
        }),
  }
  return context.backend === "native"
    ? {
        ...common,
        backend: "native",
        runner: context.plan.runner,
        verifier: context.plan.verifier,
        resources: context.plan.resources,
        harnesses: context.snapshots,
        execute: context.execute,
        ...(context.piProfilesByArm === undefined
          ? {}
          : { piProfilesByArm: context.piProfilesByArm }),
        ...(context.claudePromptByArm === undefined
          ? {}
          : { claudePromptByArm: context.claudePromptByArm }),
      }
    : {
        ...common,
        runner: context.plan.runner,
        verifier: context.plan.verifier,
        resources: context.plan.resources,
        harnesses: context.snapshots,
        execute: context.execute,
        ...(context.isolatedEvidencePort === undefined
          ? {}
          : {
              isolatedJson: {
                port: context.isolatedEvidencePort(),
                stageInputDigest: request.stage_input_digest,
                repeatCount: context.plan.repeats,
                repeatIndex: context.repeat?.index ?? 0,
                candidateOutputAttemptId: (arm: "baseline" | "candidate", caseId: string) =>
                  attemptIdFor(request, arm, caseId, "candidate_output", context.repeat, "docker"),
              },
            }),
        ...(context.plan.case_images === undefined ? {} : { caseImages: context.plan.case_images }),
        ...(context.piProfilesByCaseId === undefined
          ? {}
          : { piProfilesByCaseId: context.piProfilesByCaseId }),
      }
}

export function attemptIdFor(
  request: Pick<StageExecutionRequest, "run_id" | "stage">,
  variant: "baseline" | "candidate",
  caseId: string,
  operation: "runner" | "candidate_output" | "verifier",
  repeat?: LocalDockerStageContext["repeat"],
  backend?: "native" | "docker",
): string {
  if (backend === "native" && operation === "candidate_output")
    throw new LocalDockerStageError("EXECUTION_CONFLICT")
  return calculateLocalAttemptId(request, variant, caseId, operation, repeat, backend)
}

function budgetStop(request: StageExecutionRequest) {
  return {
    kind: "stopped" as const,
    receipt: sealStageStopReceipt({
      schema: "goppi.stage_stop_receipt.v1",
      run_id: request.run_id,
      stage: request.stage,
      stage_input_digest: request.stage_input_digest,
      reason: "budget",
      hard_failures: ["budget_exceeded"],
      limitations: [ROLLOUT_BUDGET_LIMITATION],
    }),
  }
}

function partialStop(request: StageExecutionRequest, limitation: string) {
  return {
    kind: "stopped" as const,
    receipt: sealStageStopReceipt({
      schema: "goppi.stage_stop_receipt.v1",
      run_id: request.run_id,
      stage: request.stage,
      stage_input_digest: request.stage_input_digest,
      reason: "partial",
      hard_failures: [],
      limitations: [limitation],
    }),
  }
}
