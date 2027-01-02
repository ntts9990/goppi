// Translates the output of `eosa statistics-ledger --policy --json` into the independent check
// slot of a gate call, following `$defs/eosa_output_table` and the combination rules of
// `docs/RSI_GATE_CONTRACT.md`.
//
// Recognizes outputs from `statistics_synthesis_policy.v1` (harm margin / failure limit),
// `statistics_synthesis_policy.v2` (optional cost and time check), and
// `statistics_synthesis_policy.v4` (paired input v2 / ledger v9 / synthesis v7, including
// `VIOLATIONS_AND_BLANKS_ABOVE_LIMIT` mapped to `limit_exceeded`).
import { digestOrNull, EOSA_OUTPUT_TABLE } from "./gate-rules.mjs"

export const SUPPORTED_SYNTHESIS_POLICY_SCHEMAS = Object.freeze([
  "statistics_synthesis_policy.v1",
  "statistics_synthesis_policy.v2",
  "statistics_synthesis_policy.v4",
])

export const SUPPORTED_SYNTHESIS_SCHEMAS = Object.freeze([
  "statistics_synthesis.v1",
  "statistics_synthesis.v2",
  "statistics_synthesis.v3",
  "statistics_synthesis.v4",
  "statistics_synthesis.v5",
  "statistics_synthesis.v7",
])

const V1_TO_V5_SYNTHESIS_SCHEMAS = new Set([
  "statistics_synthesis.v1",
  "statistics_synthesis.v2",
  "statistics_synthesis.v3",
  "statistics_synthesis.v4",
  "statistics_synthesis.v5",
])

const DECIMAL_MARGIN_TEXT = /^(?:0|0\.[0-9]{0,5}[1-9])$/u

function backtickTokens(text) {
  return Array.from(text.matchAll(/`([^`]+)`/gu), (match) => match[1])
}

/** Matches rows whose prefix equals `start` and whose suffix backtick tokens include one of `tokens`. */
function findTableRowByToken(start, ...tokens) {
  return EOSA_OUTPUT_TABLE.find(({ eosa_output: text }) => {
    if (!text.startsWith(start)) return false
    const suffixTokens = backtickTokens(text.slice(start.length))
    return tokens.some((token) => suffixTokens.includes(token))
  })
}

function findTableRowByPrefix(start, phrase = "") {
  return EOSA_OUTPUT_TABLE.find(
    ({ eosa_output: text }) => text.startsWith(start) && text.includes(phrase),
  )
}

/**
 * Looks up one Eosa command run `{ exit_code, output, error }` in `$defs/eosa_output_table`,
 * reading rows from the top. Returns `undefined` when no row describes the output.
 */
export function matchEosaOutputRow(run) {
  if (!run || typeof run !== "object") return undefined
  const { exit_code: exitCode, output, error } = run
  if (exitCode === 2) {
    const reason = typeof error?.reason === "string" ? error.reason : ""
    return (
      (reason.length > 0
        ? findTableRowByToken("Exit code 2 with the reason ", reason)
        : undefined) ?? findTableRowByPrefix("Exit code 2 ", "each other reason")
    )
  }
  if (exitCode !== 0 || !output || typeof output !== "object") return undefined
  if (output.evidence_state === undefined)
    return findTableRowByPrefix("The output has no `evidence_state`")
  if (
    typeof output.schema !== "string" ||
    !SUPPORTED_SYNTHESIS_SCHEMAS.includes(output.schema) ||
    (output.conclusion !== "reject" && output.conclusion !== "needs_human_review")
  )
    return undefined
  const goals = Array.isArray(output.goals) ? output.goals : []
  const compareGoals = goals.filter((entry) => entry?.goal === "compare_versions")
  if (compareGoals.length > 1) return undefined
  if (output.conclusion === "reject") {
    const codes = Array.isArray(output.reasons) ? output.reasons : []
    const known = codes.flatMap((code) =>
      typeof code === "string" && code.length > 0
        ? (findTableRowByToken("Conclusion `reject` with the code ", code) ?? [])
        : [],
    )
    if (known.length === 0) return findTableRowByPrefix("Conclusion `reject` with each other code")
    const reasons = [...new Set(known.flatMap(({ reasons: mapped }) => mapped))]
    return { status: "rejected", reasons }
  }
  const compare = compareGoals[0]
  const finding = compare?.finding
  const codes = Array.isArray(compare?.codes) ? compare.codes : []
  const state = `\`evidence_state\` is \`${output.evidence_state}\``
  if (output.evidence_state === "criteria_met") {
    return finding === "no_harm_found"
      ? findTableRowByPrefix(state, "`compare_versions` is `no_harm_found`")
      : findTableRowByPrefix(state, "`compare_versions` is not ")
  }
  if (output.evidence_state === "evidence_insufficient") {
    const worseningNotAssessed = codes.filter(
      (code) => code === "INSUFFICIENT_INDEPENDENT_UNITS" || code === "INTERVAL_CROSSES_MARGIN",
    )
    return worseningNotAssessed.length > 0
      ? findTableRowByToken(
          `${state}, and \`compare_versions\` has the code `,
          ...worseningNotAssessed,
        )
      : findTableRowByPrefix(state, "for each other cause")
  }
  if (output.evidence_state === "no_criterion_registered") return findTableRowByPrefix(state)
  return undefined
}

/** Reads one Eosa run through `$defs/eosa_output_table`, failing closed to `check_not_supported`. */
export function readEosaOutput(run) {
  const matched = matchEosaOutputRow(run)
  if (matched === undefined) return { status: "not_checked", reasons: ["check_not_supported"] }
  return { status: matched.status, reasons: [...matched.reasons] }
}

