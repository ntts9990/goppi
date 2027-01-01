import { saveTaskOutputRecord } from "../application/assembly/task-output-record.js"
import {
  type TaskFailure,
  taskEvaluationReason,
  taskRemedy,
  taskRemedyLine,
} from "../application/assembly/task-world.js"
import { CliErrorV2Schema } from "../application/cli-error.js"
import type { TaskCliContext } from "./task.js"
import { printable } from "./try-output.js"

type Action = "run" | "evaluate" | "check"
type ExitCode = 0 | 3 | 130 | 143
type TerminalSignal = "SIGINT" | "SIGTERM"
type SignalState = {
  signal: TerminalSignal | null
  executing: boolean
  finalized: boolean
  notices: string[]
}
type Counts = Readonly<{ cases: number; passed: number; failed: number; unknown: number }>
type OutputRecord = Record<string, unknown> & {
  refusals?: unknown
  reason_code?: unknown
  executor_code?: unknown
  attempt?: unknown
  outcome?: unknown
  acceptance_test_count?: unknown
  acceptance_run?: unknown
  evaluation_attempt_id?: unknown
  readiness?: unknown
  workspace_integrity?: unknown
  next_action?: unknown
  grant_consumption?: unknown
  provider_contact?: unknown
  model_completion?: unknown
  q5?: unknown
  error?: unknown
  state?: unknown
  remediation?: unknown
}

/** Keep the complete machine result in a private file while the human view stays bounded. */
export async function compactTaskOutput(
  action: Action,
  context: TaskCliContext,
  execute: (capture: TaskCliContext) => Promise<ExitCode>,
  save: (content: () => string) => Promise<string> = saveTaskOutputRecord,
): Promise<ExitCode> {
  if (action === "check") return compactTaskOutputCore(action, context, execute, save)
  const source = context.signalSource ?? process
  const state: SignalState = { signal: null, executing: true, finalized: false, notices: [] }
  const receive = (signal: TerminalSignal) => {
    if (state.signal !== null || state.finalized) return
    state.signal = signal
    if (state.executing) return // The command's handler prints its immediate cleanup notice.
    const notice = `Saving the task record was interrupted by ${signal}. The command already finished; final output follows.\n`
    state.notices.push(notice)
    context.stderr(notice)
  }
  const interrupt = () => receive("SIGINT")
  const terminate = () => receive("SIGTERM")
  source.on("SIGINT", interrupt)
  source.on("SIGTERM", terminate)
  try {
    return await compactTaskOutputCore(action, context, execute, save, state)
  } finally {
    source.off("SIGINT", interrupt)
    source.off("SIGTERM", terminate)
  }
}

