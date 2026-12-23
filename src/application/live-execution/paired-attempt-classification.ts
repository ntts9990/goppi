import type { RunnerAnswerDetail } from "../../binding/outcome-detail.js"
import type {
  AgentRunnerCapture,
  AgentRunnerOutputRejection,
  AgentRunnerResult,
  AgentRunnerTransportFailure,
} from "../../runner/agent-runner.js"
import type { TransportAttemptCost } from "./arm-execution-contracts.js"
import type { LocalExecutionObservation, LocalProcessReceipt } from "./execution-port.js"

export type AttemptFailure =
  | Readonly<{
      disposition: "infra" | "agent_timeout" | "agent_budget"
      controllerCause?: "agent_budget"
      processCause?: "candidate_code_oom" | "runner_reported_end"
      /** Only on `infra`: the reader's account of the stdout it refused, when it refused one. */
      rejection?: AgentRunnerOutputRejection
    }>
  | Readonly<{ disposition: "agent_transport"; transport: AgentRunnerTransportFailure }>
  | Readonly<{
      disposition: "agent_answer"
      detail: RunnerAnswerDetail
      processCause?: "runner_reported_end"
    }>

type CapturedRunner = AgentRunnerCapture
type ObservedExecution = Pick<
  Extract<LocalExecutionObservation, { kind: "observed" }>,
  "process" | "receipt"
>
type FailedRunnerParse = Exclude<AgentRunnerResult, { readonly disposition: "completed" }>

export function unknownTransportCost(transport: AgentRunnerTransportFailure): TransportAttemptCost {
  return {
    kind: "transport_error",
    provider_error: transport.providerError,
    completed_assistant_messages: transport.completedAssistantMessages,
    lower_bound: {
      input_tokens: 0,
      output_tokens: 0,
      total_tokens: 0,
      pi_reported_cost_usd: 0,
    },
  }
}

export function processDisposition(
  execution: ObservedExecution,
  controllerCause?: "agent_budget",
): "completed" | "infra" | "agent_timeout" | "agent_budget" {
  if (execution.receipt.termination_reason === "timeout") return "agent_timeout"
  if (
    execution.receipt.termination_reason === "output_limit" ||
    (execution.receipt.termination_reason === "aborted" && controllerCause === "agent_budget")
  ) {
    return "agent_budget"
  }
  if (execution.process.kind === "completed" && execution.process.exitCode === 0) return "completed"
  return "infra"
}

export function receiptDisposition(
  receipt: LocalProcessReceipt,
): "infra" | "agent_timeout" | "agent_budget" {
  if (receipt.termination_reason === "timeout") return "agent_timeout"
  if (receipt.termination_reason === "output_limit") return "agent_budget"
  return "infra"
}

/**
 * The Linux numbers of the signals a synchronous fault of the code raises: SIGILL, SIGTRAP,
 * SIGABRT, SIGBUS, SIGFPE, SIGSEGV and SIGSYS. A container reports a process a signal ended as the
 * exit status 128 + n, and its runner is the container's PID 1, which the kernel shields from
 * every signal but SIGKILL that it has no handler for, from outside the container or from itself
 * (pid_namespaces(7), kernel/signal.c). Only a fault of its own code, which the kernel forces, or
 * the instruction `abort()` falls back to once its own SIGABRT is dropped, ends it with one of
 * these statuses; V8 aborts the same way when its heap is exhausted.
 */
const LINUX_FAULT_SIGNAL_NUMBERS: ReadonlySet<number> = new Set([4, 5, 6, 7, 8, 11, 31])
/** Linux signal numbers end at 64, so a container's exit status of 129 to 192 may be a signal's. */
const LINUX_SIGNAL_MAX = 64

/**
 * Whether a fixed program's receipt shows an end the candidate's code itself chose or raised once
 * it had started. Natively that is only a non-zero exit: the runner shares its user with goppi and
 * with the other arm, so any signal, a fault's included, may have been sent from outside. In a
 * container it is also a fault status; a status any other signal may explain, 137 for SIGKILL
 * above all, is not counted, and neither is an end whose cause goppi does not know.
 */
export function candidateCodeFailureReceipt(
  receipt: LocalProcessReceipt,
  operation: string,
): boolean {
  if (operation !== "conformance" || !receipt.output_available) return false
  if (
    receipt.schema === "goppi.native_process_receipt.v1" ||
    receipt.schema === "goppi.native_process_receipt.v2"
  )
    return receipt.termination_reason === "completed" && receipt.exit_code !== 0
  const code = receipt.exit_code
  if (receipt.termination_reason !== "completed" || code === null || code === 0) return false
  const signal = code - 128
  return signal < 1 || signal > LINUX_SIGNAL_MAX || LINUX_FAULT_SIGNAL_NUMBERS.has(signal)
}

