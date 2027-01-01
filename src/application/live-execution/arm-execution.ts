import { join } from "node:path"
import { bindVerifierOutcomes } from "../../binding/bind.js"
import {
  bindFinalVerifierEvidence,
  type FinalizedVerifierOutcome,
  type FinalVerifierEvidenceOutcome,
  projectFinalVerifierEvidenceOutcome,
} from "../../binding/final-verifier-evidence.js"
import type { RunnerAnswerDetail } from "../../binding/outcome-detail.js"
import type { PairedTrajectoryVerifierObservation } from "../../binding/paired-trajectory.js"
import { normalizeSafeIdentifier } from "../../binding/safe-identifier.js"
import { calculateTraceDigest } from "../../binding/trace-digest.js"
import type { ExternalVerifierOutcome } from "../../binding/types.js"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { frozenCopy } from "../../contracts/frozen-copy.js"
import {
  type ResponseModelRecord,
  recordHasOtherSelectedModel,
  recordOtherSelectedModels,
  type SelectedModel,
  type SelectedModelRecord,
} from "../../contracts/response-model.js"
import type { EvalTrace } from "../../contracts/trace.js"
import { calculateCandidateJsonCallDigest } from "../../evalset/candidate-call-contracts.js"
import type { LocalPrivateCase } from "../../evalset/local-authoring.js"
import { orderedDevelopmentStageCaseIds } from "../../evalset/stage-partition.js"
import type { EvalCase } from "../../evalset/types.js"
import { calculateRepeatRunId } from "../../measurement/repeat-evidence.js"
import type {
  AgentRunnerAdapter,
  AgentRunnerCapture,
  AgentRunnerProviderOutage,
  AgentRunnerTransportFailure,
  AgentRunnerUsage,
  RunnerProcessEnd,
} from "../../runner/agent-runner.js"
import {
  CLAUDE_API_KEY_VARIABLE,
  CLAUDE_CODE_OUTPUT_SCHEMA,
  claudeCodeAgentRunner,
  claudeCodeNativeAgentRunner,
  createClaudeAgentExecutionPlan,
  createClaudeNativeExecutionPlan,
  isClaudeProgressLine,
} from "../../runner/claude-agent-runner.js"
import { CLAUDE_CODE_MAX_EXECUTABLE_BYTES } from "../../runner/claude-code-native-versions.js"
import { pi180AgentRunner } from "../../runner/pi-agent-runner.js"
import { type RunnerReport, runnerStopLimitation, stopsRun } from "../../runner/runner-report.js"
import type { CapturedOutput, CapturedStream } from "../../runtime/captured-stream.js"
import type { ProcessOutcome } from "../../runtime/process-executor.js"
import type { CredentialLeakScanResult } from "../../security/credential-leak-scan.js"
import { scanForCredentialLeak } from "../../security/credential-leak-scan.js"
import {
  createFinalVerifierExecutionPlanV2,
  createLocalVerifierExecutionPlanV2,
  type FinalVerifierExpectedV2,
  parseFinalVerifierResponseV2,
  parseLocalVerifierResponseV2,
} from "../../verifier/local-protocol.js"
import { type AnswerStop, recordedAnswerStop } from "./answer-stop.js"
import type {
  AnyArmExecutionInput,
  ArmExecutionInput,
  ArmExecutionResult,
  ArmExpectedPublicIdentity,
  ArmParsedOutcomeFact,
  ArmUnitTerminalFact,
  FinalArmExecutionInput,
  FinalArmExecutionResult,
  FinalArmParsedOutcomeFact,
  FinalArmUnitTerminalFact,
  FinishedSessionGrades,
  RecordedRunnerAttempt,
  RunnerReportedUsage,
  RunnerUnknownAttemptCost,
  TransportAttemptCost,
  UnknownAttemptCost,
  UnreportedAttemptCost,
} from "./arm-execution-contracts.js"
import {
  candidateOutputRequest,
  conformanceRunnerArgv,
  deterministicDockerRunnerRequest,
  isolatedScorerRequest,
  nativeRequestLimits,
  preparedInvocation,
  runnerRequest,
} from "./arm-requests.js"
import {
  type ArmUnitTerminal,
  type FinalArmUnitTerminal,
  type FinalizedArmUnit,
  type FinalizedFinalArmUnit,
  finalizeArmUnit,
  finalizeFinalArmUnit,
  resolveArmUnitTerminalLifecycle,
} from "./arm-unit-terminal.js"
import {
  assertArmVerifierRequestsAdmissible,
  createArmPendingVerifierOutcome,
  createFinalArmPendingVerifierExpected,
  inspectArmVerifierRequest,
  inspectFinalArmVerifierRequest,
  prepareFinalArmVerifierRequests,
} from "./arm-verifier-preflight.js"
import {
  type RecordedUnknownAttemptCost,
  recordedProviderError,
} from "./attempt-accounting-contracts.js"
import {
  composedExecutionSignal,
  LocalExecutionCancellationError,
  reportLocalExecutionProgress,
  throwAfterLocalCancellation,
  throwIfLocalExecutionCancelled,
} from "./cancellation.js"
import { admitCandidateOutput, CandidateOutputAdmissionError } from "./candidate-output-script.js"
import { assertCaseImageCoverage } from "./case-images.js"
import {
  COST_UNKNOWN_LIMITATION,
  type EarlyStopCause,
  type GradingEnd,
  INSTRUCTION_UNREPRESENTABLE_LIMITATION,
  ROLLOUT_BUDGET_LIMITATION,
  RUNNER_UNAVAILABLE_LIMITATION,
  selectedModelChangedLimitation,
  TRANSPORT_PROBE_UNAVAILABLE_LIMITATION,
  transportCeilingLimitation,
  transportOutageLimitation,
  transportStreakLimitation,
  transportTotalLimitation,
  VERIFIER_UNAVAILABLE_LIMITATION,
} from "./early-stop.js"
import {
  EvaluationUnitIdentityProjectionSchema,
  EvaluationUnitIdentitySchema,
  type PreparedCaseCheckpoint,
  PreparedCasePayloadSchema,
} from "./evaluation-checkpoint-contracts.js"
import {
  type AnyLocalProcessRequest,
  assertLocalReceiptMatchesRequest,
  type LocalProcessReceipt,
} from "./execution-port.js"
import { candidateCodeStarted, fixedProgramOutputBytes } from "./fixed-programs.js"
import { type ImageDelivery, recordedImageDelivery } from "./image-delivery.js"
import { CLAUDE_NATIVE_ENVIRONMENT } from "./native-claude-account.js"
import { claudePreviewPublicEnvironment } from "./native-claude-preview.js"
import type { LocalNativeCyclePlan } from "./native-plan.js"
import { aggregateCaseTraces, createLocalObservationTrace } from "./observation.js"
import {
  type AttemptFailure,
  candidateCodeFailureReceipt,
  classifyParsedAttemptFailure,
  endedOnItsOwn,
  fixedProgramFailure,
  processDisposition,
  readerRejection,
  receiptDisposition,
  runnerReportedFailure,
  unknownTransportCost,
} from "./paired-attempt-classification.js"
import { LocalDockerStageError } from "./paired-errors.js"
import { type Executed, executeFreshOnly, executeOrRecover } from "./paired-process.js"
import {
  compareCostWithLimit,
  maxConsecutiveTransportFailures,
  maxTransportFailures,
  reserveRollout,
  rolloutRefusal,
  settleTransportStreak,
  transportWaitSeconds,
  transportWaitTotalSeconds,
} from "./paired-transport-policy.js"
import { openRequestCost, settlePiUsage, stopsOnSelectedModelChange } from "./pi-declared-model.js"
import {
  assertExecutablePiRunnerProfile,
  isPiRunnerProfile,
  PI_1_8_0_PROFILE_DESCRIPTOR,
} from "./pi-profile-descriptor.js"
import type { ProducerFailureWritePayload } from "./producer-failure-checkpoint.js"
import type {
  AnyProducerOutputCheckpoint,
  ProducerOutputWritePayload,
} from "./producer-output-checkpoint.js"
import type { ScorerSettlementCheckpoint } from "./scorer-settlement.js"
import {
  createTcpTransportProbe,
  resolveRunnerTransportProbeTarget,
  type TransportWaitRecord,
  waitForTransport,
} from "./transport-wait.js"

export type {
  AnyArmExecutionInput,
  ArmCapture,
  ArmExecutionIdentity,
  ArmExecutionInput,
  ArmExecutionResult,
  ArmExpectedPublicIdentity,
  ArmParsedOutcomeFact,
  ArmProcessFact,
  ArmSettledAnswerFact,
  ArmTerminalUnitContext,
  ArmUnitTerminalFact,
  FinalArmCapture,
  FinalArmExecutionIdentity,
  FinalArmExecutionInput,
  FinalArmExecutionResult,
  FinalArmParsedOutcomeFact,
  FinalArmProcessFact,
  FinalArmSafeParsedOutcome,
  FinalArmUnitTerminalFact,
  FinishedSessionGrades,
  IsolatedJsonRunnerEvidence,
  LocalRolloutBudgetLedger,
  RecordedRunnerAttempt,
  RunnerBudget,
  RunnerReportedUsage,
  RunnerUnknownAttemptCost,
  UnknownAttemptCost,
} from "./arm-execution-contracts.js"

type CaseRun = Readonly<{
  trace: EvalTrace
  origin: "pi_lifecycle" | "receipt_derived"
  runnerAttemptId: string
  runnerRequest: AnyLocalProcessRequest
  runnerReceipt: LocalProcessReceipt
  answer?: string
  disposition:
    | "completed"
    | "infra"
    | "agent_timeout"
    | "agent_budget"
    | "agent_transport"
    | "agent_answer"
  /**
   * Set with `agent_answer` only: the runner settled on its own without an answer, or with one
   * longer than the answer limit.
   */
  detail?: RunnerAnswerDetail
  usage?: RunnerReportedUsage
  /** Instead of `usage`, when the provider did not report the attempt's tokens or its cost. */
  unknownCost?: UnreportedAttemptCost
}>

type AgentRuntime = Readonly<{
  adapter: AgentRunnerAdapter
  executable: string | LocalNativeCyclePlan["runner"]["executable"]
  argv: readonly string[]
  privateEnvironmentNames: readonly string[]
  environment?: Readonly<Record<string, string>>
  maxExecutableBytes?: number
  dropStdoutLine?: (line: string) => boolean
  parseContext: unknown
}>

type ActiveArmExecutionInput<A extends string, P extends number> = AnyArmExecutionInput<A, P> &
  Readonly<{
    verifierObservations: Map<string, PairedTrajectoryVerifierObservation>
  }>

type VerifierTerminal = Extract<
  ArmUnitTerminal,
  {
    kind:
      | "verifier_answer_overflow"
      | "verifier_process_failure"
      | "verifier_protocol_failure"
      | "verifier_result"
  }
>

type VerifiedArmUnit<A extends string, P extends number> =
  | Readonly<{
      kind: "terminal"
      terminal: VerifierTerminal
      finalized: FinalizedArmUnit
      verifier: ArmUnitTerminalFact<A, P>["verifier"]
    }>
  | Extract<ArmExecutionResult<A>, { kind: "stopped" }>

type VerifiedFinalArmUnit<A extends string, P extends number> =
  | Readonly<{
      kind: "terminal"
      terminal: VerifierTerminal
      finalized: FinalizedFinalArmUnit
      verifier: FinalArmUnitTerminalFact<A, P>["verifier"]
    }>
  | Extract<FinalArmExecutionResult<A>, { kind: "stopped" }>

type EmptyArmStop<A extends string> = Readonly<{
  kind: "stopped"
  arm: A
  reason: "budget" | "partial"
  cause: EarlyStopCause
  limitation: string
  partialOutcomes: readonly never[]
}>

type AttemptedVerifier<ExpectedIdentity> = Readonly<{
  kind: "attempted"
  attemptId: string
  expectedPublicIdentity: ExpectedIdentity
  expectedPublicIdentityDigest: string
}>

type VerifierProcessExecution<A extends string, ExpectedIdentity> =
  | EmptyArmStop<A>
  | Readonly<{
      kind: "process_failure"
      verifier: AttemptedVerifier<ExpectedIdentity>
      request: AnyLocalProcessRequest
      receipt: LocalProcessReceipt
    }>
  | Readonly<{
      kind: "completed"
      /** The response as captured, which the receipt names, and its exact text. */
      response: CapturedStream
      responseText: string
      verifier: AttemptedVerifier<ExpectedIdentity>
      request: AnyLocalProcessRequest
      receipt: LocalProcessReceipt
    }>

type VerifierExecutionPlan = Readonly<{
  argv: readonly string[]
  stdinContent: string
  stdinLimitBytes: number
}>

export function executeLocalArm<A extends string, P extends number>(
  input: FinalArmExecutionInput<A, P>,
): Promise<FinalArmExecutionResult<A>>

export async function executeLocalArm<A extends string, P extends number>(
  input: ArmExecutionInput<A, P>,
): Promise<ArmExecutionResult<A>>

export async function executeLocalArm<A extends string, P extends number>(
  sourceInput: AnyArmExecutionInput<A, P>,
): Promise<ArmExecutionResult<A> | FinalArmExecutionResult<A>> {
  // One arm alone never waits at a pause: every runner session, then the grading.
  const steps = localArmSteps(sourceInput)
  let step = await steps.next()
  while (!step.done) step = await steps.next()
  return step.value
}

/** Where an arm pauses: before the runner session of its next case, and before its grading. */
export type ArmStepPause = "before_session" | "before_grading"

/** What ends an arm at a pause: the stage stopped in the other arm, for this reason. */
export type ArmStepStop = Readonly<{
  reason: "budget" | "partial"
  cause: EarlyStopCause
  limitation: string
}>

export type ArmSteps<A extends string> = AsyncGenerator<
  ArmStepPause,
  ArmExecutionResult<A>,
  ArmStepStop | undefined
>

/**
 * One development arm in steps, for a caller that takes turns between two arms. The first
 * `next()` checks the input and pauses before the first runner session; each later `next()`
 * runs one runner session, and the one after the last session runs the grading and returns the
 * arm's result. `next(stop)` at a pause ends the arm as stopped without another session; the
 * sessions it had finished are graded as for an arm that stopped on its own.
 */
export function openLocalArmSteps<A extends string, P extends number>(
  input: ArmExecutionInput<A, P>,
): ArmSteps<A> {
  return localArmSteps(input) as ArmSteps<A>
}

async function* localArmSteps<A extends string, P extends number>(
  sourceInput: AnyArmExecutionInput<A, P>,
): AsyncGenerator<
  ArmStepPause,
  ArmExecutionResult<A> | FinalArmExecutionResult<A>,
  ArmStepStop | undefined