async function compactTaskOutputCore(
  action: Action,
  context: TaskCliContext,
  execute: (capture: TaskCliContext) => Promise<ExitCode>,
  save: (content: () => string) => Promise<string>,
  signalState?: SignalState,
): Promise<ExitCode> {
  let stdout = ""
  let stderr = ""
  let fullText: string | null = null
  let failureHint: string | null = null
  let providerError: string | null = null
  const executionExitCode = await execute({
    ...context,
    stdout: (text) => {
      stdout += text
    },
    stderr: (text) => {
      stderr += text
    },
    signalNotice: (text) => {
      stderr += text
      context.stderr(text)
    },
    fullText: (text) => {
      fullText = text
    },
    failureReason: (reason) => {
      failureHint = reason
    },
    providerError: (error) => {
      providerError = error
    },
  })
  if (signalState !== undefined) signalState.executing = false
  const raw = (stdout || stderr).trim().split("\n").at(-1) ?? ""
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    value = null
  }
  const counts = countResult(action, value, executionExitCode)
  const executionReason = failureReason(action, value, executionExitCode, failureHint)
  const exitCode = (): ExitCode =>
    signalState?.signal === "SIGINT"
      ? 130
      : signalState?.signal === "SIGTERM"
        ? 143
        : executionExitCode
  const reason = (): string | null =>
    executionReason ??
    (signalState?.signal === null || signalState?.signal === undefined
      ? null
      : `interrupted_${signalState.signal.toLowerCase()}`)
  const remedy = (code: string, recordUnavailable = false): string =>
    taskRemedy({ ...taskFailure(action, code, value), recordUnavailable })
  const recordedRemedy = (): string | null => {
    const code = reason()
    return code === null ? null : remedy(code)
  }
  const countsLine = `Cases: ${counts.cases}; passed: ${counts.passed}; failed: ${counts.failed}; unknown: ${counts.unknown}`
  const statusLine = (recordAvailable: boolean): string =>
    `${countsLine}${failureDetails(action, value, recordAvailable, providerError)}${signalState?.signal === null || signalState?.signal === undefined ? "" : `; interrupted ${signalState.signal}; execution_exit ${executionExitCode}`}`
  try {
    const shown = shownWithoutRecord(value, fullText)
    const saved =
      shown !== null
        ? shown
        : await save(
            () =>
              `${JSON.stringify({ action, exit_code: exitCode(), execution_exit_code: executionExitCode, counts, reason: reason(), remedy: recordedRemedy(), stdout, stderr: stderr + (signalState?.notices.join("") ?? ""), full_text: fullText })}\n`,
          )
    // After storage, fix the exit state before the final write. A signal inside that write changes nothing.
    if (signalState !== undefined) signalState.finalized = true
    const lines =
      reason() === null
        ? [`${action.toUpperCase()}: ${stateLabel(action, value)}`]
        : [`ERROR: ${printable(reason() ?? "output_invalid")}`]
    lines.push(statusLine(true))
    lines.push(`Record: ${printable(saved)}`)
    const fix = recordedRemedy()
    if (fix !== null) lines.push(taskRemedyLine(fix))
    const write = reason() === null ? context.stdout : context.stderr
    write(`${lines.join("\n")}\n`)
  } catch {
    if (signalState !== undefined) signalState.finalized = true
    const unavailable = statusLine(false)
    context.stderr(
      `${reason() === null ? "ERROR: output_record_failed" : `ERROR: ${printable(reason() ?? "output_invalid")}`}\n${unavailable}; command_exit ${exitCode()}${reason() === null ? `; result ${stateLabel(action, value, false)}` : ""}\nRecord: unavailable (output_record_failed)\n${taskRemedyLine(remedy(reason() ?? "output_record_failed", true))}\n`,
    )
  }
  return exitCode()
}

/**
 * What the `Record:` line says when a record would add nothing: an unknown task has no stored
 * result. The remedy line gives the hint; for run, the text's middle line about the grant stays.
 */
function shownWithoutRecord(value: unknown, fullText: string | null): string | null {
  const cliError = CliErrorV2Schema.safeParse(value)
  if (!cliError.success || cliError.data.error.code !== "task_not_found") return null
  return ["none.", ...(fullText?.split("\n").slice(1, -1) ?? [])].join(" ")
}

function record(value: unknown): OutputRecord | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as OutputRecord)
    : null
}

function string(value: unknown): string | null {
  return typeof value === "string" ? value : null
}

function failureReason(
  action: Action,
  value: unknown,
  exitCode: ExitCode,
  failureHint: string | null,
): string | null {
  const cliError = CliErrorV2Schema.safeParse(value)
  if (cliError.success) return cliError.data.error.code
  if (failureHint !== null) return failureHint
  if (exitCode === 130) return "interrupted_sigint"
  if (exitCode === 143) return "interrupted_sigterm"
  const data = record(value)
  if (data === null) return "output_invalid"
  if (action === "check") return null // A readable task can still have blocked readiness.
  if (exitCode === 0) return null
  if (action === "evaluate") {
    return taskEvaluationReason({
      refusal: Array.isArray(data.refusals) ? string(data.refusals[0]) : null,
      storedReason: string(data.reason_code),
      executorCode: string(data.executor_code),
    })
  }
  return "run_incomplete"
}