/** Items really checked by a valid harm-margin / failure-limit run. */
function harmCheckedItems(run, harm, matched) {
  if (harm.status === "not_checked" || run?.exit_code !== 0 || matched === undefined) return []
  const goals = Array.isArray(run.output?.goals) ? run.output.goals : []
  const compareGoals = goals.filter((entry) => entry?.goal === "compare_versions")
  if (compareGoals.length !== 1) return []
  const finding = compareGoals[0]?.finding
  if (finding === "no_harm_found" || finding === "harm_established")
    return ["paired_statistics", "worsening"]
  if (finding === "undetermined" || finding === "harm_with_blanks") return ["paired_statistics"]
  return []
}

/** `cost_time_limit` is checked only when a valid cost and time check answered its limit. */
function costCheckedItems(run, cost, matched) {
  if (run?.exit_code !== 0 || matched === undefined || run.output?.evidence_state === undefined)
    return []
  if (run.output.conclusion === "reject" && cost.status === "not_checked") return []
  const goals = Array.isArray(run.output?.goals) ? run.output.goals : []
  const finding = goals[0]?.finding
  if (cost.status === "rejected" && finding === "limit_exceeded") return ["cost_time_limit"]
  if (
    run.output.conclusion === "needs_human_review" &&
    run.output.evidence_state === "criteria_met" &&
    finding === "limit_not_exceeded"
  )
    return ["cost_time_limit"]
  return []
}

/**
 * Combines the harm-margin check and the optional cost and time check following the four-step rule
 * of `docs/RSI_GATE_CONTRACT.md`.
 */
export function combineEosaChecks(harmRun, costRun = null) {
  const harmMatched = matchEosaOutputRow(harmRun)
  const harm =
    harmMatched === undefined
      ? { status: "not_checked", reasons: ["check_not_supported"] }
      : { status: harmMatched.status, reasons: [...harmMatched.reasons] }
  if (costRun === null || costRun === undefined) {
    return {
      status: harm.status,
      reasons: harm.reasons,
      checked: harmCheckedItems(harmRun, harm, harmMatched),
    }
  }
  const costMatched = matchEosaOutputRow(costRun)
  const cost =
    costMatched === undefined
      ? { status: "not_checked", reasons: ["check_not_supported"] }
      : { status: costMatched.status, reasons: [...costMatched.reasons] }
  const checked = [
    ...harmCheckedItems(harmRun, harm, harmMatched),
    ...costCheckedItems(costRun, cost, costMatched),
  ]
  const rejected = [harm, cost].filter(({ status }) => status === "rejected")
  if (rejected.length > 0) {
    const reasons = [...new Set(rejected.flatMap((check) => check.reasons))]
    return { status: "rejected", reasons, checked }
  }
  if (harm.status === "not_checked") return { ...harm, checked: [] }
  if (harm.status !== "passed") return { ...harm, checked }
  if (
    costRun.exit_code === 2 ||
    costRun.output?.conclusion === "reject" ||
    costRun.output?.evidence_state === undefined ||
    costMatched === undefined
  )
    return { status: "not_checked", reasons: cost.reasons, checked: [] }
  return { ...harm, checked }
}

function parseNumericMargin(value) {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0 && value < 1)
    return value === 0 ? 0 : value
  return null
}

function parseDecimalTextMargin(value) {
  if (
    typeof value === "string" &&
    DECIMAL_MARGIN_TEXT.test(value) &&
    (value === "0" || value === "0.2" || value.startsWith("0.0") || value.startsWith("0.1"))
  ) {
    const parsed = Number(value)
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 0.2) return parsed === 0 ? 0 : parsed
  }
  return null
}

/**
 * Parses `policy.harm_margin` according to the synthesis schema:
 * - `statistics_synthesis.v7`: shortest decimal text in `["0", "0.2"]` only.
 * - `statistics_synthesis.v1`..`v5`: finite number in `[0, 1)` only (`-0` normalized to `0`).
 * - omitted (`undefined`): accepts either representation for direct callers.
 * - any other/unknown schema: returns `null`.
 */
export function parseEosaHarmMargin(value, schema = undefined) {
  if (schema === "statistics_synthesis.v7") return parseDecimalTextMargin(value)
  if (typeof schema === "string" && V1_TO_V5_SYNTHESIS_SCHEMAS.has(schema))
    return parseNumericMargin(value)
  if (schema === undefined) return parseNumericMargin(value) ?? parseDecimalTextMargin(value)
  return null
}

/**
 * Builds the `evidence.independent_check` object for a gate call from the harm-margin Eosa run and
 * an optional cost-and-time Eosa run.
 */
export function independentCheckFromEosaOutput(
  harmRun,
  { costRun = null, stage = null, record = null, checkerVersion = null } = {},
) {
  const combined = combineEosaChecks(harmRun, costRun)
  const policy = harmRun?.output?.policy
  const goals = Array.isArray(harmRun?.output?.goals) ? harmRun.output.goals : []
  const goalsWithoutCriterion = goals
    .filter(
      (entry) =>
        typeof entry?.goal === "string" &&
        Array.isArray(entry.codes) &&
        entry.codes.includes("NO_CRITERION_REGISTERED"),
    )
    .map((entry) => entry.goal)
  return {
    status: combined.status,
    reasons: combined.reasons,
    checked: combined.checked,
    goals_without_criterion: goalsWithoutCriterion,
    design: {
      harm_margin: parseEosaHarmMargin(policy?.harm_margin, harmRun?.output?.schema ?? null),
      stage,
      policy_digest: digestOrNull(policy?.file_sha256),
    },
    record,
    checker_version: checkerVersion,
  }
}