> {
  if (sourceInput.evaluation !== "final") assertIsolatedArmPreflight(sourceInput)
  let input = sourceInput
  if (input.evaluation === "final" && (input.backend !== "native" || input.runnerStartIndex))
    throw new LocalDockerStageError("EXECUTION_CONFLICT")
  if (input.backend !== "native")
    assertCaseImageCoverage(
      input.caseImages,
      input.approved.evalset.cases.map((item) => item.case_id),
    )
  const start = input.runnerStartIndex ?? 0
  if (!Number.isSafeInteger(start) || start < 0 || start > input.privateCases.length) {
    throw new LocalDockerStageError("INVALID_RUNNER_START_INDEX")
  }
  const privateCases = input.privateCases.slice(start)
  if (input.evaluation === "final") {
    assertFinalExecutionIdentity(input, privateCases)
    const attemptId = prepareFinalArmVerifierRequests({ ...input, privateCases })
    input = { ...input, identity: { ...input.identity, attemptId } }
  } else {
    assertArmVerifierRequestsAdmissible({ ...input, privateCases })
  }
  const trajectoryVerifierObservations = new Map<string, PairedTrajectoryVerifierObservation>()
  const activeInput: ActiveArmExecutionInput<A, P> = {
    ...input,
    verifierObservations: trajectoryVerifierObservations,
  }
  const runs: CaseRun[] = []
  const preparedCases: PreparedCaseCheckpoint[] = []
  /**
   * Ends the loop early with its first reason. Only the sessions that failed on their own have an
   * outcome here. A caller that asked for it also gets `gradeFinished`, so it can store the stop
   * before a verifier runs: grading can take long, and a signal or an error in it must not lose
   * the stop.
   */
  const stop = (
    reason: "budget" | "partial",
    cause: EarlyStopCause,
    limitation: string,
  ): Extract<ArmExecutionResult<A> | FinalArmExecutionResult<A>, { kind: "stopped" }> => {
    const stopped = input
    if (stopped.evaluation === "final")
      return armStop(
        stopped.arm,
        reason,
        cause,
        limitation,
        partialFinalRunnerOutcomes(stopped, privateCases, runs),
      )
    const result = armStop(
      stopped.arm,
      reason,
      cause,
      limitation,
      partialRunnerOutcomes(stopped, privateCases, runs),
    )
    // An arm that ends because the other arm lost the verifier process does not start it again.
    return stopped.gradeFinishedOnStop === true &&
      cause !== "verifier_unavailable" &&
      (stopped.backend === "native" || stopped.isolatedJson === undefined)
      ? {
          ...result,
          gradeFinished: () =>
            gradeFinishedRuns(
              { ...stopped, verifierObservations: trajectoryVerifierObservations },
              privateCases,
              runs,
            ),
        }
      : result
  }
  for (const privateCase of privateCases) {
    const stopBeforeSession = yield "before_session"
    if (stopBeforeSession !== undefined)
      return stop(stopBeforeSession.reason, stopBeforeSession.cause, stopBeforeSession.limitation)
    throwIfLocalExecutionCancelled(input.signal)
    const instructionBytes = Buffer.byteLength(privateCase.instruction, "utf8")
    if (
      instructionBytes === 0 ||
      instructionBytes > 64 * 1024 * 1024 ||
      (isPiRunnerProfile(input.runner.profile) &&
        (privateCase.instruction.includes("\0") ||
          privateCase.instruction.startsWith("@") ||
          instructionBytes > 131_071))
    ) {
      return stop("partial", "instruction_unrepresentable", INSTRUCTION_UNREPRESENTABLE_LIMITATION)
    }
    const runnerAttemptId = input.identity.attemptId(privateCase.case_id, "runner")
    const evalCase = requiredExecutionCase(input, privateCase.case_id)
    const admission = {
      budget: input.budget,
      budgetLedger: input.budgetLedger,
      runner: input.runner,
      nextCaseMaxCostUsd: evalCase.budget.max_cost_usd,
    }
    // Wait only in front of a fresh attempt the rollout budget would still admit. A run that
    // is about to stop for another reason must neither sleep nor report an outage as its cause.
    if (
      !input.budgetLedger.attemptIds.has(runnerAttemptId) &&
      rolloutRefusal(admission) === undefined
    ) {
      const outage = await settleTransportOutage(input)
      if (outage !== undefined) return stop("partial", outage.cause, outage.limitation)
    }
    const reservation = reserveRollout(admission, runnerAttemptId)
    if (reservation === "budget") {
      return stop("budget", "rollout_budget", ROLLOUT_BUDGET_LIMITATION)
    }
    if (reservation === "cost_unknown") {
      return stop("partial", "cost_unknown", COST_UNKNOWN_LIMITATION)
    }
    if (reservation === "transport_streak") {
      return stop(
        "partial",
        "transport_streak",
        transportStreakLimitation(maxConsecutiveTransportFailures(input.runner)),
      )
    }
    if (reservation === "transport_total") {
      return stop(
        "partial",
        "transport_total",
        transportTotalLimitation(maxTransportFailures(input.runner)),
      )
    }
    const recorded =
      reservation === "recorded"
        ? input.budgetLedger.recordedAttempts?.get(runnerAttemptId)
        : undefined
    if (reservation === "recorded" && recorded === undefined)
      throw new LocalDockerStageError("EXECUTION_CONFLICT")
    const run = await executeRunner(activeInput, privateCase, evalCase, recorded)
    if (!("trace" in run)) {
      if (run.kind !== "stopped") throw new LocalDockerStageError("RUN_RESULT_MISSING")
      return stop(run.reason, run.cause, run.limitation)
    }
    if (
      input.evaluation !== "final" &&
      input.backend !== "native" &&
      input.isolatedJson !== undefined
    )
      preparedCases.push(await persistIsolatedPreparedCase(input, privateCase, run))
    runs.push(run)
    if (run.disposition !== "infra" && run.disposition !== "agent_transport")
      input.budgetLedger.hasOutcome = true
    if (run.disposition === "completed" && run.answer !== undefined) {
      await input.recordSettledAnswer?.({
        arm: input.arm,
        armPosition: input.armPosition,
        caseId: privateCase.case_id,
        runnerAttemptId,
        answer: run.answer,
        verifierDigest: privateCase.verifier_digest,
      })
    }
  }
  const stopBeforeGrading = yield "before_grading"
  if (stopBeforeGrading !== undefined)
    return stop(stopBeforeGrading.reason, stopBeforeGrading.cause, stopBeforeGrading.limitation)
  const trace = aggregateCaseTraces(runs.map((run) => run.trace))
  const traceDigest = calculateTraceDigest(trace)
  if (
    input.evaluation !== "final" &&
    input.backend !== "native" &&
    input.isolatedJson !== undefined
  ) {
    const producerCases = await executeIsolatedProducers(
      { ...input, verifierObservations: trajectoryVerifierObservations },
      privateCases,
      runs,
      preparedCases,
    )
    const scoredCases = await executeIsolatedScorers(
      { ...input, verifierObservations: trajectoryVerifierObservations },
      privateCases,
      runs,
      preparedCases,
      producerCases,
      traceDigest,
    )
    const auditIdentity = preparedCases[0]
    if (auditIdentity === undefined) throw new LocalDockerStageError("RUN_RESULT_MISSING")
    await input.isolatedJson.port.auditArm(
      auditIdentity,
      privateCases.map((privateCase, index) => {
        const run = runs[index]
        const producerCase = producerCases[index]
        const scored = scoredCases[index]
        if (run === undefined || producerCase === undefined || scored === undefined)
          throw new LocalDockerStageError("RUN_RESULT_MISSING")
        const producerTerminal =
          producerCase.kind === "terminal" ? producerCase.terminal : undefined
        const producerAttemptId =
          producerCase.kind === "ready"
            ? producerCase.checkpoint.producer_attempt_id
            : producerTerminal?.kind === "producer_failure" ||
                producerTerminal?.kind === "producer_answer_failure"
              ? producerTerminal.producer.kind === "attempted"
                ? producerTerminal.producer.attemptId
                : undefined
              : undefined
        return {
          caseId: privateCase.case_id,
          runnerAttemptId: run.runnerAttemptId,
          ...(producerAttemptId === undefined ? {} : { producerAttemptId }),
          ...(scored.verifier.kind === "not_started"
            ? {}
            : { scorerAttemptId: scored.verifier.attemptId }),
        }
      }),
    )
    const outcomes: ExternalVerifierOutcome[] = []
    const terminalFacts: ArmUnitTerminalFact<A, P>[] = []
    for (const [index, privateCase] of privateCases.entries()) {
      const run = runs[index]
      const scored = scoredCases[index]
      if (run === undefined || scored === undefined)
        throw new LocalDockerStageError("RUN_RESULT_MISSING")
      const expected = createArmPendingVerifierOutcome(input, privateCase, traceDigest)
      const finalized = finalizeArmUnit(expected, scored.terminal)
      outcomes.push(finalized.outcome)
      terminalFacts.push(
        terminalFact(input, privateCase, run, scored.terminal, finalized, scored.verifier),
      )
    }
    return publishCompletedArm(
      input,
      privateCases,
      runs,
      trace,
      outcomes,
      terminalFacts,
      trajectoryVerifierObservations,
    )
  }
  if (input.evaluation === "final") {
    return completeFinalArm(
      input,
      { ...input, verifierObservations: trajectoryVerifierObservations },
      privateCases,
      runs,
      trace,
      traceDigest,
    )
  }
  const developmentInput: ActiveArmExecutionInput<A, P> & ArmExecutionInput<A, P> = {
    ...input,
    verifierObservations: trajectoryVerifierObservations,
  }
  if (runs.length !== privateCases.length) throw new LocalDockerStageError("RUN_RESULT_MISSING")
  const graded = await gradeRuns(developmentInput, privateCases, runs, traceDigest, "complete_arm")
  if (graded.verifierStop !== undefined) {
    return {
      ...graded.verifierStop,
      partialOutcomes: [...graded.outcomes, ...graded.verifierStop.partialOutcomes],
    }
  }
  return publishCompletedArm(
    input,
    privateCases,
    runs,
    trace,
    graded.outcomes,
    graded.terminalFacts,
    trajectoryVerifierObservations,
  )
}

/**
 * Grades settled runs in case order: a run that failed on its own gets its failure outcome and
 * a run with an answer goes to the verifier. Losing the verifier process ends the grading of
 * answers. A complete arm stops there, as it always did, and a signal or an error in it is
 * thrown. A stopped arm has a stop that must be kept, so there a signal or a grader error also
 * ends only the grading of answers: no verifier starts after it, the first reason is kept as
 * `endedBy`, and the later runs that failed on their own still get their outcome. A detected
 * credential leak is thrown from both.
 */
async function gradeRuns<A extends string, P extends number>(
  input: ActiveArmExecutionInput<A, P> & ArmExecutionInput<A, P>,
  privateCases: readonly LocalPrivateCase[],
  runs: readonly CaseRun[],
  traceDigest: string,
  scope: "complete_arm" | "stopped_arm",
): Promise<
  Readonly<{
    outcomes: ExternalVerifierOutcome[]
    terminalFacts: ArmUnitTerminalFact<A, P>[]
    verifierStop?: Extract<VerifiedArmUnit<A, P>, { kind: "stopped" }>
    endedBy?: GradingEnd
  }>
> {
  const outcomes: ExternalVerifierOutcome[] = []
  const terminalFacts: ArmUnitTerminalFact<A, P>[] = []
  let verifierStop: Extract<VerifiedArmUnit<A, P>, { kind: "stopped" }> | undefined
  let endedBy: GradingEnd | undefined
  for (const [index, run] of runs.entries()) {
    if (scope === "complete_arm") throwIfLocalExecutionCancelled(input.signal)
    const privateCase = privateCases[index]
    if (privateCase === undefined) throw new LocalDockerStageError("RUN_RESULT_MISSING")
    const expected = createArmPendingVerifierOutcome(input, privateCase, traceDigest)
    if (run.disposition !== "completed" || run.answer === undefined) {
      const terminal = runnerFailureTerminal(run)
      const finalized = finalizeArmUnit(expected, terminal)
      outcomes.push(finalized.outcome)
      terminalFacts.push(
        terminalFact(input, privateCase, run, terminal, finalized, { kind: "not_started" }),
      )
      continue
    }
    if (endedBy !== undefined) continue
    let verified: VerifiedArmUnit<A, P>
    try {
      throwIfLocalExecutionCancelled(input.signal)
      verified = await executeVerifier(input, privateCase, run.answer, expected)
    } catch (cause) {
      if (scope === "complete_arm" || isCredentialStop(cause)) throw cause
      endedBy = gradingEndOf(cause, input.signal)
      continue
    }
    if (verified.kind === "stopped") {
      verifierStop = verified
      if (scope === "complete_arm") break
      endedBy = "verifier_unavailable"
      continue
    }
    outcomes.push(verified.finalized.outcome)
    terminalFacts.push(
      terminalFact(
        input,
        privateCase,
        run,
        verified.terminal,
        verified.finalized,
        verified.verifier,
      ),
    )
  }
  return {
    outcomes,
    terminalFacts,
    ...(verifierStop === undefined ? {} : { verifierStop }),
    ...(endedBy === undefined ? {} : { endedBy }),
  }
}

/** A found credential, or a check for one that failed, ends a command without a result. */
function isCredentialStop(cause: unknown): boolean {
  return (
    cause instanceof LocalDockerStageError &&
    (cause.code === "CREDENTIAL_LEAK_DETECTED" || cause.code === "CREDENTIAL_SCAN_FAILED")
  )
}

/** Any other error after a signal leaves open whether the verifier process ended. */
function gradingEndOf(cause: unknown, signal: AbortSignal | undefined): GradingEnd {
  if (cause instanceof LocalExecutionCancellationError)
    return cause.code === "LOCAL_EXECUTION_CANCELLED" ? "cancelled" : "cancelled_cleanup_pending"
  return signal?.aborted === true ? "cancelled_cleanup_pending" : "grader_error"
}

/**
 * The outcomes of a stopped arm whose finished sessions are graded. The trace is the one the
 * sessions that ran produced, the same one `partialRunnerOutcomes` binds. Nothing here is
 * published as a completed arm: no terminal unit, no arm capture.
 */
async function gradeFinishedRuns<A extends string, P extends number>(
  input: ActiveArmExecutionInput<A, P> & ArmExecutionInput<A, P>,
  privateCases: readonly LocalPrivateCase[],
  runs: readonly CaseRun[],
): Promise<FinishedSessionGrades> {
  if (runs.length === 0) return { outcomes: [] }
  const traceDigest = calculateTraceDigest(aggregateCaseTraces(runs.map((run) => run.trace)))
  const { outcomes, endedBy } = await gradeRuns(
    input,
    privateCases,
    runs,
    traceDigest,
    "stopped_arm",
  )
  return { outcomes, ...(endedBy === undefined ? {} : { endedBy }) }
}

