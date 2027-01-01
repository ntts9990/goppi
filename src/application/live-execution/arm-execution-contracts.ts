import type {
  FinalVerifierBindingContext,
  FinalVerifierEvidenceBundle,
  FinalVerifierEvidenceOutcome,
} from "../../binding/final-verifier-evidence.js"
import type {
  PairedTrajectoryCaseOrigin,
  PairedTrajectoryVerifierObservation,
} from "../../binding/paired-trajectory.js"
import type { ExternalVerifierOutcome, VerifierEvidenceBundle } from "../../binding/types.js"
import type { HarnessManifest } from "../../contracts/common.js"
import type { PiCostSource } from "../../contracts/pi-declared-model.js"
import type { ProviderError } from "../../contracts/provider-error.js"
import type { ResponseModelRecord, SelectedModelRecord } from "../../contracts/response-model.js"
import type { EvalTrace } from "../../contracts/trace.js"
import type { LocalPrivateCase } from "../../evalset/local-authoring.js"
import type { ApprovedEvalsetBundle } from "../../evalset/storage.js"
import type { AgentRunnerProviderOutage } from "../../runner/agent-runner.js"
import type { RunnerReport } from "../../runner/runner-report.js"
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
import type { FinalVerifierExpectedV2 } from "../../verifier/local-protocol.js"
import type { AnswerStop } from "./answer-stop.js"
import type { OpenRequestCost, RecordedUnknownAttemptCost } from "./attempt-accounting-contracts.js"
import type { LocalExecutionProgressEvent } from "./cancellation.js"
import type { LocalDockerCycleCaseImage } from "./case-images.js"
import type { EarlyStopCause, GradingEnd } from "./early-stop.js"
import type { LocalProcessReceipt } from "./execution-port.js"
import type { HarnessSnapshot } from "./harness-snapshot.js"
import type { ImageDelivery } from "./image-delivery.js"
import type { IsolatedEvidencePort } from "./isolated-evidence-port.js"
import type { ClaudePreviewProfileMaterial, ClaudePreviewRunner } from "./native-claude-preview.js"
import type { AnyNativePiProfileMaterialization } from "./native-pi-profile.js"
import type { LocalNativeCyclePlan } from "./native-plan.js"
import type { NativeHarnessSnapshot } from "./native-snapshot.js"
import type { AnyPiProfileMaterialization } from "./pi-profile.js"
import type { LocalDockerCyclePlan } from "./plan.js"
import type { TransportWaitPorts, TransportWaitRecord } from "./transport-wait.js"

type AnyNativeHarnessSnapshot = Pick<NativeHarnessSnapshot, "harness_version" | "manifest"> &
  Readonly<{ reference: AnyNativeHarnessSnapshotBind }>

export type ArmExecutionIdentity = Readonly<{
  /** Outcome, trace and public-identity run ID; a repeated arm uses its repeat run. */
  evidenceRunId: string
  /** Transport progress remains attached to the parent run across repeats. */
  progressRunId: string
  logicalStage: "same_batch" | "held_in" | "held_out"
  /** Required when an isolated method binds per-case preparation to a stage request. */
  stageInputDigest?: string
  /** Paired execution's plan count/index, distinct from the method payload. */
  repeat?: Readonly<{ count: number; index: number }>
  projectConfigDigest: string
  harness: Readonly<{ harnessVersion: string; manifest: HarnessManifest }>
  attemptId: (caseId: string, operation: "runner" | "verifier") => string
}>

export type FinalArmExecutionIdentity = Omit<ArmExecutionIdentity, "logicalStage"> &
  Readonly<{ logicalStage: "sealed_test" }>

/** The cost bound uses runner-reported units, not verified provider billing. */
export type RunnerBudget = Readonly<{ maxRunnerAttempts: number; maxCostUsd: number }>

export type IsolatedJsonRunnerEvidence = Readonly<{
  port: IsolatedEvidencePort
  stageInputDigest: string
  repeatCount: number
  repeatIndex: number
  candidateOutputAttemptId: (caseId: string) => string
}>

export type ArmExpectedPublicIdentity<
  A extends string = string,
  P extends number = number,
> = Readonly<{
  runId: string
  logicalStage: "same_batch" | "held_in" | "held_out"
  arm: A
  armPosition: P
  caseId: string
  configDigest: string
  harness: Readonly<{ harnessVersion: string; manifest: HarnessManifest }>
  traceDigest: string
  verifier: Readonly<{
    verifierId: string
    verifierDigest: string
    verifierRuntimeDigest: string
  }>
  evalsetDigest: string
  splitPolicyDigest: string
  assignmentDigest: string
}>

