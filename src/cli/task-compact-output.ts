import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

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
  const countsLine = `Cases: ${counts.cases}; passed: ${counts.passed}; failed: ${counts.failed}; unknown: ${counts.unknown}`
  const statusLine = (recordAvailable: boolean): string =>
    `${countsLine}${failureDetails(action, value, recordAvailable)}${signalState?.signal === null || signalState?.signal === undefined ? "" : `; interrupted ${signalState.signal}; execution_exit ${executionExitCode}`}`
  try {
    const path = await save(
      () =>
        `${JSON.stringify({ action, exit_code: exitCode(), execution_exit_code: executionExitCode, counts, reason: reason(), stdout, stderr: stderr + (signalState?.notices.join("") ?? ""), full_text: fullText })}\n`,
    )
    // After storage, fix the exit state before the final write. A signal inside that write changes nothing.
    if (signalState !== undefined) signalState.finalized = true
    const lines =
      reason() === null
        ? [`${action.toUpperCase()}: ${stateLabel(action, value)}`]
        : [`ERROR: ${printable(reason() ?? "output_invalid")}`]
    lines.push(statusLine(true))
    lines.push(`Record: ${printable(path)}`)
    const write = reason() === null ? context.stdout : context.stderr
    write(`${lines.join("\n")}\n`)
  } catch {
    if (signalState !== undefined) signalState.finalized = true
    const unavailable = statusLine(false)
    context.stderr(
      `${reason() === null ? "ERROR: output_record_failed" : `ERROR: ${printable(reason() ?? "output_invalid")}`}\n${unavailable}; command_exit ${exitCode()}${reason() === null ? `; result ${stateLabel(action, value, false)}` : ""}\nRecord: unavailable (output_record_failed)\n`,
    )
  }
  return exitCode()
}

export async function saveTaskOutputRecord(
  content: string | (() => string),
  existingDirectory?: string,
): Promise<string> {
  const directory = existingDirectory ?? (await mkdtemp(join(tmpdir(), "goppi-task-output-")))
  try {
    const path = join(directory, "record.json")
    const current = typeof content === "string" ? () => content : content
    let saved = current()
    await writeFile(path, saved, { encoding: "utf8", mode: 0o600, flag: "wx" })
    // Only one signal changes the final state. Rewrite before publishing the path if it arrived during I/O.
    for (let latest = current(); latest !== saved; latest = current()) {
      saved = latest
      await writeFile(path, saved, { encoding: "utf8", mode: 0o600, flag: "w" })
    }
    return path
  } catch (cause) {
    if (existingDirectory === undefined)
      await rm(directory, { recursive: true, force: true }).catch(() => undefined)
    throw cause
  }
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
    const refusals = data.refusals
    return (
      string(data.reason_code) ??
      (Array.isArray(refusals) ? string(refusals[0]) : null) ??
      string(data.executor_code) ??
      "evaluation_incomplete"
    )
  }
  return "run_incomplete"
}

function failureDetails(action: Action, value: unknown, recordAvailable: boolean): string {
  const error = record(record(value)?.error)
  const data = error ?? record(value)
  const remediation = string(error?.remediation)
  const nextAction = string(data?.next_action)
  const next = recordAvailable
    ? (nextAction ?? "inspect_record")
    : (nextAction ?? (remediation === null ? "preserve_evidence" : null))
  const guidance =
    next === null
      ? `; fix ${printable(remediation ?? "preserve evidence")}`
      : `; next ${printable(next)}`
  if (action !== "run") return recordAvailable ? "" : guidance
  const grant = string(data?.grant_consumption) ?? "unknown"
  const provider = string(record(data?.provider_contact)?.state) ?? "unknown"
  return `; grant ${printable(grant)}; provider ${printable(provider)}${guidance}`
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