async function publishCompletedArm<A extends string, P extends number>(
  input: ArmExecutionInput<A, P>,
  privateCases: readonly LocalPrivateCase[],
  runs: readonly CaseRun[],
  trace: EvalTrace,
  outcomes: readonly ExternalVerifierOutcome[],
  terminalFacts: readonly ArmUnitTerminalFact<A, P>[],
  verifierObservations: ReadonlyMap<string, PairedTrajectoryVerifierObservation>,
): Promise<Extract<ArmExecutionResult<A>, { kind: "completed" }>> {
  const bundle = bindVerifierOutcomes({
    trace,
    evalset: input.approved.evalset,
    receipt: input.approved.partition,
    outcomes,
  })
  if (input.recordTerminalUnit !== undefined) {
    for (const fact of terminalFacts)
      await input.recordTerminalUnit(
        frozenCopy(fact),
        Object.freeze({ kind: "completed_arm" as const, bundleDigest: bundle.content_digest }),
      )
  }
  await input.recordArmCapture?.({
    arm: input.arm,
    armPosition: input.armPosition,
    trace,
    bundle,
    caseOrigins: runs.map((run, index) => ({
      case_id: requiredPrivateCase(privateCases, index).case_id,
      ...(run.origin === "pi_lifecycle"
        ? { origin: "pi_lifecycle" as const }
        : {
            origin: "receipt_derived" as const,
            runner_attempt_id: run.runnerAttemptId,
            recovery:
              run.disposition === "infra"
                ? ("replayed_missing_answer" as const)
                : ("preserved_recorded_endpoint" as const),
          }),
    })),
    verifierObservations: privateCases.map(
      ({ case_id }) =>
        verifierObservations.get(case_id) ?? {
          case_id,
          status: "not_observed" as const,
        },
    ),
  })
  return {
    kind: "completed",
    arm: input.arm,
    bundle,
  }
}

function assertIsolatedArmPreflight<A extends string, P extends number>(
  input: ArmExecutionInput<A, P>,
): void {
  const cases = input.approved.evalset.cases
  const isolated = cases.some((item) => item.candidate_call_digest !== undefined)
  if (!isolated) {
    if (input.backend !== "native" && input.isolatedJson !== undefined)
      throw new LocalDockerStageError("EXECUTION_CONFLICT")
    return
  }
  if (
    cases.some((item) => item.candidate_call_digest === undefined) ||
    input.privateCases.some((privateCase) => {
      const publicCase = cases.find((item) => item.case_id === privateCase.case_id)
      return (
        publicCase?.candidate_call_digest === undefined ||
        privateCase.candidate_call === undefined ||
        calculateCandidateJsonCallDigest(privateCase.candidate_call) !==
          publicCase.candidate_call_digest
      )
    }) ||
    input.backend === "native"
  ) {
    throw new LocalDockerStageError("ISOLATED_JSON_METHOD_INVALID")
  }
  const evidence = input.isolatedJson
  if (evidence === undefined) throw new LocalDockerStageError("ISOLATED_JSON_EXECUTION_NOT_READY")
  if (
    input.identity.stageInputDigest !== evidence.stageInputDigest ||
    input.identity.repeat?.count !== evidence.repeatCount ||
    input.identity.repeat.index !== evidence.repeatIndex ||
    !Number.isSafeInteger(evidence.repeatCount) ||
    evidence.repeatCount < 1 ||
    evidence.repeatCount > 100 ||
    !Number.isSafeInteger(evidence.repeatIndex) ||
    evidence.repeatIndex < 0 ||
    evidence.repeatIndex >= evidence.repeatCount ||
    (input.runnerStartIndex ?? 0) !== 0
  ) {
    throw new LocalDockerStageError("EXECUTION_CONFLICT")
  }
  const expectedRunId =
    evidence.repeatCount === 1
      ? input.identity.progressRunId
      : calculateRepeatRunId({
          runId: input.identity.progressRunId,
          stage: input.identity.logicalStage,
          stageInputDigest: evidence.stageInputDigest,
          repeatIndex: evidence.repeatIndex,
        })
  if (input.identity.evidenceRunId !== expectedRunId)
    throw new LocalDockerStageError("EXECUTION_CONFLICT")
}

async function persistIsolatedPreparedCase<A extends string, P extends number>(
  input: Extract<ArmExecutionInput<A, P>, { backend?: "docker" }>,
  privateCase: LocalPrivateCase,
  run: CaseRun,
): Promise<PreparedCaseCheckpoint> {
  const evidence = input.isolatedJson
  if (evidence === undefined) throw new LocalDockerStageError("EXECUTION_CONFLICT")
  const approvedCase = requiredEvalCase(input, privateCase.case_id)
  if (
    run.runnerRequest.schema !== "goppi.docker_process_request.v2" ||
    run.runnerReceipt.schema !== "goppi.docker_process_receipt.v1" ||
    approvedCase.candidate_call_digest === undefined ||
    privateCase.candidate_call === undefined
  ) {
    throw new LocalDockerStageError("PRIVATE_CASE_IDENTITY_MISMATCH")
  }
  const piUsage = isolatedPiUsage(run.usage)
  if (run.origin === "pi_lifecycle" && (piUsage === undefined) === (run.unknownCost === undefined))
    throw new LocalDockerStageError("EXECUTION_CONFLICT")
  const payload = PreparedCasePayloadSchema.parse({
    schema: "goppi.isolated_json_prepared_case.v1",
    ...isolatedPreparedIdentity(input, privateCase.case_id),
    evalset_digest: input.approved.evalset.content_digest,
    candidate_call_digest: approvedCase.candidate_call_digest,
    verifier_digest: privateCase.verifier_digest,
    runner_attempt_id: run.runnerAttemptId,
    runner_request_digest: run.runnerReceipt.request_digest,
    runner_receipt_digest: run.runnerReceipt.content_digest,
    trace: run.trace,
    trace_digest: calculateTraceDigest(run.trace),
    origin: run.origin,
    disposition: run.disposition,
    ...(run.answer === undefined ? {} : { answer: run.answer }),
    ...(run.detail === undefined ? {} : { detail: run.detail }),
    ...(piUsage === undefined ? {} : { usage: piUsage }),
    ...(run.unknownCost === undefined ? {} : { unknown_cost: run.unknownCost }),
  })
  return evidence.port.writePrepared(payload, run.runnerRequest)
}

type IsolatedProducerCase =
  | Readonly<{ kind: "ready"; checkpoint: AnyProducerOutputCheckpoint }>
  | Readonly<{ kind: "terminal"; terminal: ArmUnitTerminal }>

type IsolatedScoredCase<A extends string, P extends number> = Readonly<{
  terminal: ArmUnitTerminal
  verifier: ArmUnitTerminalFact<A, P>["verifier"]
}>

function producerFailureTerminal(
  attemptId: string,
  disposition: "infra" | "agent_timeout" | "agent_budget",
): ArmUnitTerminal {
  return {
    kind: "producer_failure",
    disposition,
    producer: { kind: "attempted", attemptId },
  }
}

function scorerSettlementTerminal(settlement: ScorerSettlementCheckpoint): ArmUnitTerminal {
  const result = settlement.parsed_result
  return "outcome" in result
    ? { kind: "verifier_result", outcome: result.outcome.outcome }
    : { kind: "verifier_protocol_failure" }
}

async function executeIsolatedProducers<A extends string, P extends number>(
  input: ActiveArmExecutionInput<A, P> & Extract<ArmExecutionInput<A, P>, { backend?: "docker" }>,
  privateCases: readonly LocalPrivateCase[],
  runs: readonly CaseRun[],
  preparedCases: readonly PreparedCaseCheckpoint[],
): Promise<readonly IsolatedProducerCase[]> {
  const evidence = input.isolatedJson
  if (evidence === undefined || preparedCases.length !== privateCases.length)
    throw new LocalDockerStageError("EXECUTION_CONFLICT")
  const outputs: IsolatedProducerCase[] = []
  for (const [index, privateCase] of privateCases.entries()) {
    throwIfLocalExecutionCancelled(input.signal)
    const run = runs[index]
    const prepared = preparedCases[index]
    if (run === undefined || prepared === undefined)
      throw new LocalDockerStageError("RUN_RESULT_MISSING")
    if (run.disposition !== "completed" || run.answer === undefined) {
      outputs.push({ kind: "terminal", terminal: runnerFailureTerminal(run) })
      continue
    }
    const evalCase = requiredEvalCase(input, privateCase.case_id)
    const material = {
      prepared,
      privateCase,
      evalCase,
      requestInput: {
        runner: input.runner,
        resources: input.resources,
        harness: input.harness,
        ...(input.caseImages === undefined ? {} : { caseImages: input.caseImages }),
      },
    }
    const attemptId = evidence.candidateOutputAttemptId(privateCase.case_id)
    let request: ReturnType<typeof candidateOutputRequest>
    try {
      request = candidateOutputRequest(
        material.requestInput,
        privateCase,
        evalCase,
        run.answer,
        attemptId,
      )
    } catch (cause) {
      if (!(cause instanceof CandidateOutputAdmissionError)) throw cause
      outputs.push({
        kind: "terminal",
        terminal: {
          kind: "producer_answer_failure",
          detail: cause.detail,
          producer: { kind: "not_started" },
        },
      })
      continue
    }
    const prior = await evidence.port.inspectProducer(
      prepared,
      material,
      request,
      input.identity.attemptId(privateCase.case_id, "verifier"),
    )
    if (prior.kind === "completed") {
      outputs.push({ kind: "ready", checkpoint: prior.checkpoint })
      continue
    }
    if (prior.kind === "failed") {
      outputs.push({
        kind: "terminal",
        terminal: {
          kind: "producer_answer_failure",
          detail: "candidate_output_invalid",
          producer: { kind: "attempted", attemptId },
        },
      })
      continue
    }
    if (prior.kind === "receipt_only") {
      outputs.push({
        kind: "terminal",
        terminal: producerFailureTerminal(attemptId, receiptDisposition(prior.receipt)),
      })
      continue
    }
    const execution = await executeArmProcess(
      input,
      request,
      input.signal === undefined ? undefined : { signal: input.signal },
    )
    if (execution.kind === "unavailable")
      throw new LocalDockerStageError("ISOLATED_JSON_EXECUTION_NOT_READY")
    if (execution.receipt.schema !== "goppi.docker_process_receipt.v1")
      throw new LocalDockerStageError("EXECUTION_CONFLICT")
    if (execution.kind === "receipt") {
      await evidence.port.recordCandidateOutput(prepared, request, execution.receipt)
      throwAfterLocalCancellation(input.signal, execution.cleanup)
      outputs.push({
        kind: "terminal",
        terminal: producerFailureTerminal(attemptId, receiptDisposition(execution.receipt)),
      })
      continue
    }
    // One owner scans the exact two producer streams and creates their keyed pass attestation.
    // A hit stops before either the process observation or checkpoint can be recorded.
    const producerScan = evidence.port.scanProducerOutput(
      (await input.privateEnvironment?.()) ?? {},
      execution.output,
      execution.receipt,
    )
    if (producerScan.status !== "clean")
      throw credentialScanStop(input, execution.cleanup, producerScan.status)
    if (
      execution.process.kind !== "completed" ||
      execution.process.exitCode !== 0 ||
      execution.receipt.termination_reason !== "completed"
    ) {
      await evidence.port.recordCandidateOutput(prepared, request, execution.receipt)
      throwAfterLocalCancellation(input.signal, execution.cleanup)
      outputs.push({
        kind: "terminal",
        terminal: producerFailureTerminal(attemptId, receiptDisposition(execution.receipt)),
      })
      continue
    }
    const admitted = admitCandidateOutput(execution.output.stdout)
    if (admitted.kind !== "accepted") {
      // The observation keeps the raw stdout's size and digest only within the cap, as before;
      // the failure record below keeps the evidence of either kind of contract failure. An empty
      // stdout keeps no raw record, which holds at least one byte: the receipt's stdout digest
      // binds the empty bytes, as when the candidate's code ended the producer before writing.
      await evidence.port.recordCandidateOutput(
        prepared,
        request,
        execution.receipt,
        admitted.raw_stdout_base64 === undefined || admitted.raw_stdout_bytes === 0
          ? undefined
          : { bytes: admitted.raw_stdout_bytes, sha256: admitted.raw_stdout_sha256 },
      )
      throwAfterLocalCancellation(input.signal, execution.cleanup)
      const { kind: _kind, ...rejected } = admitted
      const payload = {
        ...EvaluationUnitIdentityProjectionSchema.parse(prepared),
        evalset_digest: prepared.evalset_digest,
        candidate_call_digest: prepared.candidate_call_digest,
        prepared_case_digest: prepared.content_digest,
        producer_attempt_id: attemptId,
        producer_request_digest: execution.receipt.request_digest,
        producer_receipt_digest: execution.receipt.content_digest,
        detail: "candidate_output_invalid",
        ...rejected,
      } satisfies ProducerFailureWritePayload
      await evidence.port.writeProducerFailure(payload, material, producerScan.handle)
      outputs.push({
        kind: "terminal",
        terminal: {
          kind: "producer_answer_failure",
          detail: "candidate_output_invalid",
          producer: { kind: "attempted", attemptId },
        },
      })
      continue
    }
    await evidence.port.recordCandidateOutput(prepared, request, execution.receipt, {
      bytes: admitted.raw_stdout_bytes,
      sha256: admitted.raw_stdout_sha256,
    })
    throwAfterLocalCancellation(input.signal, execution.cleanup)
    const payload = {
      ...EvaluationUnitIdentityProjectionSchema.parse(prepared),
      evalset_digest: prepared.evalset_digest,
      candidate_call_digest: prepared.candidate_call_digest,
      prepared_case_digest: prepared.content_digest,
      producer_attempt_id: attemptId,
      producer_request_digest: execution.receipt.request_digest,
      producer_receipt_digest: execution.receipt.content_digest,
      output_text: admitted.text,
      raw_stdout_bytes: admitted.raw_stdout_bytes,
      raw_stdout_sha256: admitted.raw_stdout_sha256,
    } satisfies ProducerOutputWritePayload
    outputs.push({
      kind: "ready",
      checkpoint: await evidence.port.writeProducer(payload, material, producerScan.handle),
    })
  }
  return outputs
}

