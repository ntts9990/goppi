import {
  type FinalizedVerifierOutcome,
  FinalizedVerifierOutcomeSchema,
} from "../../binding/final-verifier-evidence.js"
import {
  type AgentAnswerRejection,
  type RunnerAnswerDetail,
  UNRECOGNIZED_VERIFIER_REASON,
} from "../../binding/outcome-detail.js"
import type { ExternalVerifierOutcome } from "../../binding/types.js"
import { verifierReasonOutcome } from "../../measurement/planned-disposition.js"
import {
  type FinalVerifierExpectedV2,
  FinalVerifierExpectedV2Schema,
} from "../../verifier/final-expected.js"

type RunnerFailureDisposition = "infra" | "agent_timeout" | "agent_budget" | "agent_transport"
type ProducerFailureDisposition = "infra" | "agent_timeout" | "agent_budget"
type ProducerAttempt =
  | Readonly<{ kind: "not_started" }>
  | Readonly<{ kind: "attempted"; attemptId: string }>

export type ArmUnitTerminal =
  | Readonly<{
      kind: "runner_failure"
      disposition: RunnerFailureDisposition
    }>
  | Readonly<{ kind: "runner_answer_failure"; detail: RunnerAnswerDetail }>
  | Readonly<{
      kind: "producer_failure"
      disposition: ProducerFailureDisposition
      producer: Extract<ProducerAttempt, { kind: "attempted" }>
    }>
  | Readonly<{
      kind: "producer_answer_failure"
      detail: AgentAnswerRejection
      producer: Extract<ProducerAttempt, { kind: "not_started" }>
    }>
  | Readonly<{
      kind: "producer_answer_failure"
      detail: "candidate_output_invalid"
      producer: Extract<ProducerAttempt, { kind: "attempted" }>
    }>
  | Readonly<{ kind: "verifier_answer_overflow" }>
  | Readonly<{ kind: "verifier_process_failure" | "verifier_protocol_failure" }>
  | Readonly<{
      kind: "verifier_result"
      outcome: ExternalVerifierOutcome["outcome"]
    }>

export type FinalArmUnitTerminal = Exclude<
  ArmUnitTerminal,
  { kind: "producer_failure" | "producer_answer_failure" }
>

export type FinalizedArmUnit = Readonly<{
  outcome: ExternalVerifierOutcome
  parsedOutcome?: ExternalVerifierOutcome &
    Readonly<{
      outcome: Exclude<ExternalVerifierOutcome["outcome"], { kind: "scalar" }>
    }>
  /** Safe original verifier source for native evidence; may exist without the legacy callback. */
  safeSourceOutcome?: ExternalVerifierOutcome &
    Readonly<{
      outcome: Exclude<ExternalVerifierOutcome["outcome"], { kind: "scalar" }>
    }>
}>

type SafeSourceValue = Exclude<ExternalVerifierOutcome["outcome"], { kind: "scalar" }>

export type FinalizedTerminalValue = Readonly<{
  outcome: ExternalVerifierOutcome["outcome"]
  parsedSourceOutcome?: SafeSourceValue
  safeSourceOutcome?: SafeSourceValue
}>

export type FinalizedFinalArmUnit = Readonly<{
  outcome: FinalizedVerifierOutcome
  parsedSourceOutcome?: SafeSourceValue
  safeSourceOutcome?: SafeSourceValue
}>

type VerifierNotStarted = Readonly<{ kind: "not_started" }>
type AttemptedVerifier = Readonly<{ kind: "attempted" }>

export type ArmUnitTerminalLifecycle<Attempted extends AttemptedVerifier> =
  | Readonly<{
      terminalKind: "runner_failure" | "runner_answer_failure"
      answerSettlement: "absent"
      verifier: VerifierNotStarted
    }>
  | Readonly<{
      terminalKind: "producer_failure"
      answerSettlement: "present"
      producer: Extract<ProducerAttempt, { kind: "attempted" }>
      verifier: VerifierNotStarted
    }>
  | Readonly<{
      terminalKind: "producer_answer_failure"
      answerSettlement: "present"
      producer: ProducerAttempt
      verifier: VerifierNotStarted
    }>
  | Readonly<{
      terminalKind: "verifier_answer_overflow"
      answerSettlement: "present"
      verifier: VerifierNotStarted
    }>
  | Readonly<{
      terminalKind: "verifier_process_failure" | "verifier_protocol_failure"
      answerSettlement: "present"
      verifier: Attempted
    }>
  | Readonly<{
      terminalKind: "verifier_result"
      answerSettlement: "present"
      verifier: Attempted
    }>

