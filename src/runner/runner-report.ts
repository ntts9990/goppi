import { z } from "zod"
import { normalizeSafeIdentifier } from "../binding/safe-identifier.js"
import { ClaudeCodeVersionSchema } from "./claude-code-native-versions.js"

/**
 * Why no later case of the run can give a usable result: the installed CLI is not the tested one,
 * or the provider refuses the key, the account or the model. A run ends at the first attempt that shows one, so the remaining
 * cases start no process.
 */
export const RUNNER_STOPS = [
  "cli_version_changed",
  "authentication_changed",
  "api_key_refused",
  "workspace_required",
  "billing_refused",
  "model_not_found",
  "tools_changed",
  "model_changed",
  "output_changed",
  "bubblewrap_required",
  "cli_failed",
] as const
export type RunnerStop = (typeof RUNNER_STOPS)[number]

const RUNNER_STOP_REASONS: Readonly<Record<RunnerStop, string>> = {
  cli_version_changed: "Claude Code ran with another version than the one this plan names",
  authentication_changed: "Claude Code did not sign in with the API key that Goppi gave it",
  api_key_refused: "The provider refused the API key that Goppi gave to Claude Code",
  workspace_required:
    "The provider refused the API key because the key is not limited to one workspace",
  billing_refused: "The provider refused the request because of the billing of the account",
  model_not_found:
    "The provider answered that it did not find the model of this plan, or the address of the request",
  tools_changed: "Claude Code offered other tools than the one output tool Goppi expects",
  model_changed: "Claude Code answered with another model name than the one this plan names",
  output_changed: "Claude Code did not print the output format Goppi expects",
  bubblewrap_required:
    "Claude Code did not start, because it needs bubblewrap and did not find it on this computer",
  cli_failed: "Claude Code ended with an error before it printed a result",
}

/**
 * The error kinds that Goppi keeps. The documented kinds of a message or a retry, the three that the
 * tested versions add to a result, the documented ways a run ends early, and the two that Goppi
 * itself finds: an error without a name directly after a part of an answer, and a run that ended
 * without any output token. A kind that is not listed is kept as
 * `unknown`, so no text of the CLI or the provider reaches a record.
 *
 * Reference: https://code.claude.com/docs/en/agent-sdk/typescript#sdkassistantmessage
 */
export const RUNNER_ERROR_KINDS = [
  "no_credential",
  "request_forbidden",
  "authentication_failed",
  "oauth_org_not_allowed",
  "account_on_hold",
  "billing_error",
  "rate_limit",
  "overloaded",
  "invalid_request",
  "model_not_found",
  "server_error",
  "max_output_tokens",
  "cloud_credential_error",
  "error_max_turns",
  "error_max_budget_usd",
  "error_max_structured_output_retries",
  "error_during_execution",
  "unexpected_response",
  "error_after_answer_start",
  "output_tokens_missing",
  "unknown",
] as const
const RunnerErrorKindSchema = z.enum(RUNNER_ERROR_KINDS)
export type RunnerErrorKind = z.infer<typeof RunnerErrorKindSchema>
export const HttpErrorStatusSchema = z.number().int().min(400).max(599)

/** The listed kind of a CLI error field that is present. */
export function runnerErrorKind(value: unknown): RunnerErrorKind | undefined {
  if (value === undefined || value === null) return undefined
  const parsed = RunnerErrorKindSchema.safeParse(value)
  return parsed.success ? parsed.data : "unknown"
}

/**
 * What a runner process said about itself, kept with the attempt. It holds the CLI version, how the
 * CLI signed in, the kind and HTTP status of the error that ended it or the exit code or signal of a
 * crash, and a fixed stop reason, never the CLI's own sentences. Optional and never defaulted
 * wherever it is stored: records sealed before it existed omit the key.
 */