async function executeIsolatedScorers<A extends string, P extends number>(
  input: ActiveArmExecutionInput<A, P> & Extract<ArmExecutionInput<A, P>, { backend?: "docker" }>,
  privateCases: readonly LocalPrivateCase[],
  runs: readonly CaseRun[],
  preparedCases: readonly PreparedCaseCheckpoint[],
  producerCases: readonly IsolatedProducerCase[],
  traceDigest: string,
): Promise<readonly IsolatedScoredCase<A, P>[]> {
  const evidence = input.isolatedJson
  if (
    evidence === undefined ||
    preparedCases.length !== privateCases.length ||
    producerCases.length !== privateCases.length
  ) {
    throw new LocalDockerStageError("EXECUTION_CONFLICT")
  }
  const runnerRequests = runs.map((run) => {
    if (run.runnerRequest.schema !== "goppi.docker_process_request.v2")
      throw new LocalDockerStageError("EXECUTION_CONFLICT")
    return run.runnerRequest
  })
  const results: IsolatedScoredCase<A, P>[] = []
  for (const [index, privateCase] of privateCases.entries()) {
    throwIfLocalExecutionCancelled(input.signal)
    const prepared = preparedCases[index]
    const producerCase = producerCases[index]
    if (prepared === undefined || producerCase === undefined)
      throw new LocalDockerStageError("RUN_RESULT_MISSING")
    if (producerCase.kind === "terminal") {
      results.push({ terminal: producerCase.terminal, verifier: { kind: "not_started" } })
      continue
    }
    const producer = producerCase.checkpoint
    const expected = createArmPendingVerifierOutcome(input, privateCase, traceDigest)
    const inspected = inspectArmVerifierRequest(input, privateCase, producer.output_text, expected)
    if (inspected.overflow === "case") throw new LocalDockerStageError("VERIFIER_CASE_INPUT_LIMIT")
    if (inspected.overflow === "answer") {
      results.push({
        terminal: { kind: "verifier_answer_overflow" },
        verifier: { kind: "not_started" },
      })
      continue
    }
    const verifierPlan = createLocalVerifierExecutionPlanV2(inspected.planInput)
    const expectedPublicIdentity = expectedPublicIdentityFor(input, inspected.expected)
    const expectedPublicIdentityDigest = calculateLengthPrefixedSha256([
      "goppi:local-aa-expected-public-identity:v1",
      canonicalJson(expectedPublicIdentity),
    ])
    const request = createVerifierProcessRequest(input, privateCase, verifierPlan)
    if (request.schema !== "goppi.docker_process_request.v1")
      throw new LocalDockerStageError("EXECUTION_CONFLICT")
    const verifier = {
      kind: "attempted",
      attemptId: request.attempt_id,
      expectedPublicIdentity,
      expectedPublicIdentityDigest,
    } as const
    const context = {
      approved: input.approved,
      prepared,
      prepared_case_set: preparedCases,
      producer,
      expected: inspected.expected,
      scorer_request: request,
    }
    const evalCase = requiredEvalCase(input, privateCase.case_id)
    const sources = {
      runnerRequests,
      producerMaterial: {
        prepared,
        privateCase,
        evalCase,
        requestInput: {
          runner: input.runner,
          resources: input.resources,
          harness: input.harness,
          ...(input.caseImages === undefined ? {} : { caseImages: input.caseImages }),
        },
      },
    }
    const prior = await evidence.port.inspectScorer(context, sources)
    if (prior.kind !== "not_started") {
      collectTrajectoryVerifierObservation(
        input,
        privateCase.case_id,
        "verifier",
        prior.receipt,
        expectedPublicIdentity,
      )
      results.push({
        terminal:
          prior.kind === "settled"
            ? scorerSettlementTerminal(prior.checkpoint)
            : { kind: "verifier_process_failure" },
        verifier,
      })
      continue
    }
    const execution = await executeVerifierProcess(
      input,
      privateCase,
      verifierPlan,
      { expectedPublicIdentity, expectedPublicIdentityDigest },
      request,
      (receipt) => {
        if (receipt.schema !== "goppi.docker_process_receipt.v1")
          throw new LocalDockerStageError("EXECUTION_CONFLICT")
        return evidence.port.recordScorer(producer, request, receipt)
      },
    )
    if (execution.kind === "stopped")
      throw new LocalDockerStageError("ISOLATED_JSON_EXECUTION_NOT_READY")
    if (execution.receipt.schema !== "goppi.docker_process_receipt.v1")
      throw new LocalDockerStageError("EXECUTION_CONFLICT")
    if (execution.kind !== "completed") {
      results.push({ terminal: { kind: "verifier_process_failure" }, verifier })
      continue
    }
    const settlement = await evidence.port.writeScorer(
      { ...context, scorer_receipt: execution.receipt, response: execution.response },
      sources,
    )
    results.push({ terminal: scorerSettlementTerminal(settlement), verifier })
  }
  return results
}

function isolatedPreparedIdentity<A extends string, P extends number>(
  input: Extract<ArmExecutionInput<A, P>, { backend?: "docker" }>,
  caseId: string,
) {
  const evidence = input.isolatedJson
  if (evidence === undefined) throw new LocalDockerStageError("EXECUTION_CONFLICT")
  return EvaluationUnitIdentitySchema.parse({
    run_id: input.identity.progressRunId,
    stage: input.identity.logicalStage,
    stage_input_digest: evidence.stageInputDigest,
    repeat_count: evidence.repeatCount,
    repeat_index: evidence.repeatIndex,
    evidence_run_id: input.identity.evidenceRunId,
    arm: input.arm,
    case_id: caseId,
  })
}

function isolatedPiUsage(usage: RunnerReportedUsage | undefined) {
  if (usage === undefined || !("pi_reported_cost_usd" in usage)) return undefined
  return {
    input_tokens: usage.input_tokens,
    output_tokens: usage.output_tokens,
    total_tokens: usage.total_tokens,
    pi_reported_cost_usd: usage.pi_reported_cost_usd,
    ...(usage.cost_source === undefined ? {} : { cost_source: usage.cost_source }),
    ...(usage.cache_tokens === undefined ? {} : { cache_tokens: usage.cache_tokens }),
  }
}

function assertFinalExecutionIdentity<A extends string, P extends number>(
  input: FinalArmExecutionInput<A, P>,
  privateCases: readonly LocalPrivateCase[],
): void {
  const context = input.finalMaterial.context
  const version = context.versions.find((candidate) => candidate.version_id === input.arm)
  const snapshotDigest = input.harness.reference.source_digest
  if (
    version === undefined ||
    version.harness_version !== input.harness.harness_version ||
    version.harness_version !== input.identity.harness.harnessVersion ||
    version.snapshot_digest !== snapshotDigest ||
    context.project_config_digest !== input.identity.projectConfigDigest ||
    privateCases.length !== context.cases.length ||
    privateCases.some((privateCase, index) => context.cases[index]?.case_id !== privateCase.case_id)
  ) {
    throw new LocalDockerStageError("PRIVATE_CASE_IDENTITY_MISMATCH")
  }
}

async function completeFinalArm<A extends string, P extends number>(
  input: FinalArmExecutionInput<A, P>,
  activeInput: ActiveArmExecutionInput<A, P> & FinalArmExecutionInput<A, P>,
  privateCases: readonly LocalPrivateCase[],
  runs: readonly CaseRun[],
  trace: EvalTrace,
  traceDigest: string,
): Promise<FinalArmExecutionResult<A>> {
  const outcomes: FinalizedVerifierOutcome[] = []
  const terminalFacts: FinalArmUnitTerminalFact<A, P>[] = []
  for (const [index, privateCase] of privateCases.entries()) {
    throwIfLocalExecutionCancelled(input.signal)
    const run = runs[index]
    if (run === undefined) throw new LocalDockerStageError("RUN_RESULT_MISSING")
    const expected = createFinalArmPendingVerifierExpected(input, privateCase, traceDigest)
    if (run.disposition !== "completed" || run.answer === undefined) {
      const terminal = runnerFailureTerminal(run)
      const finalized = finalizeFinalArmUnit(expected, terminal)
      outcomes.push(finalized.outcome)
      terminalFacts.push(
        finalTerminalFact(input, privateCase, run, terminal, finalized, { kind: "not_started" }),
      )
      continue
    }
    const verified = await executeFinalVerifier(activeInput, privateCase, run.answer, expected)
    if (verified.kind === "stopped") {
      return {
        ...verified,
        partialOutcomes: outcomes.map((outcome) =>
          projectFinalVerifierEvidenceOutcome(
            input.finalMaterial.context,
            input.arm,
            traceDigest,
            outcome,
          ),
        ),
      }
    }
    outcomes.push(verified.finalized.outcome)
    terminalFacts.push(
      finalTerminalFact(
        input,
        privateCase,
        run,
        verified.terminal,
        verified.finalized,
        verified.verifier,
      ),
    )
  }
  const bundle = bindFinalVerifierEvidence({
    context: input.finalMaterial.context,
    versionId: input.arm,
    trace,
    outcomes,
  })
  if (input.recordTerminalUnit !== undefined) {
    for (const fact of terminalFacts) {
      await input.recordTerminalUnit(
        frozenCopy(fact),
        Object.freeze({ kind: "completed_arm" as const, bundleDigest: bundle.content_digest }),
      )
    }
  }
  await input.recordArmCapture?.({
    arm: input.arm,
    armPosition: input.armPosition,
    trace,
    bundle,
  })
  return { kind: "completed", arm: input.arm, bundle }
}

/**
 * Owns the verifier process lifecycle for both evidence modes. Callers supply only their typed
 * identity and protocol envelope, then retain responsibility for parsing that envelope and
 * attaching the resulting terminal meaning to the appropriate public contract.
 */
function executeArmProcess<A extends string, P extends number>(
  input: ActiveArmExecutionInput<A, P>,
  request: AnyLocalProcessRequest,
  options?: Parameters<typeof executeOrRecover>[1],
): Promise<Executed> {
  const execute = input.evaluation === "final" ? executeFreshOnly : executeOrRecover
  return execute(preparedInvocation(input, request), options, input.signal)
}

async function executeVerifierProcess<
  A extends string,
  P extends number,
  ExpectedIdentity extends ArmExpectedPublicIdentity<A, P> | FinalVerifierExpectedV2,
>(
  input: ActiveArmExecutionInput<A, P>,
  privateCase: LocalPrivateCase,
  verifierPlan: VerifierExecutionPlan,
  identity: Readonly<{
    expectedPublicIdentity: ExpectedIdentity
    expectedPublicIdentityDigest: string
  }>,
  plannedRequest?: AnyLocalProcessRequest,
  recordReceipt?: (receipt: LocalProcessReceipt) => Promise<void>,
): Promise<VerifierProcessExecution<A, ExpectedIdentity>> {
  const request = plannedRequest ?? createVerifierProcessRequest(input, privateCase, verifierPlan)
  const verifier: AttemptedVerifier<ExpectedIdentity> = {
    kind: "attempted",
    attemptId: request.attempt_id,
    ...identity,
  }
  const execution = await executeArmProcess(
    input,
    request,
    input.signal === undefined ? undefined : { signal: input.signal },
  )
  if (execution.kind === "unavailable")
    return armStop<A, never>(
      input.arm,
      "partial",
      "verifier_unavailable",
      VERIFIER_UNAVAILABLE_LIMITATION,
    )
  if (recordReceipt !== undefined) await recordReceipt(execution.receipt)
  await record(input, privateCase.case_id, "verifier", request, execution.receipt, {
    expectedPublicIdentity: identity.expectedPublicIdentity,
  })
  throwAfterLocalCancellation(input.signal, execution.cleanup)
  if (
    !execution.outputAvailable ||
    execution.process.kind !== "completed" ||
    execution.process.exitCode !== 0 ||
    execution.receipt.termination_reason !== "completed"
  ) {
    return { kind: "process_failure", verifier, request, receipt: execution.receipt }
  }
  // A response that is not UTF-8 is no JSON text (RFC 8259, 8.1): the verifier process failed.
  const responseText = execution.output.stdout.exactText()
  if (responseText === null)
    return { kind: "process_failure", verifier, request, receipt: execution.receipt }
  return {
    kind: "completed",
    response: execution.output.stdout,
    responseText,
    verifier,
    request,
    receipt: execution.receipt,
  }
}

function createVerifierProcessRequest<A extends string, P extends number>(
  input: ActiveArmExecutionInput<A, P>,
  privateCase: LocalPrivateCase,
  verifierPlan: VerifierExecutionPlan,
): AnyLocalProcessRequest {
  const executionCase = requiredExecutionCase(input, privateCase.case_id)
  const request: AnyLocalProcessRequest =
    input.backend === "native"
      ? {
          ...("schema" in input.harness.reference
            ? {
                schema: "goppi.native_process_request.v2" as const,
                harness_snapshot: input.harness.reference,
              }
            : {
                schema: "goppi.native_process_request.v1" as const,
                harness_snapshot: input.harness.reference,
              }),
          attempt_id: input.identity.attemptId(privateCase.case_id, "verifier"),
          operation: "verifier",
          profile_identity_digest: input.verifier.profile_identity_digest,
          executable: input.verifier.executable,
          argv: verifierPlan.argv,
          working_directory_relative: ".",
          stdin: { content: verifierPlan.stdinContent, max_bytes: verifierPlan.stdinLimitBytes },
          environment: {},
          private_environment_names: [],
          limits: nativeRequestLimits(input.resources, executionCase.budget.timeout_ms),
        }
      : isolatedScorerRequest(
          input,
          privateCase,
          executionCase,
          verifierPlan,
          input.identity.attemptId(privateCase.case_id, "verifier"),
        )
  return request
}

async function executeFinalVerifier<A extends string, P extends number>(
  input: ActiveArmExecutionInput<A, P> & FinalArmExecutionInput<A, P>,
  privateCase: LocalPrivateCase,
  answer: string,
  expected: FinalVerifierExpectedV2,
): Promise<VerifiedFinalArmUnit<A, P>> {
  const inspected = inspectFinalArmVerifierRequest(input, privateCase, answer, expected)
  if (inspected.overflow === "case") throw new LocalDockerStageError("VERIFIER_CASE_INPUT_LIMIT")
  if (inspected.overflow === "answer") {
    const terminal = { kind: "verifier_answer_overflow" } as const
    return {
      kind: "terminal",
      terminal,
      finalized: finalizeFinalArmUnit(expected, terminal),
      verifier: { kind: "not_started" },
    }
  }
  const verifierPlan = createFinalVerifierExecutionPlanV2(inspected.planInput)
  const expectedPublicIdentityDigest = calculateLengthPrefixedSha256([
    "goppi:final-arm-expected-public-identity:v1",
    canonicalJson(expected),
  ])
  const execution = await executeVerifierProcess(input, privateCase, verifierPlan, {
    expectedPublicIdentity: expected,
    expectedPublicIdentityDigest,
  })
  if (execution.kind === "stopped") return execution
  if (execution.kind === "process_failure") {
    const terminal = { kind: "verifier_process_failure" } as const
    return {
      kind: "terminal",
      terminal,
      finalized: finalizeFinalArmUnit(expected, terminal),
      verifier: execution.verifier,
    }
  }
  const parsed = parseFinalVerifierResponseV2(execution.responseText, expected)
  if (!("outcome" in parsed)) {
    const terminal = { kind: "verifier_protocol_failure" } as const
    return {
      kind: "terminal",
      terminal,
      finalized: finalizeFinalArmUnit(expected, terminal),
      verifier: execution.verifier,
    }
  }
  const terminal = { kind: "verifier_result" as const, outcome: parsed.outcome.outcome }
  const finalized = finalizeFinalArmUnit(expected, terminal)
  if (finalized.parsedSourceOutcome !== undefined) {
    const { verifier_runtime_digest: _runtimeDigest, ...sourceIdentity } = expected
    const outcome: FinalArmParsedOutcomeFact<A, P>["outcome"] = {
      ...sourceIdentity,
      outcome: finalized.parsedSourceOutcome,
    }
    await input.recordParsedOutcome?.({
      arm: input.arm,
      armPosition: input.armPosition,
      caseId: privateCase.case_id,
      answer,
      verifierAttemptId: execution.verifier.attemptId,
      expectedPublicIdentity: expected,
      expectedPublicIdentityDigest,
      outcome,
    })
  }
  return { kind: "terminal", terminal, finalized, verifier: execution.verifier }
}

