import type { ExternalVerifierOutcome, VerifierEvidenceBundle } from "../../binding/types.js"
import type { HarnessManifest } from "../../contracts/common.js"
import type { LocalPrivateCase } from "../../evalset/local-authoring.js"
import type { ApprovedEvalsetBundle } from "../../evalset/storage.js"
import type {
  DockerProcessReceipt,
  DockerProcessRequest,
  LocalDockerExecutor,
} from "../../runtime/docker-contracts.js"
import type {
  AnyLocalNativeExecutor,
  AnyNativeHarnessSnapshotBind,
  AnyNativeProcessRequest,
  NativeProcessReceipt,
} from "../../runtime/native-contracts.js"
import {
  type ArmCapture,
  type ArmExpectedPublicIdentity,
  type ArmParsedOutcomeFact,
  type ArmProcessFact,
  type ArmSettledAnswerFact,
  type ArmStepPause,
  type ArmSteps,
  type FinishedSessionGrades,
  type IsolatedJsonRunnerEvidence,
  type LocalRolloutBudgetLedger,
  openLocalArmSteps,
  type RunnerBudget,
} from "./arm-execution.js"
import type { ArmExecutionInput, ArmExecutionResult } from "./arm-execution-contracts.js"
import type { LocalExecutionProgressEvent } from "./cancellation.js"
import { throwIfLocalExecutionCancelled } from "./cancellation.js"
import type { LocalDockerCycleCaseImage } from "./case-images.js"
import type { EarlyStopCause } from "./early-stop.js"
import { EvaluationAttemptIdSchema } from "./evaluation-checkpoint-contracts.js"
import type { HarnessSnapshot } from "./harness-snapshot.js"
import type { ClaudePreviewProfileMaterial, ClaudePreviewRunner } from "./native-claude-preview.js"
import type { AnyNativePiProfileMaterialization } from "./native-pi-profile.js"
import type { LocalNativeCyclePlan } from "./native-plan.js"
import type { NativeHarnessSnapshot } from "./native-snapshot.js"
import { LocalDockerStageError } from "./paired-errors.js"
import type { AnyPiProfileMaterialization } from "./pi-profile.js"
import type { LocalDockerCyclePlan } from "./plan.js"
import type { TransportWaitPorts, TransportWaitRecord } from "./transport-wait.js"

export type {
  IsolatedJsonRunnerEvidence,
  LocalRolloutBudgetLedger,
  RecordedRunnerAttempt,
  RunnerReportedUsage,
  RunnerUnknownAttemptCost,
  UnknownAttemptCost,
} from "./arm-execution.js"
export { LocalDockerStageError } from "./paired-errors.js"

export type PairedArm = "baseline" | "candidate"
type PairedIsolatedJsonEvidence = Omit<IsolatedJsonRunnerEvidence, "candidateOutputAttemptId"> &
  Readonly<{ candidateOutputAttemptId: (arm: PairedArm, caseId: string) => string }>
export type PairedArmOrder = readonly [PairedArm, PairedArm]
export type PairedHarnesses = Readonly<Record<PairedArm, HarnessSnapshot>>
export type PairedExecutionIdentity = Readonly<{
  runId: string
  logicalStage: "same_batch" | "held_in" | "held_out"
  stageInputDigest: string
  /** Trusted stage plan count; required when the isolated method is admitted. */
  repeatCount?: number
  projectConfigDigest: string
  armOrder: PairedArmOrder
  /**
   * The sealed first arm of each case, in the order of the private cases. The two runner sessions
   * of a case run one after the other, this arm first; the verifiers still run after the sessions,
   * arm by arm in `armOrder`.
   */
  firstArms: readonly PairedArm[]
  harnessIdentities: Readonly<
    Record<PairedArm, Readonly<{ harnessVersion: string; manifest: HarnessManifest }>>
  >
  repeat?: Readonly<{ index: number; runId: string }>
  attemptId: (
    arm: PairedArm,
    armPosition: 0 | 1,
    caseId: string,
    operation: "runner" | "verifier",
  ) => string
}>
export type PairedExpectedPublicIdentity = ArmExpectedPublicIdentity<PairedArm, 0 | 1>
export type PairedProcessFact<
  Request = DockerProcessRequest,
  Receipt = DockerProcessReceipt,
> = ArmProcessFact<PairedArm, 0 | 1, Request, Receipt>
export type PairedParsedOutcomeFact = ArmParsedOutcomeFact<PairedArm, 0 | 1>
export type PairedSettledAnswerFact = ArmSettledAnswerFact<PairedArm, 0 | 1>
export type PairedTrajectoryCaptureFact = ArmCapture<PairedArm, 0 | 1> &
  Readonly<{ identity: PairedExecutionIdentity }>