export type FixedProgramFailure =
  | Readonly<{ disposition: "infra" | "agent_timeout" }>
  | Readonly<{ disposition: "agent_budget"; processCause?: "candidate_code_oom" }>
  | Readonly<{ disposition: "agent_answer"; detail: "candidate_code_failed" }>

/**
 * How the fixed conformance runner that did not settle with an answer failed (판-14). This does
 * not classify the isolated JSON producer, whose output-admission contract has its own classifier.
 * The caller says whether the candidate's code had started, which the marker the runner writes
 * first on stderr shows. A timeout or an output over the limit is the agent's either way, as before.
 * Before the marker every other end is goppi's own steps' and stays `infra`. After it the code that
 * ran is the candidate's: an end it chose or raised fails its answer, and Docker's OOM report,
 * against the plan's memory limit, is over the agent's budget. A kill whose cause goppi does not
 * know is not asserted to be the candidate's.
 */
export function fixedProgramFailure(
  receipt: LocalProcessReceipt,
  candidateCodeStarted: boolean,
  operation: string,
): FixedProgramFailure {
  if (receipt.termination_reason === "timeout") return { disposition: "agent_timeout" }
  if (receipt.termination_reason === "output_limit") return { disposition: "agent_budget" }
  if (operation !== "conformance" || !candidateCodeStarted) return { disposition: "infra" }
  if (receipt.termination_reason === "oom")
    return { disposition: "agent_budget", processCause: "candidate_code_oom" }
  return candidateCodeFailureReceipt(receipt, operation)
    ? { disposition: "agent_answer", detail: "candidate_code_failed" }
    : { disposition: "infra" }
}

export function endedOnItsOwn(receipt: LocalProcessReceipt, captured: CapturedRunner): boolean {
  return (
    captured.controllerCause === undefined &&
    !captured.malformed &&
    receipt.termination_reason === "completed"
  )
}

export function classifyParsedAttemptFailure(
  input: Readonly<{
    parsed: FailedRunnerParse
    receipt: LocalProcessReceipt
    captured: CapturedRunner
  }>,
): Readonly<{
  failure: AttemptFailure
  transport?: AgentRunnerTransportFailure
}> {
  const settled = endedOnItsOwn(input.receipt, input.captured)
  if (input.parsed.disposition === "agent_transport" && settled) {
    return {
      failure: { disposition: "agent_transport", transport: input.parsed.transport },
      transport: input.parsed.transport,
    }
  }
  const reported = settled ? runnerReportedFailure(input.parsed) : undefined
  if (reported !== undefined) return { failure: reported }
  const answerDetail = runnerAnswerDetail(input.parsed, settled)
  if (answerDetail !== undefined) {
    return { failure: { disposition: "agent_answer", detail: answerDetail } }
  }
  const disposition = nonAnswerDisposition(input.parsed)
  return {
    failure: {
      disposition,
      ...(input.captured.controllerCause === undefined
        ? {}
        : { controllerCause: input.captured.controllerCause }),
      ...readerRejection(disposition, input.captured),
    },
  }
}

/**
 * The agent's failure that the runner named in a stream goppi read to its end. Claude Code exits
 * with 1 at such an end, so the exit code alone would make it `infra`.
 */
export function runnerReportedFailure(parsed: AgentRunnerResult): AttemptFailure | undefined {
  if (!("diagnostic" in parsed) || parsed.diagnostic?.kind !== "agent_end") return undefined
  if (parsed.disposition === "agent_budget")
    return { disposition: "agent_budget", processCause: "runner_reported_end" }
  return parsed.disposition === "no_answer"
    ? { disposition: "agent_answer", detail: "no_answer", processCause: "runner_reported_end" }
    : undefined
}

/** The reader's refusal of the stream, kept on an `infra` failure it explains. */
export function readerRejection(
  disposition: AttemptFailure["disposition"],
  captured: CapturedRunner,
): Readonly<{ rejection?: AgentRunnerOutputRejection }> {
  return disposition === "infra" && captured.rejection !== undefined
    ? { rejection: captured.rejection }
    : {}
}

function runnerAnswerDetail(
  parsed: FailedRunnerParse,
  settled: boolean,
): RunnerAnswerDetail | undefined {
  if (!settled) return undefined
  return parsed.disposition === "no_answer" || parsed.disposition === "answer_byte_limit"
    ? parsed.disposition
    : undefined
}

function nonAnswerDisposition(
  parsed: FailedRunnerParse,
): "infra" | "agent_timeout" | "agent_budget" {
  switch (parsed.disposition) {
    case "infra":
    case "agent_timeout":
    case "agent_budget":
      return parsed.disposition
    case "malformed":
    case "agent_transport":
    case "no_answer":
    case "answer_byte_limit":
      return "infra"
    default:
      return assertNever(parsed)
  }
}

function assertNever(value: never): never {
  throw new Error(`Unexpected parsed attempt failure: ${JSON.stringify(value)}`)
}