function finalTerminalFact<A extends string, P extends number>(
  input: FinalArmExecutionInput<A, P>,
  privateCase: LocalPrivateCase,
  run: CaseRun,
  terminal: FinalArmUnitTerminal,
  finalized: FinalizedFinalArmUnit,
  verifier: FinalArmUnitTerminalFact<A, P>["verifier"],
): FinalArmUnitTerminalFact<A, P> {
  const common = {
    arm: input.arm,
    armPosition: input.armPosition,
    caseId: privateCase.case_id,
    runnerAttemptId: run.runnerAttemptId,
    outcome: projectFinalVerifierEvidenceOutcome(
      input.finalMaterial.context,
      input.arm,
      finalized.outcome.trace_digest,
      finalized.outcome,
    ),
  }
  const answerSettled = run.disposition === "completed" && run.answer !== undefined
  const lifecycle = resolveArmUnitTerminalLifecycle(terminal, answerSettled, verifier)
  if (lifecycle === undefined) throw new LocalDockerStageError("RUN_RESULT_MISSING")
  if (
    lifecycle.terminalKind === "producer_failure" ||
    lifecycle.terminalKind === "producer_answer_failure"
  ) {
    throw new LocalDockerStageError("RUN_RESULT_MISSING")
  }
  if (lifecycle.terminalKind !== "verifier_result") return { ...common, ...lifecycle }
  const { verifier_runtime_digest: _runtimeDigest, ...sourceIdentity } =
    lifecycle.verifier.expectedPublicIdentity
  return {
    ...common,
    ...lifecycle,
    ...(finalized.safeSourceOutcome === undefined
      ? {}
      : {
          safeSourceOutcome: {
            ...sourceIdentity,
            outcome: finalized.safeSourceOutcome,
          },
        }),
  }
}

function agentRuntime<A extends string, P extends number>(
  input: AnyArmExecutionInput<A, P>,
  privateCase: LocalPrivateCase,
  evalCase: Readonly<{ budget: EvalCase["budget"] }>,
  attemptId: string,
  traceContext: ReturnType<typeof caseTraceContext>,
): AgentRuntime {
  if (input.runner.profile === "claude_code_2_1_283_preview") {
    if (input.backend !== "native") throw new LocalDockerStageError("EXECUTION_CONFLICT")
    const sessionId = deterministicSessionId(attemptId)
    const execution = createClaudeAgentExecutionPlan({
      executable: input.runner.executable.path,
      expectedVersion: input.runner.cli_version,
      instruction: privateCase.instruction,
      systemPromptFile: claudeSystemPromptPath(input),
      model: input.runner.model,
      sessionId,
      outputSchema: CLAUDE_CODE_OUTPUT_SCHEMA,
      maxSteps: evalCase.budget.max_steps,
      maxBudgetUsd: evalCase.budget.max_cost_usd,
    })
    return {
      adapter: claudeCodeAgentRunner,
      executable: input.runner.executable,
      argv: execution.argv,
      privateEnvironmentNames: ["ANTHROPIC_API_KEY"],
      environment: claudePreviewPublicEnvironment(input.runner),
      parseContext: {
        ...traceContext,
        claude_session_id: sessionId,
        claude_model: input.runner.model,
      },
    }
  }
  if (input.runner.profile === "claude_code_2_1_341_native") {
    if (input.backend !== "native") throw new LocalDockerStageError("EXECUTION_CONFLICT")
    const control = "claudePromptControl" in input ? input.claudePromptControl : undefined
    if (control === undefined) throw new LocalDockerStageError("PI_PROFILE_UNAVAILABLE")
    const sessionId = deterministicSessionId(attemptId)
    const execution = createClaudeNativeExecutionPlan({
      executable: input.runner.executable.path,
      expectedVersion: input.runner.cli_version,
      instruction: privateCase.instruction,
      systemPromptFile: join(
        input.projectRoot,
        input.harness.reference.source_leaf_relative,
        ...control.path.split("/"),
      ),
      model: input.runner.model,
      sessionId,
      outputSchema: CLAUDE_CODE_OUTPUT_SCHEMA,
      maxSteps: evalCase.budget.max_steps,
      maxBudgetUsd: evalCase.budget.max_cost_usd,
    })
    return {
      adapter: claudeCodeNativeAgentRunner,
      executable: input.runner.executable,
      argv: execution.argv,
      privateEnvironmentNames: [CLAUDE_API_KEY_VARIABLE],
      environment: CLAUDE_NATIVE_ENVIRONMENT,
      maxExecutableBytes: CLAUDE_CODE_MAX_EXECUTABLE_BYTES,
      dropStdoutLine: isClaudeProgressLine,
      parseContext: {
        ...traceContext,
        claude_session_id: sessionId,
        claude_model: input.runner.model,
        claude_support_scope: "native_claude",
        claude_cli_version: input.runner.cli_version,
      },
    }
  }
  const profile = input.piProfilesByCaseId?.get(privateCase.case_id)
  if (profile === undefined) throw new LocalDockerStageError("PI_PROFILE_UNAVAILABLE")
  assertExecutablePiRunnerProfile(input.runner.profile)
  if (
    profile.profile !==
      (input.backend === "native"
        ? PI_1_8_0_PROFILE_DESCRIPTOR.nativeProfile
        : PI_1_8_0_PROFILE_DESCRIPTOR.runnerProfile) ||
    profile.version !== PI_1_8_0_PROFILE_DESCRIPTOR.version
  )
    throw new LocalDockerStageError("EXECUTION_CONFLICT")
  return {
    adapter: pi180AgentRunner,
    executable: profile.executable,
    argv: profile.argv,
    privateEnvironmentNames: profile.environmentNames,
    parseContext: traceContext,
  }
}

function claudeSystemPromptPath<A extends string, P extends number>(
  input: Extract<ArmExecutionInput<A, P>, { backend: "native" }> | FinalArmExecutionInput<A, P>,
): string {
  const profile = input.claudeProfile
  if (profile === undefined) throw new LocalDockerStageError("PI_PROFILE_UNAVAILABLE")
  return join(
    input.projectRoot,
    input.harness.reference.source_leaf_relative,
    ...profile.system_prompt_control.path.split("/"),
  )
}

function runnerProcessEnd(process: ProcessOutcome): RunnerProcessEnd {
  if (process.kind === "signaled") return { kind: "failed", signal: process.signal }
  if (process.kind !== "completed") return { kind: "stopped" }
  return process.exitCode === 0
    ? { kind: "succeeded" }
    : { kind: "failed", exitCode: process.exitCode }
}

function deterministicSessionId(attemptId: string): string {
  const source = calculateLengthPrefixedSha256([
    "goppi:claude-preview-session:v1",
    attemptId,
  ]).slice(7, 39)
  return `${source.slice(0, 8)}-${source.slice(8, 12)}-4${source.slice(13, 16)}-8${source.slice(17, 20)}-${source.slice(20, 32)}`
}

async function executeRunner<A extends string, P extends number>(
  input: ActiveArmExecutionInput<A, P>,
  privateCase: LocalPrivateCase,
  evalCase: Readonly<{ budget: EvalCase["budget"] }>,
  recorded: RecordedRunnerAttempt | undefined,
): Promise<CaseRun | EmptyArmStop<A>> {
  const traceContext = caseTraceContext(input, privateCase.case_id)
  const attemptId = input.identity.attemptId(privateCase.case_id, "runner")
  if (input.runner.profile === "deterministic_node_conformance") {
    const dockerRequest =
      input.backend === "native"
        ? runnerRequest(
            input,
            { privateCase, evalCase, attemptId },
            {
              executable: input.runner.executable,
              argv: conformanceRunnerArgv({ ...input, backend: "native" }),
              privateEnvironmentNames: [],
              programOutputBytes: fixedProgramOutputBytes(),
            },
          )
        : deterministicDockerRunnerRequest(input, { privateCase, evalCase, attemptId })
    if (recorded !== undefined)
      return replayOrRestoreRecordedRunner(
        input,
        privateCase,
        traceContext,
        dockerRequest,
        recorded,
      )
    const execution = await executeArmProcess(
      input,
      dockerRequest,
      input.signal === undefined ? undefined : { signal: input.signal },
    )
    if (execution.kind === "unavailable") return runnerUnavailableStop(input.arm)
    await record(input, privateCase.case_id, "runner", dockerRequest, execution.receipt)
    throwAfterLocalCancellation(input.signal, execution.cleanup)
    if (!execution.outputAvailable) {
      const disposition = receiptDisposition(execution.receipt)
      if (disposition === "infra") await input.recordResumeReplay?.(attemptId)
      return receiptFailure(traceContext, dockerRequest, execution.receipt, {
        disposition,
      })
    }
    const answer = execution.output.stdout.exactText()
    const settled =
      execution.process.kind === "completed" &&
      execution.process.exitCode === 0 &&
      execution.receipt.termination_reason === "completed"
    // A runner that settled on its own with bytes that are not UTF-8 answered with no text: the
    // arm's own answer failure, scored against it like any other (RFC 8259, 8.1).
    if (settled && answer === null)
      return receiptFailure(traceContext, dockerRequest, execution.receipt, {
        disposition: "agent_answer",
        detail: "answer_not_utf8",
      })
    if (settled && answer !== null) {
      return {
        trace: createLocalObservationTrace({
          context: traceContext,
          request: dockerRequest,
          receipt: execution.receipt,
          purpose: { kind: "synthetic_conformance" },
        }),
        answer,
        disposition: "completed",
        origin: "receipt_derived",
        runnerAttemptId: attemptId,
        runnerRequest: dockerRequest,
        runnerReceipt: execution.receipt,
      }
    }
    // The marker the runner writes first on stderr shows whether the candidate's code had started,
    // so whether this end is the candidate's or goppi's own steps' (판-14).
    return receiptFailure(
      traceContext,
      dockerRequest,
      execution.receipt,
      fixedProgramFailure(
        execution.receipt,
        candidateCodeStarted(execution.output.stderr.bytes()),
        dockerRequest.operation,
      ),
    )
  }

  if (input.privateEnvironment === undefined)
    throw new LocalDockerStageError("PI_PROFILE_UNAVAILABLE")
  const runtime = agentRuntime(input, privateCase, evalCase, attemptId, traceContext)
  const abortController = new AbortController()
  const hasOutcome = input.budgetLedger.hasOutcome === true
  const planModel = plannedPiModel(input.runner)
  const stopOnOtherModel =
    planModel !== undefined && stopsOnSelectedModelChange(input.runner) ? planModel : undefined
  const controller = runtime.adapter.createCaptureController({
    hasOutcome,
    maxSteps: evalCase.budget.max_steps,
    abortController,
    ...(stopOnOtherModel === undefined ? {} : { stopOnOtherModel }),
  })
  const dockerRequest = runnerRequest(
    input,
    { privateCase, evalCase, attemptId },
    {
      executable: runtime.executable,
      argv: runtime.argv,
      privateEnvironmentNames: runtime.privateEnvironmentNames,
      ...(runtime.environment === undefined ? {} : { environment: runtime.environment }),
    },
  )
  if (recorded !== undefined) {
    const run = await replayOrRestoreRecordedRunner(
      input,
      privateCase,
      traceContext,
      dockerRequest,
      recorded,
    )
    if (stopsRun(recorded.runnerReport)) return runnerStop(input.arm, recorded.runnerReport)
    const modelStop = selectedModelStop(input.arm, input.runner, recorded.selectedModel)
    return modelStop ?? run
  }
  const executionSignal = composedExecutionSignal(input.signal, abortController.signal)
  const execution = await executeArmProcess(input, dockerRequest, {
    ...(executionSignal === undefined ? {} : { signal: executionSignal }),
    privateEnvironment: input.privateEnvironment,
    onStdoutChunk: controller.onStdoutChunk,
    ...(runtime.maxExecutableBytes === undefined
      ? {}
      : { maxExecutableBytes: runtime.maxExecutableBytes }),
    ...(runtime.dropStdoutLine === undefined ? {} : { dropStdoutLine: runtime.dropStdoutLine }),
  })
  const captured = controller.finish()
  if (execution.kind === "unavailable") return runnerUnavailableStop(input.arm)
  if (!execution.outputAvailable) {
    markUnknownCost(input, attemptId)
    await record(input, privateCase.case_id, "runner", dockerRequest, execution.receipt)
    throwAfterLocalCancellation(input.signal, execution.cleanup)
    const disposition = receiptDisposition(execution.receipt)
    if (disposition === "infra") await input.recordResumeReplay?.(attemptId)
    return receiptFailure(traceContext, dockerRequest, execution.receipt, {
      disposition,
    })
  }
  const runnerReport = runtime.adapter.report?.({
    context: runtime.parseContext,
    capture: captured,
    end: runnerProcessEnd(execution.process),
    errorOutput: execution.output.stderr.exactText(),
    hasOutcome,
  })
  const selectedModel = runtime.adapter.selectedModel?.(captured, planModel)
  const modelStop = selectedModelStop(input.arm, input.runner, selectedModel)
  // An interrupted or failed attempt cannot prove every model call used the plan model (an
  // in-flight turn cut by stdout_bytes, timeout, step limit, or crash never emitted `message_end`),
  // so failure branches persist `selectedModel` only when an out-of-plan model was already confirmed.
  const failedSelectedModel =
    selectedModel !== undefined &&
    planModel !== undefined &&
    recordHasOtherSelectedModel(safeSelectedModel(planModel), selectedModel)
      ? selectedModel
      : undefined
  const disposition = processDisposition(execution, captured.controllerCause)
  if (disposition !== "completed") {
    /**
     * A failed attempt still produced raw streams, so the leak check comes first and
     * covers every non-completed disposition. There is no settled answer to scan; a
     * credential that reached stdout or stderr must stop the run whether or not any
     * usage was observed, and before anything is persisted.
     */
    const credentialScan = await outputCredentialScan(input, undefined, execution.output)
    if (credentialScan.status !== "clean")
      throw credentialScanStop(input, execution.cleanup, credentialScan.status)
    const exited = exitedRunnerFailure(
      runtime.adapter,
      runtime.parseContext,
      privateCase.instruction,
      execution.receipt,
      captured,
    )
    const transport = exited?.disposition === "agent_transport" ? exited.transport : undefined
    // Built before anything is persisted, so the trace's cause guard refuses a misrouted
    // failure while nothing durable has been written yet.
    const run = receiptFailure(
      traceContext,
      dockerRequest,
      execution.receipt,
      exited ?? {
        disposition,
        ...(captured.controllerCause === undefined
          ? {}
          : { controllerCause: captured.controllerCause }),
        ...readerRejection(disposition, captured),
      },
    )
    await chargeFailedAttempt(input, {
      attemptId,
      caseId: privateCase.case_id,
      request: dockerRequest,
      receipt: execution.receipt,
      capture: captured,
      adapter: runtime.adapter,
      outputLimit: evalCase.budget.max_tokens,
      disposition: run.disposition,
      ...(transport === undefined ? {} : { transport }),
      ...(runnerReport === undefined ? {} : { runnerReport }),
      ...(failedSelectedModel === undefined ? {} : { selectedModel: failedSelectedModel }),
    })
    throwAfterLocalCancellation(input.signal, execution.cleanup)
    if (stopsRun(runnerReport)) return runnerStop(input.arm, runnerReport)
    return modelStop ?? run
  }
  const parsed = runtime.adapter.parse({
    context: runtime.parseContext,
    instruction: privateCase.instruction,
    capture: captured,
  })
  if (parsed.disposition !== "completed") {
    /**
     * The same rule as the container-level branch above. There is no settled answer to
     * scan, so the raw streams are scanned, and a credential that reached stdout or stderr
     * stops the run before anything is persisted. This branch now continues the run when
     * usage is observed, so it can no longer rely on the cost-unknown stop to end it.
     */
    const credentialScan = await outputCredentialScan(input, undefined, execution.output)
    if (credentialScan.status !== "clean")
      throw credentialScanStop(input, execution.cleanup, credentialScan.status)
    // Only the non-transport variant carries it, and a transport failure already has its own
    // record of the same cause, so reading it off the narrowed union keeps the two apart.
    const outage = "providerOutage" in parsed ? parsed.providerOutage : undefined
    const classification = classifyParsedAttemptFailure({
      parsed,
      receipt: execution.receipt,
      captured,
    })
    const run = receiptFailure(
      traceContext,
      dockerRequest,
      execution.receipt,
      classification.failure,
    )
    const parsedSelectedModel =
      parsed.disposition === "no_answer" || parsed.disposition === "answer_byte_limit"
        ? selectedModel
        : failedSelectedModel
    await chargeFailedAttempt(input, {
      attemptId,
      caseId: privateCase.case_id,
      request: dockerRequest,
      receipt: execution.receipt,
      capture: captured,
      adapter: runtime.adapter,
      outputLimit: evalCase.budget.max_tokens,
      disposition: run.disposition,
      ...(classification.transport === undefined ? {} : { transport: classification.transport }),
      ...(outage === undefined ? {} : { outage }),
      ...(runnerReport === undefined ? {} : { runnerReport }),
      ...(parsedSelectedModel === undefined ? {} : { selectedModel: parsedSelectedModel }),
    })
    throwAfterLocalCancellation(input.signal, execution.cleanup)
    if (stopsRun(runnerReport)) return runnerStop(input.arm, runnerReport)
    return modelStop ?? run
  }
  const { chargedUsd, ...cost } = chargeReportedUsage(input, attemptId, parsed.usage)
  const credentialScan = await outputCredentialScan(input, parsed.answer, execution.output)
  if (credentialScan.status !== "clean")
    throw credentialScanStop(input, execution.cleanup, credentialScan.status)
  const { responseModel } = parsed.usage
  const answerStop = recordedAnswerStop(parsed.usage.answerEnd, evalCase.budget.max_tokens)
  const imageDelivery = recordedImageDelivery(parsed.usage.images, input.runner)
  await record(input, privateCase.case_id, "runner", dockerRequest, execution.receipt, {
    ...cost,
    ...(runnerReport === undefined ? {} : { runnerReport }),
    ...(answerStop === undefined ? {} : { answerStop }),
    ...(imageDelivery === undefined ? {} : { imageDelivery }),
    ...(responseModel === undefined ? {} : { responseModel }),
    ...(selectedModel === undefined ? {} : { selectedModel }),
  })
  throwAfterLocalCancellation(input.signal, execution.cleanup)
  // The answer of an attempt that stops the run is not used: the CLI that gave it is not the one
  // the plan names, or it does not behave as Goppi tested it.
  if (stopsRun(runnerReport)) return runnerStop(input.arm, runnerReport)
  if (modelStop !== undefined) return modelStop
  const overCaseBudget = compareCostWithLimit(chargedUsd, evalCase.budget.max_cost_usd) === "above"
  const overRolloutBudget =
    compareCostWithLimit(input.budgetLedger.piReportedCostUsd, input.budget.maxCostUsd) === "above"
  return {
    trace: parsed.trace,
    origin: "pi_lifecycle",
    runnerAttemptId: attemptId,
    runnerRequest: dockerRequest,
    runnerReceipt: execution.receipt,
    ...(overCaseBudget || overRolloutBudget
      ? { disposition: "agent_budget" as const }
      : { disposition: "completed" as const, answer: parsed.answer }),
    ...cost,
  }
}