export type UnfinishedArm = Readonly<{
  arm: PairedArm
  partialOutcomes: readonly ExternalVerifierOutcome[]
  gradeFinished?: () => Promise<FinishedSessionGrades>
}>
export type PairedExecutionResult =
  | Readonly<{ kind: "completed"; arms: Readonly<Record<PairedArm, VerifierEvidenceBundle>> }>
  | Readonly<{
      kind: "stopped"
      reason: "budget" | "partial"
      cause: EarlyStopCause
      limitation: string
      completedArms: Partial<Readonly<Record<PairedArm, VerifierEvidenceBundle>>>
      /**
       * The arm that stopped, the outcomes it has, and the grading of its finished sessions, which
       * starts no session. Not a completed arm: the stage still closes and nothing is compared.
       */
      stoppedArm: UnfinishedArm
      /**
       * The other arm when it was also unfinished at the stop, with the same two parts as
       * `stoppedArm`. The list is empty when it had run no session. Absent when the other arm had
       * already completed grading (`completedArms`).
       */
      interruptedArm?: UnfinishedArm
    }>

type PairedExecutionCommon = Readonly<{
  projectRoot: string
  approved: ApprovedEvalsetBundle
  privateCases: readonly LocalPrivateCase[]
  identity: PairedExecutionIdentity
  budget: RunnerBudget
  budgetLedger: LocalRolloutBudgetLedger
  recordSettledAnswer?: (fact: PairedSettledAnswerFact) => Promise<void> | void
  recordParsedOutcome?: (fact: PairedParsedOutcomeFact) => Promise<void> | void
  recordPairedTrajectory?: (fact: PairedTrajectoryCaptureFact) => Promise<void> | void
  recordTransportWait?: (wait: TransportWaitRecord) => Promise<void> | void
  transportWait?: TransportWaitPorts
  recordResumeReplay?: (attemptId: string) => Promise<void> | void
  onProgress?: (event: LocalExecutionProgressEvent) => void
  privateEnvironment?: () =>
    | Readonly<Record<string, string>>
    | Promise<Readonly<Record<string, string>>>
  signal?: AbortSignal
}>

type AnyNativeHarnessSnapshot = Omit<NativeHarnessSnapshot, "reference"> &
  Readonly<{ reference: AnyNativeHarnessSnapshotBind }>

export type PairedExecutionInput = PairedExecutionCommon &
  (
    | Readonly<{
        backend?: "docker"
        runner: LocalDockerCyclePlan["runner"]
        verifier: LocalDockerCyclePlan["verifier"]
        caseImages?: readonly LocalDockerCycleCaseImage[]
        resources: LocalDockerCyclePlan["resources"]
        harnesses: PairedHarnesses
        execute: LocalDockerExecutor
        recordObservation?: (fact: PairedProcessFact) => Promise<void> | void
        piProfilesByCaseId?: ReadonlyMap<string, AnyPiProfileMaterialization>
        isolatedJson?: PairedIsolatedJsonEvidence
      }>
    | Readonly<{
        backend: "native"
        runner: LocalNativeCyclePlan["runner"] | ClaudePreviewRunner
        verifier: LocalNativeCyclePlan["verifier"]
        resources: LocalNativeCyclePlan["resources"]
        harnesses: Readonly<Record<PairedArm, AnyNativeHarnessSnapshot>>
        execute: AnyLocalNativeExecutor
        recordObservation?: (
          fact: PairedProcessFact<AnyNativeProcessRequest, NativeProcessReceipt>,
        ) => Promise<void> | void
        piProfilesByArm?: Readonly<
          Record<PairedArm, ReadonlyMap<string, AnyNativePiProfileMaterialization>>
        >
        claudeProfile?: ClaudePreviewProfileMaterial
        claudePromptByArm?: Readonly<
          Record<PairedArm, Readonly<{ path: string; digest: string; bytes: number }>>
        >
      }>
  )

export async function executeLocalPairedEvaluation(
  input: PairedExecutionInput,
): Promise<PairedExecutionResult> {
  if (
    input.backend !== "native" &&
    input.isolatedJson !== undefined &&
    (input.identity.repeatCount !== input.isolatedJson.repeatCount ||
      (input.identity.repeat?.index ?? 0) !== input.isolatedJson.repeatIndex)
  ) {
    throw new LocalDockerStageError("EXECUTION_CONFLICT")
  }
  if (input.backend !== "native" && input.isolatedJson !== undefined) {
    const attemptIds = new Set<string>()
    for (const [position, arm] of input.identity.armOrder.entries()) {
      for (const privateCase of input.privateCases) {
        const ids = [
          input.identity.attemptId(arm, position === 0 ? 0 : 1, privateCase.case_id, "runner"),
          input.isolatedJson.candidateOutputAttemptId(arm, privateCase.case_id),
          input.identity.attemptId(arm, position === 0 ? 0 : 1, privateCase.case_id, "verifier"),
        ]
        for (const id of ids) {
          if (!EvaluationAttemptIdSchema.safeParse(id).success || attemptIds.has(id))
            throw new LocalDockerStageError("EXECUTION_CONFLICT")
          attemptIds.add(id)
        }
      }
    }
  }
  return executeScheduledArms(input, input.identity.firstArms)
}