export type RunnerReportedUsage =
  | Readonly<{
      input_tokens: number
      output_tokens: number
      total_tokens: number
      pi_reported_cost_usd: number
      cost_source?: PiCostSource | undefined
      cache_tokens?: Readonly<{ read: number; write: number }> | undefined
    }>
  | Readonly<{
      input_tokens: number
      output_tokens: number
      total_tokens: number
      runner_reported_cost_usd: number
      cost_source: "claude_cli_reported"
      provider_authentication_verified: false
      provider_billing_verified: false
      cache_tokens?: Readonly<{ read: number; write: number }> | undefined
    }>

/** An answered attempt whose provider did not report its tokens, or only not its cost. */
export type UnreportedAttemptCost = Readonly<{
  kind: "usage_not_reported" | "cost_not_reported"
  completed_assistant_messages: number
  lower_bound: Readonly<{
    input_tokens: number
    output_tokens: number
    total_tokens: number
    pi_reported_cost_usd: number
  }>
}>

/** A transport-failed provider attempt has an unknown cost with a zero lower bound, not zero cost. */
export type TransportAttemptCost = Readonly<{
  kind: "transport_error"
  provider_error: ProviderError
  completed_assistant_messages: 0
  lower_bound: Readonly<{
    input_tokens: 0
    output_tokens: 0
    total_tokens: 0
    pi_reported_cost_usd: 0
  }>
}>

export type UnknownAttemptCost = TransportAttemptCost | UnreportedAttemptCost | OpenRequestCost

export type RunnerUnknownAttemptCost = Readonly<{
  kind: "transport_error"
  provider_error: ProviderError
  completed_assistant_messages: 0
  lower_bound: Readonly<{
    input_tokens: 0
    output_tokens: 0
    total_tokens: 0
    runner_reported_cost_usd: 0
    cost_source: "claude_cli_unreported_transport_lower_bound"
    provider_billing_verified: false
  }>
}>

export type ArmProcessFact<
  A extends string = string,
  P extends number = number,
  Request = DockerProcessRequest,
  Receipt = DockerProcessReceipt,
  ExpectedIdentity = ArmExpectedPublicIdentity<A, P>,
> = Readonly<{
  arm: A
  armPosition: P
  caseId: string
  operation: "runner" | "verifier"
  receipt: Receipt
  request: Request
  expectedPublicIdentity?: ExpectedIdentity
  usage?: Extract<RunnerReportedUsage, { pi_reported_cost_usd: number }>
  runnerUsage?: Extract<RunnerReportedUsage, { runner_reported_cost_usd: number }>
  unknownCost?: UnknownAttemptCost
  runnerUnknownCost?: RunnerUnknownAttemptCost
  /** The cause of an interrupted billed attempt travels beside observed usage. */
  providerOutage?: AgentRunnerProviderOutage
  answerStop?: AnswerStop
  /** The images in the messages of the attempt; absent when there was none. */
  imageDelivery?: ImageDelivery
  /** What the runner process said about itself; only a runner that Goppi does not ship has one. */
  runnerReport?: RunnerReport
  /** Other model names that the provider reported in the completed messages. */
  responseModel?: ResponseModelRecord
  /** Models that Pi named in the assistant messages of the attempt. */
  selectedModel?: SelectedModelRecord
}>

export type FinalArmProcessFact<
  A extends string = string,
  P extends number = number,
> = ArmProcessFact<A, P, AnyNativeProcessRequest, NativeProcessReceipt, FinalVerifierExpectedV2>

export type ArmParsedOutcomeFact<
  A extends string = string,
  P extends number = number,
  Outcome = ExternalVerifierOutcome &
    Readonly<{ outcome: Exclude<ExternalVerifierOutcome["outcome"], { kind: "scalar" }> }>,
  ExpectedIdentity = ArmExpectedPublicIdentity<A, P>,
> = Readonly<{
  arm: A
  armPosition: P
  caseId: string
  /** Private settled answer admitted to the verifier; not public evidence. */
  answer: string
  verifierAttemptId: string
  expectedPublicIdentity: ExpectedIdentity
  expectedPublicIdentityDigest: string
  /** Binary result or a verifier refusal; scalar results are not admitted here. */
  outcome: Outcome
}>

/** Original non-scalar verifier source under final identity, before public reason normalization. */
export type FinalArmSafeParsedOutcome = Omit<FinalVerifierExpectedV2, "verifier_runtime_digest"> &
  Readonly<{
    outcome: Exclude<ExternalVerifierOutcome["outcome"], { kind: "scalar" }>
  }>

