/**
 * What `goppi try` prints: one `goppi.try_result.v1` JSON line, or a compact human receipt with
 * the approval's provenance and commands for the retained full report. Either way the result
 * carries the same authority as every other command — a human review is required and nothing is
 * authorized — and its `exit_code` is the process's.
 */

import { z } from "zod"
import type { ApplicationCommandResult } from "../application/command-contracts.js"
import {
  type ComparisonViewSchema,
  type CurrentLocalRunViewSchema,
  describeCheckedEosaRejection,
  type HumanLocalRunViewSchema,
} from "../application/command-presentation.js"
import {
  isDisruptedRunLimitation,
  missingResultCauses,
} from "../application/live-execution/run-view.js"
import { LocalAliasSchema } from "../contracts/local-alias.js"
import type { CommandRecord } from "./synthetic-example.js"
import { TRY_APPROVAL, TRY_DEFAULTS, type TryOptions } from "./try-options.js"
import type { Refusal } from "./try-refusal.js"

export type TryOutcome = Readonly<{
  approvedEvalset: Readonly<{ alias: string; draftDigest: string }>
  /** The seal command's own report of whether sealing contacted a model. */
  modelContacted: boolean
  report: ApplicationCommandResult
  /** The `gate` command result for v3 comparison runs (includes eosa check summary). */
  gate?: ApplicationCommandResult
  /** The final run view (v7 gate view for comparison runs, or v6 report view for policy-better). */
  view: RunView
}>

export type TryRefusalExitCode = 3 | 129 | 130 | 143

export type TryInvocation = Readonly<{
  executable: string
  entry: string
  documentation: string
}>

export type TryHumanFollowup = TryInvocation & Readonly<{ directory: string }>

const APPROVAL_STATEMENT =
  "This evalset approval was filled by goppi try for a generated synthetic fixture. It is not a human leakage review. Real evaluation sets require a human approval."

const AUTHORITY = {
  human_review: "required",
  merge_authorized: false,
  revert_authorized: false,
} as const

/**
 * A run with at least one complete pair exits 0 whatever it found; only `goppi gate` maps a run's
 * classification onto the exit code. A run without one does not get here: `goppi cycle` exits 3,
 * and so does goppi try, with `measuredNothingAdvice`. One whose view this version cannot read does
 * not get here either: `goppi cycle` and `goppi report` exit 3 for it. A stored run that is not a
 * clean completed run is still reported as one, but never silently: the result says so and how to
 * start a fresh one.
 */
export function renderTrySuccess(
  options: TryOptions,
  commands: readonly CommandRecord[],
  outcome: TryOutcome,
  /** Said when the run could not remove its directory lock. */
  lockLeft?: string,
  followup?: TryHumanFollowup,
): string {
  const warning = storedRunWarning(options, outcome.view, followup)
  if (options.format === "json") {
    return jsonLine({
      ...successResult(options, commands, outcome, warning, followup),
      ...(lockLeft === undefined ? {} : { lock_left: lockLeft }),
    })
  }
  const lines = closingLines(
    options,
    outcome.report,
    outcome.approvedEvalset,
    outcome.view,
    warning,
    followup,
  )
  return `${[...lines, ...(lockLeft === undefined ? [] : [`Warning: ${printable(lockLeft)}`])].join("\n")}\n`
}

const FinishedCycleSchema = z.object({
  data: z.object({ limitations: z.array(z.string()), next_action: z.string() }),
})

/** A finished cycle whose run view cannot be read. Its message says so. */
const CycleWithoutViewSchema = z.object({ data: z.object({ message: z.string() }) })

/**
 * What to do when the cycle finished without any complete pair. The run is stored, so the same goppi
 * try shows it again. This replaces the advice of `goppi cycle`, whose command works only inside the
 * directory.
 */