function unfinishedArm(
  stopped: Extract<ArmExecutionResult<PairedArm>, { kind: "stopped" }>,
): UnfinishedArm {
  return {
    arm: stopped.arm,
    partialOutcomes: stopped.partialOutcomes,
    ...(stopped.gradeFinished === undefined ? {} : { gradeFinished: stopped.gradeFinished }),
  }
}

function completedArms(
  arms: Partial<Record<PairedArm, VerifierEvidenceBundle>>,
): Extract<PairedExecutionResult, { kind: "completed" }> {
  const baseline = arms.baseline
  const candidate = arms.candidate
  if (baseline === undefined || candidate === undefined)
    throw new LocalDockerStageError("RUN_RESULT_MISSING")
  return { kind: "completed", arms: { baseline, candidate } }
}

/**
 * The sealed per-case order. Both arms first check their input, so no session starts unless
 * both are admissible. Then, case by case, the sealed first arm runs its runner session and the
 * other arm runs its own. After the last session each arm is graded whole, in `armOrder`, as it
 * is without a schedule. When one arm stops, the other ends at its pause for the same reason:
 * the stage closes and no further session starts. Each of the two unfinished arms can still grade
 * the sessions it had finished, after the caller has stored the stop; grading starts no session.
 */
async function executeScheduledArms(
  input: PairedExecutionInput,
  firstArms: readonly PairedArm[],
): Promise<PairedExecutionResult> {
  const cases = input.privateCases.length
  if (firstArms.length !== cases) throw new LocalDockerStageError("EXECUTION_CONFLICT")
  const steps = {
    baseline: openLocalArmSteps(
      armExecutionInput(input, "baseline", armPosition(input, "baseline")),
    ),
    candidate: openLocalArmSteps(
      armExecutionInput(input, "candidate", armPosition(input, "candidate")),
    ),
  } as const satisfies Readonly<Record<PairedArm, ArmSteps<PairedArm>>>
  const arms: Partial<Record<PairedArm, VerifierEvidenceBundle>> = {}
  /** The arms that have reached a pause, where a stop of the other arm can end them. */
  const paused = new Set<PairedArm>()
  const stopStage = async (
    stopped: Extract<ArmExecutionResult<PairedArm>, { kind: "stopped" }>,
  ): Promise<PairedExecutionResult> => {
    const other = otherArm(stopped.arm)
    const stoppedStage = {
      kind: "stopped",
      reason: stopped.reason,
      cause: stopped.cause,
      limitation: stopped.limitation,
      completedArms: arms,
      stoppedArm: unfinishedArm(stopped),
    } as const
    if (arms[other] !== undefined) return stoppedStage
    // An arm that never reached a pause has checked nothing and run nothing: it is not started
    // for the stop, and it has no session to grade.
    if (!paused.has(other))
      return { ...stoppedStage, interruptedArm: { arm: other, partialOutcomes: [] } }
    const ended = await steps[other].next({
      reason: stopped.reason,
      cause: stopped.cause,
      limitation: stopped.limitation,
    })
    if (!ended.done || ended.value.kind !== "stopped")
      throw new LocalDockerStageError("EXECUTION_CONFLICT")
    return { ...stoppedStage, interruptedArm: unfinishedArm(ended.value) }
  }
  /** Runs one arm to its next pause, or returns the stop that ended it. */
  const advance = async (arm: PairedArm, expected: ArmStepPause) => {
    throwIfLocalExecutionCancelled(input.signal)
    const step = await steps[arm].next()
    if (!step.done) {
      if (step.value !== expected) throw new LocalDockerStageError("EXECUTION_CONFLICT")
      paused.add(arm)
      return undefined
    }
    if (step.value.kind !== "stopped") throw new LocalDockerStageError("EXECUTION_CONFLICT")
    return step.value
  }
  try {
    for (const arm of input.identity.armOrder) {
      const stopped = await advance(arm, cases === 0 ? "before_grading" : "before_session")
      if (stopped !== undefined) return await stopStage(stopped)
    }
    for (const [index, first] of firstArms.entries()) {
      const afterSession = index === cases - 1 ? "before_grading" : "before_session"
      for (const arm of [first, otherArm(first)]) {
        const stopped = await advance(arm, afterSession)
        if (stopped !== undefined) return await stopStage(stopped)
      }
    }
    for (const arm of input.identity.armOrder) {
      throwIfLocalExecutionCancelled(input.signal)
      const graded = await steps[arm].next()
      if (!graded.done) throw new LocalDockerStageError("EXECUTION_CONFLICT")
      if (graded.value.kind === "stopped") return await stopStage(graded.value)
      arms[arm] = graded.value.bundle
    }
    return completedArms(arms)
  } finally {
    // An arm left at a pause by a thrown error or a cancel is released without running further.
    await Promise.allSettled([
      steps.baseline.return(undefined as never),
      steps.candidate.return(undefined as never),
    ])
  }
}