export type FinalArmParsedOutcomeFact<
  A extends string = string,
  P extends number = number,
> = ArmParsedOutcomeFact<A, P, FinalArmSafeParsedOutcome, FinalVerifierExpectedV2>

export type ArmSettledAnswerFact<A extends string = string, P extends number = number> = Readonly<{
  arm: A
  armPosition: P
  caseId: string
  runnerAttemptId: string
  answer: string
  verifierDigest: string
}>

/** Public, identity-bound terminal meaning for one completed case; never carries an answer or stdout. */
type ArmTerminalCommon<A extends string, P extends number, Outcome> = Readonly<{
  arm: A
  armPosition: P
  caseId: string
  runnerAttemptId: string
  outcome: Outcome
}>

type ArmVerifierNotStarted = Readonly<{ kind: "not_started" }>
type ArmVerifierAttempted<ExpectedIdentity> = Readonly<{
  kind: "attempted"
  attemptId: string
  expectedPublicIdentity: ExpectedIdentity
  expectedPublicIdentityDigest: string
}>

export type ArmUnitTerminalFact<
  A extends string = string,
  P extends number = number,
  Outcome = ExternalVerifierOutcome,
  SafeSourceOutcome = ArmParsedOutcomeFact<A, P>["outcome"],
  ExpectedIdentity = ArmExpectedPublicIdentity<A, P>,
> = ArmTerminalCommon<A, P, Outcome> &
  (
    | Readonly<{
        terminalKind: "runner_failure" | "runner_answer_failure"
        answerSettlement: "absent"
        verifier: ArmVerifierNotStarted
        safeSourceOutcome?: never
      }>
    | Readonly<{
        terminalKind: "producer_failure"
        answerSettlement: "present"
        producer: Readonly<{ kind: "attempted"; attemptId: string }>
        verifier: ArmVerifierNotStarted
        safeSourceOutcome?: never
      }>
    | Readonly<{
        terminalKind: "producer_answer_failure"
        answerSettlement: "present"
        producer: ArmVerifierNotStarted | Readonly<{ kind: "attempted"; attemptId: string }>
        verifier: ArmVerifierNotStarted
        safeSourceOutcome?: never
      }>
    | Readonly<{
        terminalKind: "verifier_answer_overflow"
        answerSettlement: "present"
        verifier: ArmVerifierNotStarted
        safeSourceOutcome?: never
      }>
    | Readonly<{
        terminalKind: "verifier_process_failure" | "verifier_protocol_failure"
        answerSettlement: "present"
        verifier: ArmVerifierAttempted<ExpectedIdentity>
        safeSourceOutcome?: never
      }>
    | Readonly<{
        terminalKind: "verifier_result"
        answerSettlement: "present"
        verifier: ArmVerifierAttempted<ExpectedIdentity>
        /** Original verifier source only when its reason is in the closed safe vocabulary. */
        safeSourceOutcome?: SafeSourceOutcome
      }>
  )

export type FinalArmUnitTerminalFact<
  A extends string = string,
  P extends number = number,
> = Exclude<
  ArmUnitTerminalFact<
    A,
    P,
    FinalVerifierEvidenceOutcome,
    FinalArmSafeParsedOutcome,
    FinalVerifierExpectedV2
  >,
  { terminalKind: "producer_failure" | "producer_answer_failure" }
>

export type ArmTerminalUnitContext = Readonly<{
  kind: "completed_arm"
  bundleDigest: string
}>

type DevelopmentArmCaptureMetadata = Readonly<{
  caseOrigins: readonly PairedTrajectoryCaseOrigin[]
  verifierObservations: readonly PairedTrajectoryVerifierObservation[]
}>

export type ArmCapture<
  A extends string = string,
  P extends number = number,
  Bundle = VerifierEvidenceBundle,
  Metadata extends object = DevelopmentArmCaptureMetadata,
> = Readonly<{
  arm: A
  armPosition: P
  trace: EvalTrace
  bundle: Bundle
}> &
  Metadata

export type FinalArmCapture<A extends string = string, P extends number = number> = ArmCapture<
  A,
  P,
  FinalVerifierEvidenceBundle,
  Readonly<Record<never, never>>
>

export type ArmExecutionResult<
  A extends string = string,
  Bundle = VerifierEvidenceBundle,
  Outcome = ExternalVerifierOutcome,