/** Resolves the closed runner-answer/verifier-attempt lifecycle correlation for one terminal. */
export function resolveArmUnitTerminalLifecycle<Attempted extends AttemptedVerifier>(
  terminal: ArmUnitTerminal,
  answerSettled: boolean,
  verifier: VerifierNotStarted | Attempted,
): ArmUnitTerminalLifecycle<Attempted> | undefined {
  switch (terminal.kind) {
    case "runner_failure":
    case "runner_answer_failure":
      if (answerSettled || verifier.kind !== "not_started") return undefined
      return {
        terminalKind: terminal.kind,
        answerSettlement: "absent",
        verifier,
      }
    case "producer_failure":
      if (!answerSettled || verifier.kind !== "not_started") return undefined
      return {
        terminalKind: terminal.kind,
        answerSettlement: "present",
        producer: terminal.producer,
        verifier,
      }
    case "producer_answer_failure":
      if (!answerSettled || verifier.kind !== "not_started") return undefined
      return {
        terminalKind: terminal.kind,
        answerSettlement: "present",
        producer: terminal.producer,
        verifier,
      }
    case "verifier_answer_overflow":
      if (!answerSettled || verifier.kind !== "not_started") return undefined
      return {
        terminalKind: terminal.kind,
        answerSettlement: "present",
        verifier,
      }
    case "verifier_process_failure":
    case "verifier_protocol_failure":
    case "verifier_result":
      if (!answerSettled || verifier.kind !== "attempted") return undefined
      return {
        terminalKind: terminal.kind,
        answerSettlement: "present",
        verifier,
      }
    default:
      return assertNever(terminal)
  }
}

/**
 * Projects one terminal runner/verifier fact into the public per-case outcome. The caller keeps
 * execution ordering and persistence ownership; this function owns only the deterministic,
 * sanitized terminal mapping.
 */
export function finalizeArmUnit(
  expected: ExternalVerifierOutcome,
  terminal: ArmUnitTerminal,
): FinalizedArmUnit {
  const finalized = finalizeArmUnitValue(terminal)
  return {
    outcome: { ...expected, outcome: finalized.outcome },
    ...(finalized.parsedSourceOutcome === undefined
      ? {}
      : { parsedOutcome: { ...expected, outcome: finalized.parsedSourceOutcome } }),
    ...(finalized.safeSourceOutcome === undefined
      ? {}
      : { safeSourceOutcome: { ...expected, outcome: finalized.safeSourceOutcome } }),
  }
}

/** Attaches the shared terminal meaning to a final-only identity, with no development fields. */
export function finalizeFinalArmUnit(
  expectedInput: FinalVerifierExpectedV2,
  terminal: FinalArmUnitTerminal,
): FinalizedFinalArmUnit {
  const expected = FinalVerifierExpectedV2Schema.parse(expectedInput)
  const finalized = finalizeArmUnitValue(terminal)
  if (finalized.outcome.kind === "scalar") throw new TypeError("FINAL_VERIFIER_SCALAR_UNSUPPORTED")
  const { verifier_runtime_digest: _runtimeDigest, ...withoutRuntime } = expected
  return {
    outcome: FinalizedVerifierOutcomeSchema.parse({
      ...withoutRuntime,
      outcome: finalized.outcome,
    }),
    ...(finalized.parsedSourceOutcome === undefined
      ? {}
      : { parsedSourceOutcome: finalized.parsedSourceOutcome }),
    ...(finalized.safeSourceOutcome === undefined
      ? {}
      : { safeSourceOutcome: finalized.safeSourceOutcome }),
  }
}

/** The same sanitized terminal meaning can be attached to development or final evidence. */
export function finalizeArmUnitValue(terminal: ArmUnitTerminal): FinalizedTerminalValue {
  switch (terminal.kind) {
    case "runner_failure":
      return {
        outcome: { kind: "unknown", reason: terminal.disposition },
      }
    case "runner_answer_failure":
      return {
        outcome: { kind: "unknown", reason: "agent_answer", detail: terminal.detail },
      }
    case "producer_failure":
      return {
        outcome: { kind: "unknown", reason: terminal.disposition },
      }
    case "producer_answer_failure":
      return {
        outcome: { kind: "unknown", reason: "agent_answer", detail: terminal.detail },
      }
    case "verifier_answer_overflow":
      return {
        outcome: { kind: "unknown", reason: "agent_answer", detail: "answer_byte_limit" },
      }
    case "verifier_process_failure":
    case "verifier_protocol_failure":
      return {
        outcome: { kind: "unknown", reason: "verifier_infra" },
      }
    case "verifier_result":
      return finalizeVerifierResultValue(terminal.outcome)
    default:
      return assertNever(terminal)
  }
}

function finalizeVerifierResultValue(
  value: ExternalVerifierOutcome["outcome"],
): FinalizedTerminalValue {
  if (value.kind !== "unknown" && value.kind !== "indeterminate") {
    return value.kind === "binary"
      ? {
          outcome: value,
          parsedSourceOutcome: value,
          safeSourceOutcome: value,
        }
      : { outcome: value }
  }
  const routed = verifierReasonOutcome(value.reason)
  const safeSource =
    routed.reason === "agent_answer" || routed.detail !== UNRECOGNIZED_VERIFIER_REASON
  return {
    outcome: { kind: value.kind, reason: routed.reason, detail: routed.detail },
    ...(routed.reason === "agent_answer" ? { parsedSourceOutcome: value } : {}),
    ...(safeSource ? { safeSourceOutcome: value } : {}),
  }
}

function assertNever(value: never): never {
  void value
  throw new TypeError("unexpected arm unit terminal")
}