/**
 * Single leak check point, for the runner and the isolated JSON producer that runs the candidate's
 * code on its answer. The candidate answer and the raw process streams are the only places a
 * resolved credential can still appear in cleartext; receipts keep stream shape digests only. A hit
 * stops the run before any observation is persisted (`credentialLeakStop`). An endpoint failure or
 * a producer has no settled answer, so it passes `undefined` and the raw streams alone are
 * scanned, as every byte the process wrote, for every value of the run's one resolved credential.
 */
async function outputCredentialScan<A extends string, P extends number>(
  input: AnyArmExecutionInput<A, P>,
  assistantOutput: string | undefined,
  output: CapturedOutput,
): Promise<CredentialLeakScanResult> {
  const resolved = await input.privateEnvironment?.()
  const sources = [
    ...(assistantOutput === undefined ? [] : [Buffer.from(assistantOutput, "utf8")]),
    output.stdout.bytes(),
    output.stderr.bytes(),
  ]
  return scanForCredentialLeak(Object.values(resolved ?? {}), sources)
}

/** The stop a found credential makes: a completed Docker cleanup removed the container. */
function credentialScanStop<A extends string, P extends number>(
  input: AnyArmExecutionInput<A, P>,
  cleanup: LocalDockerStageError["cleanup"],
  status: "credential_detected" | "scan_failed",
): LocalDockerStageError {
  return new LocalDockerStageError(
    status === "credential_detected" ? "CREDENTIAL_LEAK_DETECTED" : "CREDENTIAL_SCAN_FAILED",
    input.backend !== "native" && cleanup === "complete" ? "removed" : cleanup,
  )
}

/**
 * Charges an attempt that produced no answer, whatever ended it: a container the runtime
 * killed, a provider error mid-run, a turn limit, or a settled stream that did not parse.
 *
 * Every assistant message that reached `message_end` was billed by the provider before the
 * attempt failed, so that usage is observed and is charged to the ledger as a lower bound.
 * Discarding it instead marks the cost unknown, and the rollout reservation then refuses
 * every later paid attempt, so one failed attempt ends the whole run. The accounting contract
 * counts the attempt as a failure either way.
 *
 * An attempt with no completed assistant message splits in two. A transport failure -- the
 * provider request itself failed before it produced anything billable -- records an explicit
 * unknown cost whose lower bound is zero and lets the run continue, because the cost of a
 * request that never landed is bounded, not unknowable. Anything else, an absent or
 * unreadable stream, leaves the cost genuinely unknown and still stops the run fail-closed.
 */
async function chargeFailedAttempt<A extends string, P extends number>(
  input: ActiveArmExecutionInput<A, P>,
  attempt: Readonly<{
    readonly attemptId: string
    readonly caseId: string
    readonly request: AnyLocalProcessRequest
    readonly receipt: LocalProcessReceipt
    readonly capture: AgentRunnerCapture
    readonly adapter: AgentRunnerAdapter
    readonly transport?: AgentRunnerTransportFailure
    readonly outage?: AgentRunnerProviderOutage
    readonly outputLimit: number
    readonly disposition: CaseRun["disposition"]
    readonly runnerReport?: RunnerReport
    readonly selectedModel?: SelectedModelRecord
  }>,
): Promise<void> {
  const reported = {
    ...(attempt.runnerReport === undefined ? {} : { runnerReport: attempt.runnerReport }),
    ...(attempt.selectedModel === undefined ? {} : { selectedModel: attempt.selectedModel }),
  }
  // Lower-bound usage: `undefined` when no assistant message completed, which is unknown cost and
  // never zero.
  const observed = attempt.adapter.estimateCompletedUsage(attempt.capture)
  if (observed !== undefined) {
    // The request reached the provider and was billed, so neither failure counter moves: both
    // exist to close a run whose spend it can no longer bound, and this spend is measured or, when
    // the provider did not report it, already stops the run.
    const { chargedUsd: _chargedUsd, ...settled } = chargeReportedUsage(
      input,
      attempt.attemptId,
      observed,
    )
    // The connection is still what ended this attempt, and the next one is about to start into
    // the same network. Waiting for the endpoint to answer first is what stops a single outage
    // from consuming a unit per attempt for as long as it lasts.
    if (attempt.outage !== undefined) input.budgetLedger.pendingTransportOutage = attempt.attemptId
    const { responseModel } = observed
    const answerStop = recordedAnswerStop(
      observed.answerEnd,
      attempt.outputLimit,
      attempt.receipt.termination_reason === "output_limit"
        ? "output_size_limit"
        : attempt.disposition,
    )
    const imageDelivery = recordedImageDelivery(observed.images, input.runner)
    await record(input, attempt.caseId, "runner", attempt.request, attempt.receipt, {
      ...reported,
      ...settled,
      ...(attempt.outage === undefined ? {} : { providerOutage: attempt.outage }),
      ...(answerStop === undefined ? {} : { answerStop }),
      ...(imageDelivery === undefined ? {} : { imageDelivery }),
      ...(responseModel === undefined ? {} : { responseModel }),
    })
    return
  }
  if (attempt.transport !== undefined) {
    input.budgetLedger.pendingTransportOutage = attempt.attemptId
    settleTransportStreak(input.budgetLedger, "transport_failure")
    input.budgetLedger.transportFailures += 1
    await record(input, attempt.caseId, "runner", attempt.request, attempt.receipt, {
      ...reported,
      unknownCost: unknownTransportCost(attempt.transport),
    })
    return
  }
  input.budgetLedger.consecutiveTransportFailures = 0
  const open =
    attempt.receipt.termination_reason === "timeout" &&
    !("stdout" in attempt.receipt && attempt.receipt.stdout.truncated) &&
    attempt.capture.onlyOpenRequestBytes !== undefined &&
    isPiRunnerProfile(input.runner.profile)
      ? openRequestCost(input.runner, {
          bytes: attempt.capture.onlyOpenRequestBytes,
          maxOutputTokens: attempt.outputLimit,
        })
      : undefined
  if (open !== undefined) {
    input.budgetLedger.assumedCostUsd =
      (input.budgetLedger.assumedCostUsd ?? 0) + open.at_most.cost_usd
    await record(input, attempt.caseId, "runner", attempt.request, attempt.receipt, {
      ...reported,
      unknownCost: open,
    })
    return
  }
  markUnknownCost(input, attempt.attemptId)
  await record(input, attempt.caseId, "runner", attempt.request, attempt.receipt, reported)
}

/**
 * The failure hidden behind a process that exited on its own with a non-zero code: a failed
 * provider request, or an end of the agent that the runner named (`runnerReportedFailure`). Pi has so
 * far exited 0 on "Connection error.", but nothing in its contract promises that, and a release that
 * exits non-zero still needs the same transport classification. Only a process that settled by
 * itself qualifies: a timeout, an output limit, a controller abort or any other runtime kill is the
 * explanation for its own error text, so those keep their existing path, and the trace guard refuses
 * any other routing.
 */
function exitedRunnerFailure(
  adapter: AgentRunnerAdapter,
  parseContext: unknown,
  instruction: string,
  receipt: LocalProcessReceipt,
  captured: AgentRunnerCapture,
): AttemptFailure | undefined {
  if (!endedOnItsOwn(receipt, captured)) return undefined
  const parsed = adapter.parse({
    context: parseContext,
    instruction,
    capture: captured,
  })
  return parsed.disposition === "agent_transport"
    ? { disposition: "agent_transport", transport: parsed.transport }
    : runnerReportedFailure(parsed)
}

/**
 * The unit a resumed run owes for an attempt that is already stored, decided without running
 * it again. Running it again cannot reproduce the stored receipt, and the store refuses a
 * differing one, so a resume that re-executed would stop on the first recorded unit.
 *
 * The stored observation is read by the rule `resumeBudgetLedger` applied when it counted the
 * attempt: a recorded transport bound is a known cost and the unit is a transport failure; an
 * observed usage is a known cost; neither leaves the cost unknown. Only the order-dependent
 * part is rebuilt here, the transport streak, because the arm walks attempts in the order they
 * first ran. No wait is owed: the outage, if any, belonged to the interrupted process. The
 * answer is not stored, so an attempt that had settled cannot be verified again and its unit
 * is recorded from the receipt alone, as the executor's own replay of a receipt already did.
 *
 * That loss depends on the outcome. A stored timeout or output limit keeps its scored `false`,
 * and a stored transport failure was missing already. Everything else -- a completed attempt,
 * pass or fail, and a step-budget or cost-overrun failure -- becomes `infra` missing. Each such
 * unit is recorded, so the sealed run can say that a resume happened and what it cost instead
 * of passing the loss off as infrastructure failure.
 */
async function replayOrRestoreRecordedRunner<A extends string, P extends number>(
  input: AnyArmExecutionInput<A, P>,
  privateCase: LocalPrivateCase,
  traceContext: ReturnType<typeof caseTraceContext>,
  request: AnyLocalProcessRequest,
  recorded: RecordedRunnerAttempt,
): Promise<CaseRun> {
  if (
    input.evaluation !== "final" &&
    input.backend !== "native" &&
    input.isolatedJson !== undefined
  ) {
    const restored = await restoreIsolatedPreparedCase(input, privateCase, request, recorded)
    if (restored !== undefined) return restored
  }
  return replayRecordedRunner(input, traceContext, request, recorded)
}