export const RunnerReportSchema = z
  .object({
    cli_version: ClaudeCodeVersionSchema.optional(),
    authentication: z.literal("api_key").optional(),
    error: RunnerErrorKindSchema.optional(),
    http_status: HttpErrorStatusSchema.optional(),
    /** How the process ended when it failed and named no error: one of the two. */
    exit_code: z.number().int().min(1).max(255).optional(),
    exit_signal: z
      .string()
      .regex(/^SIG[A-Z0-9]{1,12}$/)
      .optional(),
    /**
     * The attempt is a failure of the agent because the CLI itself said so: the model used up a
     * limit of the case, or it ended without an answer.
     */
    agent_failure: z.enum(["agent_budget", "no_answer"]).optional(),
    stop: z.enum(RUNNER_STOPS).optional(),
    /**
     * The model name of the answer that ended the run with `model_changed`. It is `redacted` when it
     * is not a safe identifier, and absent when the answer has no name.
     */
    answer_model: z
      .string()
      .refine((name) => normalizeSafeIdentifier(name) === name)
      .optional(),
  })
  .strict()
  .refine((report) => report.answer_model === undefined || report.stop === "model_changed", {
    message: "only an answer of another model keeps its model name",
    path: ["answer_model"],
  })
  .refine((report) => report.agent_failure === undefined || report.stop === undefined, {
    message: "an attempt that stops the run is not a failure of the agent",
    path: ["agent_failure"],
  })
  .readonly()
export type RunnerReport = z.infer<typeof RunnerReportSchema>

/** How the sealed stop record of a runner stop ends. Records since 0.0.6 carry these exact words. */
export const RUNNER_STOP_LIMITATION_END = "; no later case started."

/** One sentence for the sealed stop record and the operator. */
export function runnerStopLimitation(
  report: RunnerReport & Readonly<{ stop: RunnerStop }>,
): string {
  return `${runnerStopReason(report)}${RUNNER_STOP_LIMITATION_END}`
}

export function runnerStopReason(report: RunnerReport & Readonly<{ stop: RunnerStop }>): string {
  if (report.stop === "model_changed") {
    if (report.answer_model === undefined)
      return "The answer of Claude Code has no model name, so Goppi cannot compare it with the model this plan names"
    return `${RUNNER_STOP_REASONS.model_changed} (the answer has ${answerModelText(report.answer_model)})`
  }
  const named =
    report.stop === "api_key_refused" ||
    report.stop === "workspace_required" ||
    report.stop === "billing_refused" ||
    report.stop === "model_not_found" ||
    report.stop === "cli_failed"
  const detail = named
    ? runnerErrors([report])[0]
    : report.cli_version === undefined
      ? undefined
      : `observed ${report.cli_version}`
  return `${RUNNER_STOP_REASONS[report.stop]}${detail === undefined ? "" : ` (${detail})`}`
}

/** The name that a provider wrote is shown only when it is a safe identifier. */
function answerModelText(name: string): string {
  return name === "redacted" ? "a name that Goppi does not show" : `the name ${name}`
}

/** The different errors that ended the attempts of a run: `rate_limit, HTTP 429` or `exit code 1`. */
export function runnerErrors(reports: readonly (RunnerReport | undefined)[]): readonly string[] {
  const errors = reports.flatMap((report) => {
    const parts = [
      ...(report?.error === undefined ? [] : [report.error]),
      ...(report?.http_status === undefined ? [] : [`HTTP ${report.http_status}`]),
      ...(report?.exit_code === undefined ? [] : [`exit code ${report.exit_code}`]),
      ...(report?.exit_signal === undefined ? [] : [`signal ${report.exit_signal}`]),
    ]
    return parts.length === 0 ? [] : [parts.join(", ")]
  })
  return [...new Set(errors)]
}

/**
 * Lines about the attempts that ended with an error or without an answer and did not stop the run.
 * `replayed` holds the reports of the attempts that a resumed run counts as missing. A failure of
 * the agent in one of them is not counted, so it must not read like one that is.
 */