> =
  | Readonly<{ kind: "completed"; arm: A; bundle: Bundle }>
  | Readonly<{
      kind: "stopped"
      arm: A
      reason: "budget" | "partial"
      /** The first reason the loop ended early; grading the finished sessions never changes it. */
      cause: EarlyStopCause
      limitation: string
      /**
       * The outcomes the arm has without `gradeFinished`: the sessions that failed on their own,
       * and the verdicts given before the verifier process was lost.
       */
      partialOutcomes: readonly Outcome[]
      /**
       * Present when the caller set `gradeFinishedOnStop`. Grades the sessions that had finished,
       * so the caller can store the stop first. Call it once.
       */
      gradeFinished?: () => Promise<FinishedSessionGrades<Outcome>>
    }>

/**
 * The outcomes of a stopped arm after its finished sessions were graded, in case order, with the
 * sessions that failed on their own. `endedBy` says why some finished session has no outcome.
 */
export type FinishedSessionGrades<Outcome = ExternalVerifierOutcome> = Readonly<{
  outcomes: readonly Outcome[]
  endedBy?: GradingEnd
}>

export type FinalArmExecutionResult<A extends string = string> = ArmExecutionResult<
  A,
  FinalVerifierEvidenceBundle,
  FinalVerifierEvidenceOutcome
>

export type LocalRolloutBudgetLedger = {
  attempts: number
  piReportedCostUsd: number
  /** Reserved attempt IDs, including attempts that have not yet become durable. */
  attemptIds: Set<string>
  usageKnownAttemptIds: Set<string>
  costUnknown: boolean
  /** Counted against the cost limit for attempts of unknown cost. Never part of a reported cost. */
  assumedCostUsd?: number
  /** Last transport outage awaiting a probe before the next fresh attempt. */
  pendingTransportOutage: string | undefined
  /** Failures since the last provider-reachable attempt. */
  consecutiveTransportFailures: number
  /** Total transport failures; intermittent successes do not reset this ceiling. */
  transportFailures: number
  /** Whole-run wall time spent waiting for transport recovery. */
  transportWaitedSeconds: number
  /**
   * An attempt of this run, on either side, gave an answer or a failure that counts. A stop would
   * leave out every later case, and an arm that is graded only as a whole would also lose its
   * unscored answers but keep the failures (`AgentRunnerAdapter.report`).
   */
  hasOutcome?: boolean
  /** Only durable attempts may be replayed; an ID reserved without a receipt is a conflict. */
  recordedAttempts?: ReadonlyMap<string, RecordedRunnerAttempt>
}

export type RecordedRunnerAttempt = Readonly<{
  receipt: LocalProcessReceipt
  usage?: RunnerReportedUsage
  unknownCost?: RecordedUnknownAttemptCost
  runnerReport?: RunnerReport
  selectedModel?: SelectedModelRecord
}>

export type FinalArmBudgetLedger = Omit<LocalRolloutBudgetLedger, "recordedAttempts"> &
  Readonly<{ recordedAttempts?: never }>

type ArmExecutionBase<A extends string, P extends number> = Readonly<{
  projectRoot: string
  privateCases: readonly LocalPrivateCase[]
  arm: A
  armPosition: P
  /** Admission sizing universe, not execution order; include every declared variant ID. */
  verifierVariantIds: readonly string[]
  budget: RunnerBudget
  budgetLedger: LocalRolloutBudgetLedger
  runnerStartIndex?: number
  /** Persist after runner settlement and before any verifier dispatch. */
  recordSettledAnswer?: (fact: ArmSettledAnswerFact<A, P>) => Promise<void> | void
  /** Persist every probe update so a crash cannot erase elapsed transport wait. */
  recordTransportWait?: (wait: TransportWaitRecord) => Promise<void> | void
  transportWait?: TransportWaitPorts
  /** Account for a recorded runner whose answer was unavailable without rerunning it. */
  recordResumeReplay?: (attemptId: string) => Promise<void> | void
  onProgress?: (event: LocalExecutionProgressEvent) => void
  privateEnvironment?: () =>
    | Readonly<Record<string, string>>
    | Promise<Readonly<Record<string, string>>>
  signal?: AbortSignal
}>

type DevelopmentArmExecutionCommon<A extends string, P extends number> = ArmExecutionBase<A, P> &
  Readonly<{
    evaluation?: "development"
    approved: ApprovedEvalsetBundle
    identity: ArmExecutionIdentity
    recordParsedOutcome?: (fact: ArmParsedOutcomeFact<A, P>) => Promise<void> | void
    /** Await each completed case after pure bundle construction and before arm publication. */
    recordTerminalUnit?: (
      fact: ArmUnitTerminalFact<A, P>,
      context: ArmTerminalUnitContext,
    ) => Promise<void> | void
    /** Await complete arm evidence before returning or starting the next paired arm. */
    recordArmCapture?: (fact: ArmCapture<A, P>) => Promise<void> | void
    /**
     * When the loop ends early, return `gradeFinished` with the stop. It runs the local verifier
     * only: it reserves no rollout, starts no runner and receives no credential. A signal or a
     * grader error ends that grading and never the stop. Off unless the caller asks, because a caller whose
     * stored history forbids a verifier record in an unfinished arm (`goppi aa`) must not get
     * one. Not available with isolated JSON scoring, where an arm is scored and audited whole.
     */
    gradeFinishedOnStop?: true
  }>