async function restoreIsolatedPreparedCase<A extends string, P extends number>(
  input: Extract<ArmExecutionInput<A, P>, { backend?: "docker" }>,
  privateCase: LocalPrivateCase,
  request: AnyLocalProcessRequest,
  recorded: RecordedRunnerAttempt,
): Promise<CaseRun | undefined> {
  const evidence = input.isolatedJson
  if (evidence === undefined || request.schema !== "goppi.docker_process_request.v2")
    throw new LocalDockerStageError("EXECUTION_CONFLICT")
  const identity = isolatedPreparedIdentity(input, privateCase.case_id)
  const checkpoint = await evidence.port.readPrepared(
    identity,
    request,
    orderedDevelopmentStageCaseIds(input.approved.partition, input.identity.logicalStage),
  )
  if (checkpoint === undefined) return undefined
  assertLocalReceiptMatchesRequest(request, recorded.receipt)
  const approvedCase = requiredEvalCase(input, privateCase.case_id)
  if (
    checkpoint.runner_attempt_id !== recorded.receipt.attempt_id ||
    checkpoint.runner_request_digest !== recorded.receipt.request_digest ||
    checkpoint.runner_receipt_digest !== recorded.receipt.content_digest ||
    checkpoint.evalset_digest !== input.approved.evalset.content_digest ||
    checkpoint.candidate_call_digest !== approvedCase.candidate_call_digest ||
    checkpoint.verifier_digest !== privateCase.verifier_digest ||
    (checkpoint.disposition === "completed" && transportCost(recorded.unknownCost) !== undefined) ||
    // A candidate code failure needs the end its receipt records to be one that code chose.
    (checkpoint.detail === "candidate_code_failed" &&
      !candidateCodeFailureReceipt(recorded.receipt, request.operation))
  ) {
    throw new LocalDockerStageError("EXECUTION_CONFLICT")
  }
  if (checkpoint.origin === "pi_lifecycle") {
    const usage = isolatedPiUsage(recorded.usage)
    const unknownCost = unreportedCost(recorded.unknownCost)
    if (
      (usage === undefined) === (unknownCost === undefined) ||
      canonicalJson(usage ?? null) !== canonicalJson(checkpoint.usage ?? null) ||
      canonicalJson(unknownCost ?? null) !== canonicalJson(checkpoint.unknown_cost ?? null)
    )
      throw new LocalDockerStageError("EXECUTION_CONFLICT")
  }
  settleRecordedRunnerAccounting(input, recorded)
  return {
    trace: checkpoint.trace,
    origin: checkpoint.origin,
    runnerAttemptId: checkpoint.runner_attempt_id,
    runnerRequest: request,
    runnerReceipt: recorded.receipt,
    disposition: checkpoint.disposition,
    ...(checkpoint.answer === undefined ? {} : { answer: checkpoint.answer }),
    ...(checkpoint.detail === undefined ? {} : { detail: checkpoint.detail }),
    ...(checkpoint.usage === undefined ? {} : { usage: checkpoint.usage }),
    ...(checkpoint.unknown_cost === undefined ? {} : { unknownCost: checkpoint.unknown_cost }),
  }
}

async function replayRecordedRunner<A extends string, P extends number>(
  input: AnyArmExecutionInput<A, P>,
  traceContext: ReturnType<typeof caseTraceContext>,
  request: AnyLocalProcessRequest,
  recorded: RecordedRunnerAttempt,
): Promise<CaseRun> {
  assertLocalReceiptMatchesRequest(request, recorded.receipt)
  settleRecordedRunnerAccounting(input, recorded)
  const transport = transportCost(recorded.unknownCost)
  if (transport !== undefined) {
    return receiptFailure(traceContext, request, recorded.receipt, {
      disposition: "agent_transport",
      transport: {
        providerError: recordedProviderError(transport),
        completedAssistantMessages: transport.completed_assistant_messages,
      },
    })
  }
  const disposition = receiptDisposition(recorded.receipt)
  const run = receiptFailure(traceContext, request, recorded.receipt, { disposition })
  if (disposition === "infra") await input.recordResumeReplay?.(recorded.receipt.attempt_id)
  return run
}

function settleRecordedRunnerAccounting<A extends string, P extends number>(
  input: AnyArmExecutionInput<A, P>,
  recorded: RecordedRunnerAttempt,
): void {
  if (transportCost(recorded.unknownCost) !== undefined)
    settleTransportStreak(input.budgetLedger, "transport_failure")
  else if (recorded.usage !== undefined || recorded.unknownCost !== undefined)
    // An unreported cost already stops the run: `resumeBudgetLedger` read the same record.
    settleTransportStreak(input.budgetLedger, "usage_observed")
  else if (
    isPiRunnerProfile(input.runner.profile) ||
    input.runner.profile === "claude_code_2_1_341_native"
  )
    markUnknownCost(input, recorded.receipt.attempt_id)
}

/** The recorded cost of a request that never landed, whichever runner made it. */
function transportCost(
  unknownCost: RecordedRunnerAttempt["unknownCost"],
): Extract<RecordedUnknownAttemptCost, { kind: "transport_error" }> | undefined {
  return unknownCost?.kind === "transport_error" ? unknownCost : undefined
}

/** The recorded cost of an answered attempt that the provider did not report in full. */
function unreportedCost(
  unknownCost: RecordedRunnerAttempt["unknownCost"],
): UnreportedAttemptCost | undefined {
  return unknownCost === undefined ||
    unknownCost.kind === "transport_error" ||
    unknownCost.kind === "open_request"
    ? undefined
    : unknownCost
}

/**
 * Charges what a provider reported for an attempt it answered. When the provider did not report
 * the tokens or the cost, only the lower bound is charged and no later paid attempt starts.
 */
function chargeReportedUsage<A extends string, P extends number>(
  input: AnyArmExecutionInput<A, P>,
  attemptId: string,
  observed: AgentRunnerUsage,
): Readonly<{
  usage?: RunnerReportedUsage
  unknownCost?: UnreportedAttemptCost
  chargedUsd: number
}> {
  const { runner, budgetLedger } = input
  settleTransportStreak(budgetLedger, "usage_observed")
  const settled =
    runner.profile === "claude_code_2_1_283_preview" ||
    runner.profile === "claude_code_2_1_341_native"
      ? { usage: claudeReportedUsage(observed) }
      : settlePiUsage(runner, observed)
  const chargedUsd =
    "usage" in settled
      ? reportedCostUsd(settled.usage)
      : settled.unknownCost.lower_bound.pi_reported_cost_usd
  if (!budgetLedger.usageKnownAttemptIds.has(attemptId)) {
    budgetLedger.piReportedCostUsd += chargedUsd
    if ("usage" in settled) budgetLedger.usageKnownAttemptIds.add(attemptId)
    else budgetLedger.costUnknown = true
  }
  return { ...settled, chargedUsd }
}

function claudeReportedUsage(observed: AgentRunnerUsage): RunnerReportedUsage {
  return {
    input_tokens: observed.inputTokens,
    output_tokens: observed.outputTokens,
    total_tokens: observed.totalTokens,
    runner_reported_cost_usd: observed.reportedCostUsd,
    cost_source: "claude_cli_reported",
    provider_authentication_verified: false,
    provider_billing_verified: false,
    cache_tokens: observed.cacheTokens,
  }
}

function reportedCostUsd(usage: RunnerReportedUsage): number {
  return "pi_reported_cost_usd" in usage
    ? usage.pi_reported_cost_usd
    : usage.runner_reported_cost_usd
}

function terminalFact<A extends string, P extends number>(
  input: ArmExecutionInput<A, P>,
  privateCase: LocalPrivateCase,
  run: CaseRun,
  terminal: ArmUnitTerminal,
  finalized: FinalizedArmUnit,
  verifier: ArmUnitTerminalFact<A, P>["verifier"],
): ArmUnitTerminalFact<A, P> {
  const common = {
    arm: input.arm,
    armPosition: input.armPosition,
    caseId: privateCase.case_id,
    runnerAttemptId: run.runnerAttemptId,
    outcome: finalized.outcome,
  }
  const answerSettled = run.disposition === "completed" && run.answer !== undefined
  const lifecycle = resolveArmUnitTerminalLifecycle(terminal, answerSettled, verifier)
  if (
    lifecycle === undefined ||
    (lifecycle.terminalKind !== "verifier_result" &&
      (finalized.parsedOutcome !== undefined || finalized.safeSourceOutcome !== undefined))
  )
    throw new LocalDockerStageError("RUN_RESULT_MISSING")
  if (lifecycle.terminalKind !== "verifier_result") return { ...common, ...lifecycle }
  return {
    ...common,
    ...lifecycle,
    ...(finalized.safeSourceOutcome === undefined
      ? {}
      : { safeSourceOutcome: finalized.safeSourceOutcome }),
  }
}

async function executeVerifier<A extends string, P extends number>(
  input: ActiveArmExecutionInput<A, P> & ArmExecutionInput<A, P>,
  privateCase: LocalPrivateCase,
  answer: string,
  expected: ExternalVerifierOutcome,
): Promise<VerifiedArmUnit<A, P>> {
  const inspected = inspectArmVerifierRequest(input, privateCase, answer, expected)
  const verifierExpected = inspected.expected
  const expectedPublicIdentity = expectedPublicIdentityFor(input, verifierExpected)
  const expectedPublicIdentityDigest = calculateLengthPrefixedSha256([
    "goppi:local-aa-expected-public-identity:v1",
    canonicalJson(expectedPublicIdentity),
  ])
  /**
   * An answer too large to send is the agent's failure, the same one the runner records for text
   * over the answer limit: `agent_answer` / `answer_byte_limit`, scored `false`, and no verifier
   * runs. The rest of the request is the case's and the same for every answer to it, so when even
   * an empty answer does not fit, no answer could be verified: that is a defect in the approved
   * case, and the stage stops under its own name rather than scoring or dropping the unit. The
   * request is sized under every declared verifier variant id, so the size at which an answer
   * counts as too large is the same across the caller's complete sizing universe.
   */
  const overflow = inspected.overflow
  if (overflow === "case") throw new LocalDockerStageError("VERIFIER_CASE_INPUT_LIMIT")
  if (overflow === "answer") {
    const terminal = { kind: "verifier_answer_overflow" } as const
    return {
      kind: "terminal",
      terminal,
      finalized: finalizeArmUnit(expected, terminal),
      verifier: { kind: "not_started" },
    }
  }
  const verifierPlan = createLocalVerifierExecutionPlanV2(inspected.planInput)
  const execution = await executeVerifierProcess(input, privateCase, verifierPlan, {
    expectedPublicIdentity,
    expectedPublicIdentityDigest,
  })
  if (execution.kind === "stopped") return execution
  if (execution.kind === "process_failure") {
    const terminal = { kind: "verifier_process_failure" } as const
    return {
      kind: "terminal",
      terminal,
      finalized: finalizeArmUnit(expected, terminal),
      verifier: execution.verifier,
    }
  }
  const parsed = parseLocalVerifierResponseV2(execution.responseText, verifierExpected)
  if (!("outcome" in parsed)) {
    const terminal = { kind: "verifier_protocol_failure" } as const
    return {
      kind: "terminal",
      terminal,
      finalized: finalizeArmUnit(expected, terminal),
      verifier: execution.verifier,
    }
  }
  const recordParsed = async (outcome: ArmParsedOutcomeFact["outcome"]) =>
    input.recordParsedOutcome?.({
      arm: input.arm,
      armPosition: input.armPosition,
      caseId: privateCase.case_id,
      answer,
      verifierAttemptId: execution.verifier.attemptId,
      expectedPublicIdentity,
      expectedPublicIdentityDigest,
      outcome,
    })
  const terminal = { kind: "verifier_result" as const, outcome: parsed.outcome.outcome }
  const finalized = finalizeArmUnit(expected, terminal)
  if (finalized.parsedOutcome !== undefined) await recordParsed(finalized.parsedOutcome)
  return {
    kind: "terminal",
    terminal,
    finalized,
    verifier: execution.verifier,
  }
}

function receiptFailure(
  traceContext: ReturnType<typeof caseTraceContext>,
  request: AnyLocalProcessRequest,
  receipt: LocalProcessReceipt,
  failure: AttemptFailure,
): CaseRun {
  return {
    trace: createLocalObservationTrace({
      context: traceContext,
      request,
      receipt,
      purpose:
        failure.disposition === "agent_transport"
          ? { kind: "failure", disposition: "agent_transport", transport: failure.transport }
          : failure.disposition === "agent_answer"
            ? {
                kind: "failure",
                disposition: "agent_answer",
                detail: failure.detail,
                ...(failure.processCause === undefined
                  ? {}
                  : { processCause: failure.processCause }),
              }
            : {
                kind: "failure",
                disposition: failure.disposition,
                ...(failure.controllerCause === undefined
                  ? {}
                  : { controllerCause: failure.controllerCause }),
                ...(failure.processCause === undefined
                  ? {}
                  : { processCause: failure.processCause }),
                ...(failure.rejection === undefined ? {} : { rejection: failure.rejection }),
              },
    }),
    disposition: failure.disposition,
    origin: "receipt_derived",
    runnerAttemptId: receipt.attempt_id,
    runnerRequest: request,
    runnerReceipt: receipt,
    ...(failure.disposition === "agent_answer" ? { detail: failure.detail } : {}),
  }
}

function caseTraceContext<A extends string, P extends number>(
  input: AnyArmExecutionInput<A, P>,
  caseId: string,
) {
  const harness = input.identity.harness
  return {
    case_id: caseId,
    variant_id: input.arm,
    split: input.identity.logicalStage,
    run_id: input.identity.evidenceRunId,
    config_digest: input.identity.projectConfigDigest,
    agent_digest: harness.harnessVersion,
    harness_manifest: harness.manifest,
  }
}

function requiredEvalCase<A extends string, P extends number>(
  input: Pick<ArmExecutionInput<A, P>, "approved">,
  caseId: string,
): EvalCase {
  const evalCase = input.approved.evalset.cases.find((candidate) => candidate.case_id === caseId)
  if (evalCase === undefined) throw new LocalDockerStageError("PRIVATE_CASE_IDENTITY_MISMATCH")
  return evalCase
}

function requiredExecutionCase<A extends string, P extends number>(
  input: AnyArmExecutionInput<A, P>,
  caseId: string,
): Readonly<{ budget: EvalCase["budget"] }> {
  if (input.evaluation === "final") {
    const contextCase = input.finalMaterial.context.cases.find(
      (candidate) => candidate.case_id === caseId,
    )
    if (contextCase === undefined) throw new LocalDockerStageError("PRIVATE_CASE_IDENTITY_MISMATCH")
    return contextCase
  }
  return requiredEvalCase(input, caseId)
}