export function measuredNothingAdvice(options: TryOptions, cycle: unknown): string {
  const fresh = tryCommand({ ...options, alias: nextAlias(options.alias) })
  const run = FinishedCycleSchema.safeParse(cycle).data?.data
  const unreadable =
    run === undefined ? CycleWithoutViewSchema.safeParse(cycle).data?.data.message : undefined
  return [
    unreadable === undefined
      ? "No finished stage of the example has a case with an outcome on both sides, so goppi try counts the example as not finished."
      : `${unreadable} goppi try counts the example as not finished.`,
    ...(run === undefined ? [] : missingResultCauses(run)),
    `To run it again, use a new alias: ${fresh}. If the computer was busy, let the other work finish first. The same goppi try only shows the run stored as ${options.alias} again.`,
    `To see the cause: cd ${shellWord(options.directory)} && goppi run show --run ${options.alias} --include-attempts --human`,
  ].join(" ")
}

export function renderTryRefusal(
  options: TryOptions,
  commands: readonly CommandRecord[],
  refusal: Refusal,
  exitCode: TryRefusalExitCode,
): string {
  if (options.format === "json") {
    return jsonLine(refusedResult(options, commands, refusal, exitCode))
  }
  const at =
    refusal.failed_command === undefined
      ? ""
      : ` at \`goppi ${printable(refusal.failed_command.argv.join(" "))}\``
  return `goppi try: refused (${refusal.failure_code})${at}\nRemediation: ${printable(refusal.remediation)}\n`
}

/**
 * Characters that change how a terminal lays out the text around them: C0 and C1 controls, the
 * line and paragraph separators, and the bidirectional marks, embeddings, overrides and isolates.
 */
const LAYOUT_CHARACTER =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: these are the characters escaped.
  /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u

/**
 * Text the operator or the filesystem supplied (a `--dir` value, a file name in a remediation) is
 * shown with those characters escaped, so it cannot move the cursor, forge a line or reorder
 * what is printed around it.
 */
export function printable(text: string): string {
  return text.replace(
    new RegExp(LAYOUT_CHARACTER.source, "gu"),
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  )
}

type RunView = z.infer<typeof CurrentLocalRunViewSchema>
type V6RunView = z.infer<typeof HumanLocalRunViewSchema>
type V7RunView = z.infer<typeof ComparisonViewSchema>

type StoredRunWarning = Readonly<{
  problems: readonly string[]
  fresh_command: string
  remediation: string
}>

/**
 * The shipped scenarios each complete every unit in one pass, except `incomplete`, which is
 * built to leave one missing. A run resumed with stored attempts replayed as missing, one that
 * lost its runner or verifier, one with an agent run that failed before its answer was judged, one
 * incomplete in any other scenario, or an `incomplete` one with nothing missing is not what the
 * example produces, and because a later `goppi try` replays the alias rather than running it again,
 * it would otherwise be shown as the example's result every time.
 */
function storedRunWarning(
  options: TryOptions,
  view: RunView,
  followup: TryHumanFollowup | undefined,
): StoredRunWarning | undefined {
  const problems = runViewProblems(options, view)
  if (problems.length === 0) return undefined
  const freshOptions = { ...options, alias: nextAlias(options.alias) }
  const fresh =
    followup === undefined
      ? tryCommand(freshOptions)
      : tryCommand(
          freshOptions,
          shellWord(followup.directory),
          shellCommand([followup.executable, followup.entry, "try"]),
        )
  return {
    problems,
    fresh_command: fresh,
    remediation: `The run stored as ${options.alias} is not a clean completed run, and goppi try replays that stored run every time it runs here under ${options.alias}. To start a fresh run in the same directory, give it a new alias: ${fresh}. Or pass --dir <path> naming a new or empty directory.`,
  }
}