function otherArm(arm: PairedArm): PairedArm {
  return arm === "baseline" ? "candidate" : "baseline"
}

function armPosition(input: PairedExecutionInput, arm: PairedArm): 0 | 1 {
  return input.identity.armOrder[0] === arm ? 0 : 1
}

function armExecutionInput(
  input: PairedExecutionInput,
  arm: PairedArm,
  position: 0 | 1,
): ArmExecutionInput<PairedArm, 0 | 1> {
  const isolatedJson = input.backend === "native" ? undefined : input.isolatedJson
  const recordArmCapture = (capture: ArmCapture<PairedArm, 0 | 1>) =>
    input.recordPairedTrajectory?.({ identity: input.identity, ...capture })
  const identity = {
    evidenceRunId: input.identity.repeat?.runId ?? input.identity.runId,
    progressRunId: input.identity.runId,
    logicalStage: input.identity.logicalStage,
    stageInputDigest: input.identity.stageInputDigest,
    ...(input.identity.repeatCount === undefined
      ? {}
      : {
          repeat: {
            count: input.identity.repeatCount,
            index: input.identity.repeat?.index ?? 0,
          },
        }),
    projectConfigDigest: input.identity.projectConfigDigest,
    harness: input.identity.harnessIdentities[arm],
    attemptId: (caseId: string, operation: "runner" | "verifier") =>
      input.identity.attemptId(arm, position, caseId, operation),
  }
  const neutralCommon = {
    projectRoot: input.projectRoot,
    approved: input.approved,
    privateCases: input.privateCases,
    arm,
    armPosition: position,
    identity,
    verifierVariantIds: ["baseline", "candidate"] as const,
    budget: input.budget,
    budgetLedger: input.budgetLedger,
    // A stage that stops early can still grade its finished sessions. No session starts for it.
    gradeFinishedOnStop: true as const,
    ...(input.recordSettledAnswer === undefined
      ? {}
      : { recordSettledAnswer: input.recordSettledAnswer }),
    ...(input.recordParsedOutcome === undefined
      ? {}
      : { recordParsedOutcome: input.recordParsedOutcome }),
    recordArmCapture,
    ...(input.recordTransportWait === undefined
      ? {}
      : { recordTransportWait: input.recordTransportWait }),
    ...(input.transportWait === undefined ? {} : { transportWait: input.transportWait }),
    ...(input.recordResumeReplay === undefined
      ? {}
      : { recordResumeReplay: input.recordResumeReplay }),
    ...(input.onProgress === undefined ? {} : { onProgress: input.onProgress }),
    ...(input.privateEnvironment === undefined
      ? {}
      : { privateEnvironment: input.privateEnvironment }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  }
  return input.backend === "native"
    ? {
        ...neutralCommon,
        backend: "native",
        runner: input.runner,
        verifier: input.verifier,
        resources: input.resources,
        harness: input.harnesses[arm],
        execute: input.execute,
        ...(input.recordObservation === undefined
          ? {}
          : { recordObservation: input.recordObservation }),
        ...(input.piProfilesByArm?.[arm] === undefined
          ? {}
          : { piProfilesByCaseId: input.piProfilesByArm[arm] }),
        ...(input.claudeProfile === undefined ? {} : { claudeProfile: input.claudeProfile }),
        ...(input.claudePromptByArm === undefined
          ? {}
          : { claudePromptControl: input.claudePromptByArm[arm] }),
      }
    : {
        ...neutralCommon,
        ...(input.backend === undefined ? {} : { backend: input.backend }),
        runner: input.runner,
        verifier: input.verifier,
        resources: input.resources,
        harness: input.harnesses[arm],
        execute: input.execute,
        ...(input.caseImages === undefined ? {} : { caseImages: input.caseImages }),
        ...(input.recordObservation === undefined
          ? {}
          : { recordObservation: input.recordObservation }),
        ...(input.piProfilesByCaseId === undefined
          ? {}
          : { piProfilesByCaseId: input.piProfilesByCaseId }),
        ...(isolatedJson === undefined
          ? {}
          : {
              isolatedJson: {
                ...isolatedJson,
                candidateOutputAttemptId: (caseId: string) =>
                  isolatedJson.candidateOutputAttemptId(arm, caseId),
              },
            }),
      }
}