/** The facts of a result that choose its remedy; none of them is printed by that choice. */
function taskFailure(action: Action, code: string, value: unknown): TaskFailure {
  const error = CliErrorV2Schema.safeParse(value)
  if (error.success) {
    const { cause, next_action, grant_consumption, location, reported_repo_digests } =
      error.data.error
    return {
      action,
      code,
      refused: true,
      cause,
      nextAction: next_action,
      grantConsumption: grant_consumption,
      location,
      reportedImage: reported_repo_digests !== undefined,
    }
  }
  const data = record(value)
  const contact = record(data?.provider_contact)
  return {
    action,
    code,
    refused: false,
    nextAction: string(data?.next_action),
    outcome: string(record(data?.attempt)?.outcome),
    completionReason: string(record(data?.model_completion)?.["reason"]),
    contactReason:
      contact?.state === "contact_unknown_after_forward" ? string(contact["reason"]) : null,
    providerStatus: typeof contact?.["status"] === "number" ? contact["status"] : null,
    acceptanceRun: string(data?.acceptance_run),
  }
}

function failureDetails(
  action: Action,
  value: unknown,
  recordAvailable: boolean,
  providerError: string | null,
): string {
  const error = record(record(value)?.error)
  const data = error ?? record(value)
  // Without a record to inspect, an error that names no step leaves it to the remedy line.
  const next =
    string(data?.next_action) ??
    (recordAvailable ? "inspect_record" : error === null ? "preserve_evidence" : null)
  const guidance = next === null ? "" : `; next ${printable(next)}`
  if (action !== "run") return recordAvailable ? "" : guidance
  const grant = string(data?.grant_consumption) ?? "unknown"
  const provider = string(record(data?.provider_contact)?.state) ?? "unknown"
  return `; grant ${printable(grant)}; provider ${printable(provider)}${providerError === null ? "" : `; provider_error ${printable(providerError)}`}${guidance}`
}

function countResult(action: Action, value: unknown, exitCode: ExitCode): Counts {
  const data = record(value)
  if (data === null || CliErrorV2Schema.safeParse(value).success)
    return { cases: 0, passed: 0, failed: 0, unknown: 0 }
  if (action === "check") {
    const cases = typeof data.acceptance_test_count === "number" ? data.acceptance_test_count : 0
    return { cases, passed: 0, failed: 0, unknown: cases }
  }
  if (action === "run")
    return {
      cases: 1,
      passed: exitCode === 0 ? 1 : 0,
      failed: exitCode === 3 ? 1 : 0,
      unknown: exitCode === 3 ? 0 : exitCode === 0 ? 0 : 1,
    }
  const verdict = string(data.acceptance_run)
  const concluded = string(data.evaluation_attempt_id) !== null
  return {
    cases: concluded ? 1 : 0,
    passed: verdict === "observed_accept_local_unverified" ? 1 : 0,
    failed: verdict?.startsWith("observed_reject") ? 1 : 0,
    unknown:
      concluded &&
      verdict !== "observed_accept_local_unverified" &&
      !verdict?.startsWith("observed_reject")
        ? 1
        : 0,
  }
}

function stateLabel(action: Action, value: unknown, recordAvailable = true): string {
  const data = record(value)
  if (data === null) return "unknown"
  const next = `; next ${printable(string(data.next_action) ?? (recordAvailable ? "inspect_record" : "preserve_evidence"))}`
  if (action === "check")
    return `readiness ${printable(string(data.readiness) ?? "unknown")}; workspace ${printable(string(data.workspace_integrity) ?? "unknown")}${next}`
  if (action === "evaluate")
    return `verdict ${printable(string(data.acceptance_run) ?? "unknown")}; merge_authorized=false${next}`
  return `attempt ${printable(string(record(data.attempt)?.outcome) ?? "unknown")}; grant ${printable(string(data.grant_consumption) ?? "unknown")}; acceptance not established; cost not measured${next}`
}
