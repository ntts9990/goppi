import type { VerifierEvidenceBundle } from "../../binding/types.js"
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
  executeLocalArm,
  type IsolatedJsonRunnerEvidence,
  type LocalRolloutBudgetLedger,
  type RunnerBudget,
} from "./arm-execution.js"
import type { LocalExecutionProgressEvent } from "./cancellation.js"
import { throwIfLocalExecutionCancelled } from "./cancellation.js"
import type { LocalDockerCycleCaseImage } from "./case-images.js"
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
export type PairedExecutionResult =
  | Readonly<{ kind: "completed"; arms: Readonly<Record<PairedArm, VerifierEvidenceBundle>> }>
  | Readonly<{
      kind: "stopped"
      reason: "budget" | "partial"
      limitation: string
      completedArms: Partial<Readonly<Record<PairedArm, VerifierEvidenceBundle>>>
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
  const arms: Partial<Record<PairedArm, VerifierEvidenceBundle>> = {}
  for (const [armPosition, arm] of input.identity.armOrder.entries()) {
    throwIfLocalExecutionCancelled(input.signal)
    const isolatedJson = input.backend === "native" ? undefined : input.isolatedJson
    const position: 0 | 1 = armPosition === 0 ? 0 : 1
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
    const result =
      input.backend === "native"
        ? await executeLocalArm<PairedArm, 0 | 1>({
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
          })
        : await executeLocalArm<PairedArm, 0 | 1>({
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
          })
    if (result.kind === "stopped") {
      return {
        kind: "stopped",
        reason: result.reason,
        limitation: result.limitation,
        completedArms: arms,
      }
    }
    arms[arm] = result.bundle
  }
  const baseline = arms.baseline
  const candidate = arms.candidate
  if (baseline === undefined || candidate === undefined)
    throw new LocalDockerStageError("RUN_RESULT_MISSING")
  return { kind: "completed", arms: { baseline, candidate } }
}
