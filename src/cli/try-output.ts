/**
 * What `goppi try` prints: one `goppi.try_result.v1` JSON line, or a compact human receipt with
 * the approval's provenance and commands for the retained full report. Either way the result
 * carries the same authority as every other command — a human review is required and nothing is
 * authorized — and its `exit_code` is the process's.
 */

import { z } from "zod"
import type { ApplicationCommandResult } from "../application/command-contracts.js"
import { HumanLocalRunViewSchema } from "../application/command-presentation.js"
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
}>

export type TryRefusalExitCode = 3 | 130 | 143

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
 * classification onto the exit code. A run without one does not get here: `goppi cycle` exits 3, and
 * so does goppi try, with `measuredNothingAdvice`. A stored run that is not a clean completed run is
 * still reported as one, but never silently: the result says so and how to start a fresh one.
 */
export function renderTrySuccess(
  options: TryOptions,
  commands: readonly CommandRecord[],
  outcome: TryOutcome,
  /** Said when the run could not remove its directory lock. */
  lockLeft?: string,
  followup?: TryHumanFollowup,
): string {
  const parsed = HumanLocalRunViewSchema.safeParse(outcome.report.data)
  const view = parsed.success ? parsed.data : undefined
  const warning = storedRunWarning(options, view, followup)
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
    view,
    warning,
    followup,
  )
  return `${[...lines, ...(lockLeft === undefined ? [] : [`Warning: ${printable(lockLeft)}`])].join("\n")}\n`
}

const FinishedCycleSchema = z.object({
  data: z.object({ limitations: z.array(z.string()), next_action: z.string() }),
})

/**
 * What to do when the cycle finished without any complete pair. The run is stored, so the same goppi
 * try shows it again. This replaces the advice of `goppi cycle`, whose command works only inside the
 * directory.
 */
export function measuredNothingAdvice(options: TryOptions, cycle: unknown): string {
  const fresh = tryCommand({ ...options, alias: nextAlias(options.alias) })
  const run = FinishedCycleSchema.safeParse(cycle).data?.data
  return [
    "No finished stage of the example has a case with an outcome on both sides, so goppi try counts the example as not finished.",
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

type RunView = z.infer<typeof HumanLocalRunViewSchema>

type StoredRunWarning = Readonly<{
  problems: readonly string[]
  fresh_command: string
  remediation: string
}>

/**
 * The shipped scenarios each complete every unit in one pass, except `incomplete`, which is
 * built to leave one missing. A run resumed with stored attempts replayed as missing, one that
 * lost its runner or verifier, one incomplete in any other scenario, an `incomplete` one with
 * nothing missing, or one whose view cannot be read is not what the example produces, and because
 * a later `goppi try` replays the alias rather than running it again, it would otherwise be shown
 * as the example's result every time.
 */
function storedRunWarning(
  options: TryOptions,
  view: RunView | undefined,
  followup: TryHumanFollowup | undefined,
): StoredRunWarning | undefined {
  const problems =
    view === undefined
      ? [
          "The report does not carry a run view goppi try can read, so it cannot show that the stored run is clean.",
        ]
      : runViewProblems(options, view)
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
  const { classification, accounting, limitations } = view
  return [
    ...limitations.filter(isDisruptedRunLimitation),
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

/**
 * The words are the product's own — the classification, the observed change, the authority
 * fields — printed as they are, never mapped to a pass or a fail and never called an improvement.
 */
function closingLines(
  options: TryOptions,
  report: ApplicationCommandResult,
  approvedEvalset: TryOutcome["approvedEvalset"],
  view: RunView | undefined,
  warning: StoredRunWarning | undefined,
  followup: TryHumanFollowup | undefined,
): readonly string[] {
  const directory = followup?.directory ?? options.directory
  const documentation = followup?.documentation ?? TRY_DEFAULTS.documentation
  return [
    ...(view === undefined
      ? []
      : [
          `Result: classification ${view.classification}; observed change ${view.observed_change}; ${view.accounting.paired} paired / ${view.accounting.missing} missing (synthetic example, not model or harness evidence)`,
        ]),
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

function successResult(
  options: TryOptions,
  commands: readonly CommandRecord[],
  outcome: TryOutcome,
  warning: StoredRunWarning | undefined,
  followup: TryHumanFollowup | undefined,
) {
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