type FinalArmExecutionCommon<A extends string, P extends number> = Omit<
  ArmExecutionBase<A, P>,
  | "budgetLedger"
  | "onProgress"
  | "privateEnvironment"
  | "recordResumeReplay"
  | "recordTransportWait"
  | "runnerStartIndex"
  | "transportWait"
  | "verifierVariantIds"
> &
  Readonly<{
    evaluation: "final"
    finalMaterial: Readonly<{ context: FinalVerifierBindingContext }>
    identity: FinalArmExecutionIdentity
    /** A sealed test is graded only as a whole arm. */
    gradeFinishedOnStop?: never
    verifierVariantIds?: never
    budgetLedger: FinalArmBudgetLedger
    runnerStartIndex?: 0
    recordResumeReplay?: never
    recordTransportWait?: never
    transportWait?: never
    privateEnvironment?: never
    recordParsedOutcome?: (fact: FinalArmParsedOutcomeFact<A, P>) => Promise<void> | void
    recordTerminalUnit?: (
      fact: FinalArmUnitTerminalFact<A, P>,
      context: ArmTerminalUnitContext,
    ) => Promise<void> | void
    recordArmCapture?: (fact: FinalArmCapture<A, P>) => Promise<void> | void
    onProgress?: (event: LocalExecutionProgressEvent<"sealed_test">) => void
  }>

export type DevelopmentArmExecutionInput<
  A extends string = string,
  P extends number = number,
> = DevelopmentArmExecutionCommon<A, P> &
  (
    | Readonly<{
        backend?: "docker"
        runner: LocalDockerCyclePlan["runner"]
        verifier: LocalDockerCyclePlan["verifier"]
        caseImages?: readonly LocalDockerCycleCaseImage[]
        resources: LocalDockerCyclePlan["resources"]
        harness: HarnessSnapshot
        execute: LocalDockerExecutor
        recordObservation?: (fact: ArmProcessFact<A, P>) => Promise<void> | void
        piProfilesByCaseId?: ReadonlyMap<string, AnyPiProfileMaterialization>
        isolatedJson?: IsolatedJsonRunnerEvidence
      }>
    | Readonly<{
        backend: "native"
        runner: LocalNativeCyclePlan["runner"] | ClaudePreviewRunner
        verifier: LocalNativeCyclePlan["verifier"]
        resources: LocalNativeCyclePlan["resources"]
        harness: AnyNativeHarnessSnapshot
        execute: AnyLocalNativeExecutor
        recordObservation?: (
          fact: ArmProcessFact<A, P, AnyNativeProcessRequest, NativeProcessReceipt>,
        ) => Promise<void> | void
        piProfilesByCaseId?: ReadonlyMap<string, AnyNativePiProfileMaterialization>
        claudeProfile?: ClaudePreviewProfileMaterial
        claudePromptControl?: Readonly<{ path: string; digest: string; bytes: number }>
      }>
  )

/** Backward-compatible D/V input. Final execution is exposed only through its explicit alias. */
export type ArmExecutionInput<
  A extends string = string,
  P extends number = number,
> = DevelopmentArmExecutionInput<A, P>

/** Final execution is intentionally limited to the credential-free deterministic runner. */
export type FinalArmRunner = Extract<
  LocalNativeCyclePlan["runner"],
  { profile: "deterministic_node_conformance" }
>

export type FinalArmExecutionInput<
  A extends string = string,
  P extends number = number,
> = FinalArmExecutionCommon<A, P> &
  Readonly<{
    backend: "native"
    runner: FinalArmRunner
    verifier: LocalNativeCyclePlan["verifier"]
    resources: LocalNativeCyclePlan["resources"]
    harness: AnyNativeHarnessSnapshot
    execute: AnyLocalNativeExecutor
    recordObservation?: (fact: FinalArmProcessFact<A, P>) => Promise<void> | void
    piProfilesByCaseId?: never
    claudeProfile?: never
  }>

export type AnyArmExecutionInput<A extends string = string, P extends number = number> =
  | ArmExecutionInput<A, P>
  | FinalArmExecutionInput<A, P>