function runViewProblems(options: TryOptions, view: RunView): readonly string[] {
  if (view.schema === "goppi.local_run_view.v7") return comparisonViewProblems(options, view)
  const { classification, accounting, limitations } = view
  return [
    ...limitations.filter(isDisruptedRunLimitation),
    ...endpointFailureProblems(view),
    ...(options.scenario !== "incomplete" &&
    (classification === "incomplete" || accounting.missing > 0)
      ? [
          `The "${options.scenario}" scenario completes every unit, but this run is ${classification} with ${accounting.paired} paired / ${accounting.missing} missing.`,
        ]
      : []),
    ...(options.scenario === "incomplete" && accounting.missing === 0
      ? [
          `The "incomplete" scenario leaves one unit missing, but this run is ${classification} with ${accounting.paired} paired / 0 missing.`,
        ]
      : []),
  ]
}

function comparisonViewProblems(options: TryOptions, view: V7RunView): readonly string[] {
  const problems: string[] = []
  let timedOutBaseline = 0
  let timedOutCandidate = 0
  let otherStops = 0
  let blankTotal = 0
  for (const counts of [view.counts, view.other_stage_counts]) {
    if (!counts) continue
    timedOutBaseline += counts.slots.baseline.stopped.agent_timeout
    timedOutCandidate += counts.slots.candidate.stopped.agent_timeout
    for (const [key, value] of Object.entries(counts.slots.baseline.stopped)) {
      if (key !== "agent_timeout") otherStops += value
    }
    for (const [key, value] of Object.entries(counts.slots.candidate.stopped)) {
      if (key !== "agent_timeout") otherStops += value
    }
    for (const value of Object.values(counts.slots.baseline.blanks)) blankTotal += value
    for (const value of Object.values(counts.slots.candidate.blanks)) blankTotal += value
  }
  const timedOut = timedOutBaseline + timedOutCandidate
  if (timedOut > 0) {
    problems.push(
      `${agentRuns(timedOut)} did not end before the time limit (baseline ${timedOutBaseline}, candidate ${timedOutCandidate}). Goppi counts each such run as a wrong answer, so the result can be different from the usual result of the example. The agent of the example answers immediately, so it is possible that this computer stopped or was busy for a time.`,
    )
  }
  if (otherStops > 0) {
    problems.push(
      `${agentRuns(otherStops)} failed for a reason other than the time limit. Goppi counts each such run as a wrong answer, so the result can be different from the usual result of the example.`,
    )
  }
  const closedStage = view.stages.some((stage) => stage.execution_status === "closed")
  if (options.scenario !== "incomplete" && (closedStage || blankTotal > 0)) {
    problems.push(
      `The "${options.scenario}" scenario completes every unit, but this run has ${blankTotal} missing outcome(s)${closedStage ? " and a closed stage" : ""}.`,
    )
  }
  if (options.scenario === "incomplete" && blankTotal === 0 && !closedStage) {
    problems.push(
      `The "incomplete" scenario leaves one unit missing, but this run has 0 missing outcomes.`,
    )
  }
  return problems
}

/**
 * The agent runs that count as wrong answers although no answer was judged: the `endpoint failures`
 * of the report. They leave no unit missing, so without this a lower score shows no reason. Such a
 * failure is not always the time limit, so only the runs that the time limit stopped are called
 * that. The computer can be named as a possible cause because `goppi try` runs only the unchanged
 * example, whose agent computes one sum and ends.
 */