/**
 * Waits out a pending transport outage before the next attempt starts, and reports the
 * limitation that closes the run when the endpoint never came back inside the budget.
 *
 * Returning `undefined` means the run may continue, either because nothing was pending or
 * because the endpoint answered again. The wait is persisted after every probe, so the
 * downtime is in the run's artifacts whether it ended the run, let it continue, or was cut
 * short by a crash or a cancel. Two budgets bound it: the per-outage budget, which starts
 * again at every successful probe, and the whole-run ceiling, which never does.
 */
async function settleTransportOutage<A extends string, P extends number>(
  input: AnyArmExecutionInput<A, P>,
): Promise<Readonly<{ cause: EarlyStopCause; limitation: string }> | undefined> {
  const ledger = input.budgetLedger
  const attemptId = ledger.pendingTransportOutage
  if (attemptId === undefined) return undefined
  const perOutageSeconds = transportWaitSeconds(input.runner)
  const ceilingSeconds = transportWaitTotalSeconds(input.runner)
  const budgetSeconds = Math.min(
    perOutageSeconds,
    Math.max(0, ceilingSeconds - ledger.transportWaitedSeconds),
  )
  const probeTarget =
    input.transportWait === undefined && input.runner.profile !== "deterministic_node_conformance"
      ? resolveRunnerTransportProbeTarget(input.runner)
      : null
  if (input.transportWait === undefined && probeTarget === null) {
    return {
      cause: "transport_probe_unavailable",
      limitation: TRANSPORT_PROBE_UNAVAILABLE_LIMITATION,
    }
  }
  const wait = await waitForTransport({
    attemptId,
    budgetSeconds,
    ports:
      input.transportWait ??
      (probeTarget !== null
        ? { probe: createTcpTransportProbe(probeTarget.host, probeTarget.port) }
        : { probe: async () => false }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    onUpdate: async (snapshot) => {
      reportTransportWaitProgress(input, snapshot)
      if (snapshot.probes.length > 0) await input.recordTransportWait?.(snapshot)
    },
  })
  ledger.transportWaitedSeconds += wait.waited_seconds
  if (wait.outcome === "connected") {
    // The endpoint answered, so the next outage gets the whole per-outage budget again.
    ledger.pendingTransportOutage = undefined
    return undefined
  }
  return budgetSeconds < perOutageSeconds
    ? {
        cause: "transport_wait_ceiling",
        limitation: transportCeilingLimitation(ledger.transportWaitedSeconds, ceilingSeconds),
      }
    : { cause: "transport_outage", limitation: transportOutageLimitation(wait) }
}

function reportTransportWaitProgress<A extends string, P extends number>(
  input: AnyArmExecutionInput<A, P>,
  snapshot: TransportWaitRecord,
): void {
  const event = {
    phase: "transport_wait" as const,
    run_id: input.identity.progressRunId,
    attempt_id: snapshot.attempt_id,
    outcome: snapshot.outcome,
    probes: snapshot.probes.length,
    waited_seconds: snapshot.waited_seconds,
    budget_seconds: snapshot.budget_seconds,
  }
  if (input.evaluation === "final") {
    reportLocalExecutionProgress(input.onProgress, {
      ...event,
      stage: input.identity.logicalStage,
    })
    return
  }
  reportLocalExecutionProgress(input.onProgress, {
    ...event,
    stage: input.identity.logicalStage,
  })
}

function markUnknownCost<A extends string, P extends number>(
  input: Pick<AnyArmExecutionInput<A, P>, "budgetLedger">,
  attemptId: string,
): void {
  if (!input.budgetLedger.usageKnownAttemptIds.has(attemptId)) input.budgetLedger.costUnknown = true
}

async function record<A extends string, P extends number>(
  input: ActiveArmExecutionInput<A, P>,
  caseId: string,
  operation: "runner" | "verifier",
  request: AnyLocalProcessRequest,
  receipt: LocalProcessReceipt,
  facts: Readonly<{
    usage?: RunnerReportedUsage
    expectedPublicIdentity?: ArmExpectedPublicIdentity<A, P> | FinalVerifierExpectedV2
    unknownCost?: UnknownAttemptCost
    providerOutage?: AgentRunnerProviderOutage
    answerStop?: AnswerStop
    imageDelivery?: ImageDelivery
    runnerReport?: RunnerReport
    responseModel?: ResponseModelRecord
    selectedModel?: SelectedModelRecord
  }> = {},
): Promise<void> {
  const {
    usage,
    expectedPublicIdentity,
    unknownCost,
    providerOutage,
    answerStop,
    imageDelivery,
    runnerReport,
    responseModel,
    selectedModel,
  } = facts
  const common = {
    arm: input.arm,
    armPosition: input.armPosition,
    caseId,
    operation,
    ...(usage === undefined
      ? {}
      : "pi_reported_cost_usd" in usage
        ? { usage }
        : { runnerUsage: usage }),
    ...(unknownCost === undefined
      ? {}
      : unknownCost.kind === "transport_error" &&
          (input.runner.profile === "claude_code_2_1_283_preview" ||
            input.runner.profile === "claude_code_2_1_341_native")
        ? { runnerUnknownCost: claudeUnknownCost(unknownCost) }
        : { unknownCost }),
    ...(providerOutage === undefined ? {} : { providerOutage }),
    ...(answerStop === undefined ? {} : { answerStop }),
    ...(imageDelivery === undefined ? {} : { imageDelivery }),
    ...(runnerReport === undefined ? {} : { runnerReport }),
    ...(responseModel === undefined ? {} : { responseModel }),
    ...(selectedModel === undefined ? {} : { selectedModel }),
  }
  switch (input.backend) {
    case "native":
      if (
        (request.schema !== "goppi.native_process_request.v1" &&
          request.schema !== "goppi.native_process_request.v2") ||
        (receipt.schema !== "goppi.native_process_receipt.v1" &&
          receipt.schema !== "goppi.native_process_receipt.v2")
      )
        throw new LocalDockerStageError("EXECUTION_CONFLICT")
      if (input.evaluation === "final") {
        const expected = expectedPublicIdentity as FinalVerifierExpectedV2 | undefined
        await input.recordObservation?.({
          ...common,
          ...(expected === undefined ? {} : { expectedPublicIdentity: expected }),
          request,
          receipt,
        })
        return
      }
      await input.recordObservation?.({
        ...common,
        ...(expectedPublicIdentity === undefined
          ? {}
          : { expectedPublicIdentity: expectedPublicIdentity as ArmExpectedPublicIdentity<A, P> }),
        request,
        receipt,
      })
      collectTrajectoryVerifierObservation(
        input,
        caseId,
        operation,
        receipt,
        expectedPublicIdentity as ArmExpectedPublicIdentity<A, P> | undefined,
      )
      return
    case "docker":
    case undefined:
      if (
        request.schema === "goppi.native_process_request.v1" ||
        request.schema === "goppi.native_process_request.v2" ||
        receipt.schema !== "goppi.docker_process_receipt.v1"
      )
        throw new LocalDockerStageError("EXECUTION_CONFLICT")
      await input.recordObservation?.({
        ...common,
        ...(expectedPublicIdentity === undefined
          ? {}
          : { expectedPublicIdentity: expectedPublicIdentity as ArmExpectedPublicIdentity<A, P> }),
        request,
        receipt,
      })
      collectTrajectoryVerifierObservation(
        input,
        caseId,
        operation,
        receipt,
        expectedPublicIdentity as ArmExpectedPublicIdentity<A, P> | undefined,
      )
      return
    default:
      return assertNever(input)
  }
}

function collectTrajectoryVerifierObservation<A extends string, P extends number>(
  input: ActiveArmExecutionInput<A, P> & ArmExecutionInput<A, P>,
  caseId: string,
  operation: "runner" | "verifier",
  receipt: LocalProcessReceipt,
  expectedPublicIdentity: ArmExpectedPublicIdentity<A, P> | undefined,
): void {
  if (operation !== "verifier" || expectedPublicIdentity === undefined) return
  input.verifierObservations.set(caseId, {
    case_id: caseId,
    status: "observed",
    attempt_id: receipt.attempt_id,
    receipt_identity_digest: calculateLengthPrefixedSha256([
      "goppi:paired-trajectory-verifier-receipt:v1",
      canonicalJson(receipt),
    ]),
    expected_public_identity_digest: calculateLengthPrefixedSha256([
      "goppi:local-aa-expected-public-identity:v1",
      canonicalJson(expectedPublicIdentity),
    ]),
  })
}

function claudeUnknownCost(value: TransportAttemptCost): RunnerUnknownAttemptCost {
  return {
    kind: value.kind,
    provider_error: value.provider_error,
    completed_assistant_messages: value.completed_assistant_messages,
    lower_bound: {
      input_tokens: 0,
      output_tokens: 0,
      total_tokens: 0,
      runner_reported_cost_usd: 0,
      cost_source: "claude_cli_unreported_transport_lower_bound",
      provider_billing_verified: false,
    },
  }
}

function armStop<
  A extends string,
  Outcome extends ExternalVerifierOutcome | FinalVerifierEvidenceOutcome,
>(
  arm: A,
  reason: "budget" | "partial",
  cause: EarlyStopCause,
  limitation: string,
  partialOutcomes: readonly Outcome[] = [],
): Readonly<{
  kind: "stopped"
  arm: A
  reason: "budget" | "partial"
  cause: EarlyStopCause
  limitation: string
  partialOutcomes: readonly Outcome[]
}> {
  return {
    kind: "stopped" as const,
    arm,
    reason,
    cause,
    limitation,
    partialOutcomes,
  }
}

function runnerUnavailableStop<A extends string>(arm: A) {
  return armStop<A, never>(arm, "partial", "runner_unavailable", RUNNER_UNAVAILABLE_LIMITATION)
}

/** Ends the arm, and so the run, at an attempt whose CLI cannot serve any later case. */
function runnerStop<A extends string>(
  arm: A,
  report: Parameters<typeof runnerStopLimitation>[0],
): EmptyArmStop<A> {
  return armStop<A, never>(arm, "partial", "runner_stop", runnerStopLimitation(report))
}

function plannedPiModel(runner: AnyArmExecutionInput["runner"]): SelectedModel | undefined {
  if (
    !isPiRunnerProfile(runner.profile) ||
    !("provider" in runner) ||
    runner.provider === undefined ||
    !("model" in runner)
  )
    return undefined
  return { provider: runner.provider, model: runner.model }
}

function safeSelectedModel(model: SelectedModel): SelectedModel {
  return {
    provider: normalizeSafeIdentifier(model.provider),
    model: normalizeSafeIdentifier(model.model),
  }
}

/** Ends a price-declared Pi run when the harness selects another model or provider than the plan's. */
function selectedModelStop<A extends string>(
  arm: A,
  runner: AnyArmExecutionInput["runner"],
  record: SelectedModelRecord | undefined,
): EmptyArmStop<A> | undefined {
  if (record === undefined || !stopsOnSelectedModelChange(runner)) return undefined
  const rawPlan = plannedPiModel(runner)
  if (rawPlan === undefined) return undefined
  const safePlan = safeSelectedModel(rawPlan)
  if (!recordHasOtherSelectedModel(safePlan, record)) return undefined
  return armStop<A, never>(
    arm,
    "partial",
    "selected_model_changed",
    selectedModelChangedLimitation(safePlan, recordOtherSelectedModels(safePlan, record)),
  )
}

function partialRunnerOutcomes<A extends string, P extends number>(
  input: ArmExecutionInput<A, P>,
  privateCases: readonly LocalPrivateCase[],
  runs: readonly CaseRun[],
): readonly ExternalVerifierOutcome[] {
  if (runs.length === 0) return []
  const trace = aggregateCaseTraces(runs.map((run) => run.trace))
  const traceDigest = calculateTraceDigest(trace)
  return runs.flatMap((run, index) => {
    if (run.disposition === "completed" && run.answer !== undefined) return []
    const privateCase = privateCases[index]
    if (privateCase === undefined) throw new LocalDockerStageError("RUN_RESULT_MISSING")
    return [
      finalizeArmUnit(
        createArmPendingVerifierOutcome(input, privateCase, traceDigest),
        runnerFailureTerminal(run),
      ).outcome,
    ]
  })
}

function partialFinalRunnerOutcomes<A extends string, P extends number>(
  input: FinalArmExecutionInput<A, P>,
  privateCases: readonly LocalPrivateCase[],
  runs: readonly CaseRun[],
): readonly FinalVerifierEvidenceOutcome[] {
  if (runs.length === 0) return []
  const trace = aggregateCaseTraces(runs.map((run) => run.trace))
  const traceDigest = calculateTraceDigest(trace)
  return runs.flatMap((run, index) => {
    if (run.disposition === "completed" && run.answer !== undefined) return []
    const privateCase = privateCases[index]
    if (privateCase === undefined) throw new LocalDockerStageError("RUN_RESULT_MISSING")
    const finalized = finalizeFinalArmUnit(
      createFinalArmPendingVerifierExpected(input, privateCase, traceDigest),
      runnerFailureTerminal(run),
    )
    return [
      projectFinalVerifierEvidenceOutcome(
        input.finalMaterial.context,
        input.arm,
        traceDigest,
        finalized.outcome,
      ),
    ]
  })
}

function runnerFailureTerminal(
  run: CaseRun,
): Extract<ArmUnitTerminal, { kind: "runner_failure" | "runner_answer_failure" }> {
  if (run.disposition === "completed") throw new LocalDockerStageError("RUN_RESULT_MISSING")
  if (run.disposition === "agent_answer") {
    if (run.detail === undefined) throw new LocalDockerStageError("RUN_RESULT_MISSING")
    return { kind: "runner_answer_failure", detail: run.detail }
  }
  return {
    kind: "runner_failure",
    disposition: run.disposition,
  }
}

function requiredPrivateCase(
  privateCases: readonly LocalPrivateCase[],
  index: number,
): LocalPrivateCase {
  const privateCase = privateCases[index]
  if (privateCase === undefined) throw new LocalDockerStageError("RUN_RESULT_MISSING")
  return privateCase
}

function expectedPublicIdentityFor<A extends string, P extends number>(
  input: ArmExecutionInput<A, P>,
  expected: ExternalVerifierOutcome & Readonly<{ verifier_runtime_digest: string }>,
): ArmExpectedPublicIdentity<A, P> {
  return {
    runId: expected.run_id,
    logicalStage: input.identity.logicalStage,
    arm: input.arm,
    armPosition: input.armPosition,
    caseId: expected.case_id,
    configDigest: expected.config_hash,
    harness: input.identity.harness,
    traceDigest: expected.trace_digest,
    verifier: {
      verifierId: expected.verifier.verifier_id,
      verifierDigest: expected.verifier.verifier_digest,
      verifierRuntimeDigest: expected.verifier_runtime_digest,
    },
    evalsetDigest: expected.evalset_digest,
    splitPolicyDigest: expected.split_policy_digest,
    assignmentDigest: expected.assignment_digest,
  }
}

function assertNever(value: never): never {
  throw new TypeError(`Unexpected arm backend: ${JSON.stringify(value)}`)
}