export function runnerErrorLines(
  reports: readonly (RunnerReport | undefined)[],
  replayed: readonly (RunnerReport | undefined)[] = [],
): readonly string[] {
  const limited = reports.filter((report) => report?.agent_failure === "agent_budget")
  const unanswered = reports.filter((report) => report?.agent_failure === "no_answer")
  const uncounted = replayed.filter((report) => report?.agent_failure !== undefined)
  const all = [...reports, ...replayed]
  const silent = all.filter((report) => report?.error === "output_tokens_missing")
  const failed = all.filter(
    (report) =>
      !stopsRun(report) &&
      report?.agent_failure === undefined &&
      report?.error !== "output_tokens_missing" &&
      runnerErrors([report]).length > 0,
  )
  const causes = runnerErrors(unanswered).join("; ")
  const lines: string[] = []
  if (limited.length > 0)
    lines.push(
      `The model used up a limit of the case in ${attempts(limited)} (${runnerErrors(limited).join("; ")}). Each one counts as a failure of the agent.${turnLimitAdvice(limited)}`,
    )
  if (unanswered.length > 0)
    lines.push(
      `The model gave no answer that the output tool accepts in ${attempts(unanswered)}${causes === "" ? "" : ` (${causes})`}. Each one counts as a failure of the agent.`,
    )
  if (uncounted.length > 0) {
    const errors = runnerErrors(uncounted).join("; ")
    lines.push(
      `In ${attempts(uncounted)} from before the interruption, the model used up a limit of the case or gave no answer${errors === "" ? "" : ` (${errors})`}. This run counts ${uncounted.length === 1 ? "it as missing, not as a failure" : "them as missing, not as failures"} of the agent.${turnLimitAdvice(uncounted)}`,
    )
  }
  if (silent.length > 0)
    lines.push(
      `Claude Code reported no output token in ${attempts(silent)} (output_tokens_missing), so it is not known whether a model answered. Such a case is missing. It is not a failure of the agent.`,
    )
  if (failed.length > 0)
    lines.push(
      `Claude Code reported an error in ${attempts(failed)} (${runnerErrors(failed).join("; ")}). Goppi does not start such a case again. A case that an error of the provider ended is missing. It is not a failure of the agent.${errorNotes(failed)}`,
    )
  return lines
}

/** What a kind means when its name and the missing HTTP status do not tell enough. */
const ERROR_NOTES: Partial<Readonly<Record<RunnerErrorKind, string>>> = {
  error_after_answer_start:
    "The answer had started when the error came, and Claude Code named no kind and no HTTP status for it. The provider can end an answer in this way, for example for a request that it does not accept.",
  unexpected_response:
    "Claude Code could not read the reply of the provider. Check whether a proxy or a gateway on the way to the provider changes the replies.",
}

function errorNotes(reports: readonly (RunnerReport | undefined)[]): string {
  const kinds = new Set(reports.map((report) => report?.error))
  const rejected = reports.some(
    (report) => report?.error === "unknown" && report.http_status === 400,
  )
  const notes = [...kinds]
    .flatMap((kind) => {
      const note = kind === undefined ? undefined : ERROR_NOTES[kind]
      return note === undefined ? [] : [` ${kind}: ${note}`]
    })
    .join("")
  return rejected
    ? `${notes} HTTP 400: The provider did not accept the request. Claude Code named no kind for this error.`
    : notes
}

function turnLimitAdvice(reports: readonly (RunnerReport | undefined)[]): string {
  return reports.some((report) => report?.error === "error_max_turns")
    ? " If the model needs more answers, increase max_steps of the cases in a new evaluation set."
    : ""
}

function attempts(reports: readonly unknown[]): string {
  return `${reports.length} ${reports.length === 1 ? "attempt" : "attempts"}`
}

/** The CLI that every counted attempt of a run named, when any attempt named one. */
export function runCli(
  reports: readonly (RunnerReport | undefined)[],
): Readonly<{ version: string; authentication?: "api_key" }> | undefined {
  for (const report of reports)
    if (report?.cli_version !== undefined && report.stop !== "cli_version_changed")
      return {
        version: report.cli_version,
        ...(report.authentication === undefined ? {} : { authentication: report.authentication }),
      }
  return undefined
}

/** One line for the operator, shared by every view of a run. */
export function runCliLine(
  cli: Readonly<{ version: string; authentication?: "api_key" | undefined }>,
): string {
  return `Claude Code version: ${cli.version}${cli.authentication === "api_key" ? "; signed in with an API key" : ""}`
}

export function stopsRun(
  report: RunnerReport | undefined,
): report is RunnerReport & Readonly<{ stop: RunnerStop }> {
  return report?.stop !== undefined
}

/** Whether an attempt that ended by itself gave an answer, or a failure of the agent that counts. */
export function reportsOutcome(report: RunnerReport): boolean {
  if (stopsRun(report)) return false
  return report.agent_failure !== undefined || runnerErrors([report]).length === 0
}

/**
 * Whether the reports of one run can belong together. Every attempt of a run, on both sides of a
 * comparison, uses one CLI version. Only the attempt that stopped the run for that reason may name
 * another.
 */
export function usesOneCliVersion(reports: readonly (RunnerReport | undefined)[]): boolean {
  const versions = new Set<string>()
  for (const report of reports)
    if (report?.cli_version !== undefined && report.stop !== "cli_version_changed")
      versions.add(report.cli_version)
  return versions.size <= 1
}