function endpointFailureProblems(view: V6RunView): readonly string[] {
  const timeLimit = view.limit_stops?.find(({ setting }) => setting === "workload_timeout_ms")
  const { baseline, candidate } = timeLimit ?? { baseline: 0, candidate: 0 }
  const timedOut = baseline + candidate
  // The view has this total only as a line of the report.
  const total = Number(/; endpoint failures: (\d+) \(/u.exec(view.markdown ?? "")?.[1] ?? 0)
  const others = total - timedOut
  return [
    ...(timedOut === 0
      ? []
      : [
          `${agentRuns(timedOut)} did not end before the time limit (baseline ${baseline}, candidate ${candidate}). Goppi counts each such run as a wrong answer, so the result can be different from the usual result of the example. The agent of the example answers immediately, so it is possible that this computer stopped or was busy for a time.`,
        ]),
    ...(others <= 0
      ? []
      : [
          `${agentRuns(others)} failed for a reason other than the time limit. Goppi counts each such run as a wrong answer, so the result can be different from the usual result of the example.`,
        ]),
  ]
}

function agentRuns(count: number): string {
  return `${count} agent run${count === 1 ? "" : "s"}`
}

/**
 * The words are the product's own — the classification, the observed change, the authority
 * fields — printed as they are, never mapped to a pass or a fail and never called an improvement.
 */
function closingLines(
  options: TryOptions,
  report: ApplicationCommandResult,
  approvedEvalset: TryOutcome["approvedEvalset"],
  view: RunView,
  warning: StoredRunWarning | undefined,
  followup: TryHumanFollowup | undefined,
): readonly string[] {
  const directory = followup?.directory ?? options.directory
  const documentation = followup?.documentation ?? TRY_DEFAULTS.documentation
  if (view.schema === "goppi.local_run_view.v7") {
    return comparisonClosingLines(
      options,
      report,
      approvedEvalset,
      view,
      warning,
      directory,
      documentation,
      followup,
    )
  }
  return [
    `Result: classification ${view.classification}; observed change ${view.observed_change}; ${view.accounting.paired} paired / ${view.accounting.missing} missing (synthetic example, not model or harness evidence)`,
    ...(warning === undefined
      ? []
      : [
          `Warning: ${printable(warning.remediation)}`,
          ...warning.problems.map((problem) => `  - ${problem}`),
        ]),
    `Authority: human_review ${report.human_review}; merge authorized ${report.merge_authorized}; revert authorized ${report.revert_authorized}`,
    `Approval: filled by goppi try (reviewer_id ${TRY_APPROVAL.reviewer_id}, decided_at ${TRY_APPROVAL.decided_at}) for a generated synthetic fixture. It is not a human leakage review; real evaluation sets require a human approval.`,
    `Approved synthetic evalset: alias ${printable(approvedEvalset.alias)}; draft digest ${approvedEvalset.draftDigest} (digest identifies the approved draft; alias is a convenience reference).`,
    "",
    `Next, from inside ${printable(directory)}:`,
    `  cd ${shellWord(directory)}`,
    ...followupCommands(options, followup).map((command) => `  ${command}`),
    "Gate exit codes: 0 screened/confirmed; 2 indeterminate/incomplete; 3 rejected; 4 improvement_observed (not confirmed).",
    ...(warning === undefined
      ? []
      : [`A fresh run instead of the stored one: ${printable(warning.fresh_command)}`]),
    `Documentation: ${shellWord(documentation)}`,
  ]
}

function comparisonClosingLines(
  options: TryOptions,
  report: ApplicationCommandResult,
  approvedEvalset: TryOutcome["approvedEvalset"],
  view: V7RunView,
  warning: StoredRunWarning | undefined,
  directory: string,
  documentation: string,
  followup: TryHumanFollowup | undefined,
): readonly string[] {
  const check = view.eosa_check
  const resultLine =
    check === undefined
      ? `Result: ${view.result}; gate ${view.gate.conclusion}; eosa not checked (synthetic example, not model or harness evidence)`
      : check.status === "checked"
        ? `Result: ${view.result}; gate ${view.gate.conclusion}; eosa checked (synthetic example, not model or harness evidence)`
        : `Result: ${view.result}; gate ${view.gate.conclusion}; eosa not checked (${check.cause}) (synthetic example, not model or harness evidence)`
  const detailLines: string[] = []
  if (check === undefined) {
    detailLines.push(`Reason: ${view.reason} (${view.stage}); eosa check did not run.`)
  } else if (check.status === "not_checked") {
    detailLines.push(`Reason: ${view.reason} (${view.stage}); eosa not checked: ${check.fix.en}`)
    if (check.executable !== null) detailLines.push(`Selected eosa: ${printable(check.executable)}`)
    if (check.detail !== null) detailLines.push(`Detail: ${printable(check.detail)}`)
  } else if (view.gate.conclusion === "human_review_required") {
    detailLines.push(
      `Reason: ${view.reason} (${view.stage}); eosa check passed and agreed with goppi.`,
    )
    detailLines.push(`Eosa JSON: ${printable(check.json_path)}`)
  } else {
    const rejection = describeCheckedEosaRejection(check)
    if (rejection.kind === "mismatch") {
      detailLines.push(`Reason: ${rejection.summary}.`)
    } else {
      detailLines.push(`Reason: ${view.reason} (${view.stage}); eosa check (${rejection.summary}).`)
    }
    detailLines.push(`Eosa JSON: ${printable(check.json_path)}`)
  }
  return [
    resultLine,
    ...detailLines,
    `Next: ${printable(view.next_action)}`,
    ...(warning === undefined
      ? []
      : [
          `Warning: ${printable(warning.remediation)}`,
          ...warning.problems.map((problem) => `  - ${problem}`),
        ]),
    `Authority: human_review ${report.human_review}; merge authorized ${report.merge_authorized}; revert authorized ${report.revert_authorized}`,
    `Approval: filled by goppi try (reviewer_id ${TRY_APPROVAL.reviewer_id}, decided_at ${TRY_APPROVAL.decided_at}) for a generated synthetic fixture. It is not a human leakage review; real evaluation sets require a human approval.`,
    `Approved synthetic evalset: alias ${printable(approvedEvalset.alias)}; draft digest ${approvedEvalset.draftDigest} (digest identifies the approved draft; alias is a convenience reference).`,
    "",
    `Next, from inside ${printable(directory)}:`,
    `  cd ${shellWord(directory)}`,
    ...followupCommands(options, followup).map((command) => `  ${command}`),
    "Gate exit codes: 3 rejected or not checked by eosa; 4 human_review_required (merge not authorized).",
    ...(warning === undefined
      ? []
      : [`A fresh run instead of the stored one: ${printable(warning.fresh_command)}`]),
    `Documentation: ${shellWord(documentation)}`,
  ]
}

function successResult(
  options: TryOptions,
  commands: readonly CommandRecord[],
  outcome: TryOutcome,
  warning: StoredRunWarning | undefined,
  followup: TryHumanFollowup | undefined,
) {
  const eosaCheck =
    outcome.view.schema === "goppi.local_run_view.v7" ? outcome.view.eosa_check : undefined
  return {
    ...resultHeader(options, "success", 0),
    model_contacted: outcome.modelContacted,
    approved_evalset: {
      alias: outcome.approvedEvalset.alias,
      draft_digest: outcome.approvedEvalset.draftDigest,
    },
    approval: {
      ...TRY_APPROVAL,
      filled_by: "goppi try",
      human_leakage_review: false,
      statement: APPROVAL_STATEMENT,
    },
    commands: commands.map(commandJson),
    report: outcome.report,
    ...(outcome.gate === undefined ? {} : { gate: outcome.gate }),
    ...(eosaCheck === undefined ? {} : { eosa_check: eosaCheck }),
    run_clean: warning === undefined,
    ...(warning === undefined ? {} : { run_warning: warning }),
    ...(followup === undefined ? {} : { next_command_working_directory: followup.directory }),
    next_commands: [
      ...followupCommands(options, followup),
      ...(warning === undefined ? [] : [warning.fresh_command]),
    ],
    documentation: followup?.documentation ?? TRY_DEFAULTS.documentation,
    ...AUTHORITY,
  }
}

function followupCommands(
  options: TryOptions,
  followup: TryHumanFollowup | undefined,
): readonly string[] {
  const prefix = followup === undefined ? ["goppi"] : [followup.executable, followup.entry]
  return [
    shellCommand([...prefix, "report", "--run", options.alias, "--human"]),
    shellCommand([...prefix, "gate", "--run", options.alias, "--human"]),
    shellCommand([...prefix, "run", "show", "--run", options.alias, "--human"]),
  ]
}

function refusedResult(
  options: TryOptions,
  commands: readonly CommandRecord[],
  refusal: Refusal,
  exitCode: TryRefusalExitCode,
) {
  return {
    ...resultHeader(options, "refused", exitCode),
    ...refusal,
    commands: commands.map(commandJson),
    ...AUTHORITY,
  }
}

function resultHeader(options: TryOptions, status: "success" | "refused", exitCode: number) {
  return {
    schema: "goppi.try_result.v1",
    status,
    backend: options.backend,
    exit_code: exitCode,
    directory: options.directory,
    scenario: options.scenario,
    run_alias: options.alias,
  }
}

/**
 * The `goppi try` command line for `options`, with every non-default flag, so it runs in the same
 * directory with the same scenario, alias and format. `directory` replaces the quoted directory,
 * for a placeholder such as `<new-directory>`.
 */
export function tryCommand(
  options: TryOptions,
  directory: string = shellWord(options.directory),
  command = "goppi try",
): string {
  return [
    command,
    ...(options.backend === "docker" ? ["--backend docker"] : []),
    `--dir ${directory}`,
    ...(options.scenario === TRY_DEFAULTS.scenario ? [] : [`--scenario ${options.scenario}`]),
    ...(options.alias === TRY_DEFAULTS.alias ? [] : [`--run ${options.alias}`]),
    ...(options.format === "human" ? ["--human"] : []),
  ].join(" ")
}

/** `try-1` becomes `try-2`; an alias without a trailing number gets `-2`. */
export function nextAlias(alias: string): string {
  const numbered = /^(.*?)(\d+)$/u.exec(alias)
  const next =
    numbered === null
      ? `${alias}-2`
      : `${numbered[1]}${(BigInt(numbered[2] as string) + 1n).toString()}`
  return LocalAliasSchema.safeParse(next).success ? next : "<new-alias>"
}

function commandJson(command: CommandRecord) {
  return { argv: command.argv, exit_code: command.exitCode }
}

function jsonLine(value: unknown): string {
  return `${JSON.stringify(value)}\n`
}

/**
 * A shell word for the path `value`: bare when safe, `'…'` otherwise, and `$'…'` with escapes when
 * it holds a layout character. Each escaped character is written as its UTF-8 bytes in `\xNN`
 * form, which macOS's `/bin/bash` 3.2 reads back as well as zsh and newer bash do; `\uNNNN` is
 * not understood by bash 3.2. A relative path that starts with `-` gets `./`, so `cd` and
 * `goppi try --dir` read it as a path rather than an option (`cd -` would change to `$OLDPWD`).
 */
function shellWord(value: string): string {
  const path = value.startsWith("-") ? `./${value}` : value
  if (/^[A-Za-z0-9._/@%+=:,-]+$/u.test(path)) return path
  if (!LAYOUT_CHARACTER.test(path)) return `'${path.replaceAll("'", `'\\''`)}'`
  const escaped = Array.from(path, (character) => {
    const code = character.codePointAt(0) as number
    if (character === "\\" || character === "'") return `\\${character}`
    if (code < 0x20 || code === 0x7f || LAYOUT_CHARACTER.test(character)) {
      return Array.from(
        Buffer.from(character, "utf8"),
        (byte) => `\\x${byte.toString(16).padStart(2, "0")}`,
      ).join("")
    }
    return character
  }).join("")
  return `$'${escaped}'`
}

function shellCommand(argv: readonly string[]): string {
  return argv
    .map((argument) =>
      argument === "--run" || argument === "--human" ? argument : shellWord(argument),
    )
    .join(" ")
}
