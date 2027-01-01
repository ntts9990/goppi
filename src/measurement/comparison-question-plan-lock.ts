import type { COMPARISON_LOCK_INPUT_CODES } from "../contracts/comparison-refusals.js"
import { comparisonPlanNotices } from "./comparison-question.js"
import { CALCULATED_CLAIMS } from "./comparison-question-record.js"

import {
  COMPARISON_POLICY_SCHEMA_V2,
  COMPARISON_POLICY_SCHEMA_V3,
  checkGoppiDocumentVersion,
  type GoppiVersionRefusalCode,
} from "./document-version.js"

export const COMPARISON_EXCHANGE_MAX_ROWS = 10_000
export const COMPARISON_DEFAULT_ERROR_PER_DIRECTION = "0.05"
export const COMPARISON_DEFAULT_MISSING_OUTCOMES = "count_against_candidate"
export const COMPARISON_DEFAULT_MINIMUM_PAIRS = 1

export type ComparisonPlanLockRefusalCode =
  | GoppiVersionRefusalCode
  | (typeof COMPARISON_LOCK_INPUT_CODES)[number]

export type ComparisonScreenClaimName = (typeof CALCULATED_CLAIMS)[number]

export type LockedComparisonPolicyValues = Readonly<{
  one_means: "pass"
  question: "improvement" | "non_regression"
  error_per_direction: string
  improvement_threshold: string
  margin?: string
  missing_outcomes: "count_against_candidate" | "refuse"
  minimum_pairs?: number
  maximum_case_drop_rate?: string
}>

export type ComparisonPlanLockInput = Readonly<{
  /** The `schema` of `measurement_policy`. Checked first before all other conditions. */
  policy_schema: unknown
  /** Whether the lock caller explicitly passed `--for-self-improvement-gate`. */
  stated_for_the_gate?: boolean | undefined
  /** Authored comparison-question policy fields for `goppi.measurement_policy.v3` (excluding `schema`). */
  policy_fields?: unknown
  /** Authored plan structure (`stages`, `third_arm`, `has_groups`, `independence_declared`, etc.). */
  plan?: unknown
  /** Planned repeats per stage (positive integer). Checked against the paired-exchange row ceiling. */
  repeats: unknown
  /** Optional planned `same_batch` case count; defaults to `held_in.cases.length` (same `explore` split). */
  same_batch_cases?: unknown
}>

export type ComparisonPlanLockResult =
  | Readonly<{
      kind: "locked"
      policy_schema: typeof COMPARISON_POLICY_SCHEMA_V3
      locked_policy: LockedComparisonPolicyValues
      screen_requires: readonly ComparisonScreenClaimName[]
      notices: readonly "not_worse_not_reachable"[]
      planned_exchange_rows: number
    }>
  | Readonly<{
      kind: "gate_legacy_v2"
      policy_schema: typeof COMPARISON_POLICY_SCHEMA_V2
    }>
  | Readonly<{
      kind: "refused"
      code: ComparisonPlanLockRefusalCode
      message: string
      remediation?: string
    }>

const PLAN_OWNED_KEYS = new Set([
  "stages",
  "cases",
  "outcomes",
  "third_arm",
  "has_groups",
  "independence_declared",
  "mixed_order_kept",
])

const POLICY_OWNED_KEYS = new Set([
  "one_means",
  "one_means_of_input",
  "violation_value",
  "question",
  "error_per_direction",
  "improvement_threshold",
  "margin",
  "harm_margin",
  "missing_outcomes",
  "minimum_pairs",
  "maximum_case_drop_rate",
])

/**
 * Compute worst-case exported paired-exchange row count across the three planned stages
 * (`same_batch`, `held_in`, `held_out`), two arms per case per repeat.
 * Returns `null` when any count is invalid or the product is outside the safe integer range.
 */
export function plannedExchangeRowCount(
  counts: Readonly<{
    sameBatchCases: number
    heldInCases: number
    heldOutCases: number
    repeats: number
  }>,
): number | null {
  const { sameBatchCases, heldInCases, heldOutCases, repeats } = counts
  if (
    !isNonNegativeSafeInteger(sameBatchCases) ||
    !isPositiveSafeInteger(heldInCases) ||
    !isPositiveSafeInteger(heldOutCases) ||
    !isPositiveSafeInteger(repeats)
  ) {
    return null
  }
  const rows =
    (BigInt(sameBatchCases) + BigInt(heldInCases) + BigInt(heldOutCases)) * BigInt(repeats) * 2n
  return rows <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(rows) : null
}

/**
 * Pure lock-time preflight for a Goppi comparison plan:
 * 1. Enforces `Versions` (`VERSION_NOT_READ` / `VERSION_ONLY_FOR_THE_GATE`) first.
 * 2. Preserves `goppi.measurement_policy.v2` for the self-improvement gate without rewriting it.
 * 3. Materializes ONLY the three spec-defined authoring defaults (`error_per_direction`,
 *    `missing_outcomes`, and `minimum_pairs` for `improvement`) when omitted—never overwriting `null`.
 * 4. Delegates all spec form, refusal-table, required-claim, reachability, and notice checks to G-A
 *    `comparisonPlanNotices`.
 * 5. Refuses plans whose worst-case paired exchange exceeds 10,000 rows before spend.
 */
export function validateComparisonPlanLock(
  input: ComparisonPlanLockInput,
): ComparisonPlanLockResult {
  const versionCheck = checkGoppiDocumentVersion({
    version: input.policy_schema,
    action: "lock",
    stated_for_the_gate: input.stated_for_the_gate,
  })
  if (versionCheck.kind === "refused") return versionCheck
  if (versionCheck.version === COMPARISON_POLICY_SCHEMA_V2) {
    return { kind: "gate_legacy_v2", policy_schema: COMPARISON_POLICY_SCHEMA_V2 }
  }
  if (versionCheck.version !== COMPARISON_POLICY_SCHEMA_V3) {
    return {
      kind: "refused",
      code: "VERSION_NOT_READ",
      message: `This policy version is not read at plan lock: ${versionCheck.version}.`,
    }
  }

  if (!isPlainObject(input.policy_fields) || !isPlainObject(input.plan)) {
    return formRefusal("Both `policy_fields` and `plan` must be JSON objects.")
  }
  if (Object.hasOwn(input.policy_fields, "__proto__") || Object.hasOwn(input.plan, "__proto__")) {
    return formRefusal("An object must not contain an own `__proto__` property.")
  }
  if (
    [input.repeats, input.same_batch_cases].some(
      (value) =>
        typeof value === "number" &&
        (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER),
    )
  ) {
    return formRefusal("Numeric plan fields must stay within the safe JSON integer range.")
  }
  for (const key of Object.keys(input.policy_fields)) {
    if (Object.hasOwn(input.plan, key)) {
      return formRefusal(`Field \`${key}\` must not appear in both \`policy_fields\` and \`plan\`.`)
    }
    if (PLAN_OWNED_KEYS.has(key)) {
      return formRefusal(`Field \`${key}\` belongs in \`plan\`, not in \`policy_fields\`.`)
    }
  }
  for (const key of Object.keys(input.plan)) {
    if (POLICY_OWNED_KEYS.has(key)) {
      return formRefusal(`Field \`${key}\` belongs in \`policy_fields\`, not in \`plan\`.`)
    }
  }
  if (
    (Object.hasOwn(input.plan, "source") && input.plan["source"] !== "goppi") ||
    (Object.hasOwn(input.policy_fields, "source") && input.policy_fields["source"] !== "goppi")
  ) {
    return formRefusal("A Goppi plan lock must use `source` `goppi` (or omit `source`).")
  }

  const defaultedPolicy = materializeAuthoringDefaults(input.policy_fields)
  const candidatePlan: Record<string, unknown> = {
    ...input.plan,
    ...defaultedPolicy,
    source: "goppi",
  }
  const planned = comparisonPlanNotices(candidatePlan)
  if (planned.kind === "refused") return planned

  const maxRows = COMPARISON_EXCHANGE_MAX_ROWS
  if (typeof input.repeats !== "number" || !isPositiveSafeInteger(input.repeats)) {
    return formRefusal("`repeats` must be an integer of 1 or more.")
  }

  const stages = input.plan["stages"] as Readonly<{
    held_in: Readonly<{ cases: readonly unknown[]; required_claims: readonly string[] }>
    held_out: Readonly<{ cases: readonly unknown[]; required_claims: readonly string[] }>
  }>
  const heldInCases = stages.held_in.cases.length
  const heldOutCases = stages.held_out.cases.length
  const sameBatchCases = input.same_batch_cases === undefined ? heldInCases : input.same_batch_cases
  if (typeof sameBatchCases !== "number" || !isNonNegativeSafeInteger(sameBatchCases)) {
    return formRefusal("`same_batch_cases` must be an integer of 0 or more.")
  }

  const plannedRows = plannedExchangeRowCount({
    sameBatchCases,
    heldInCases,
    heldOutCases,
    repeats: input.repeats,
  })
  if (plannedRows === null || plannedRows > maxRows) {
    const reportedRows =
      plannedRows ??
      `${(BigInt(sameBatchCases) + BigInt(heldInCases) + BigInt(heldOutCases)) * BigInt(input.repeats) * 2n}`
    return {
      kind: "refused",
      code: "EXCHANGE_ROW_LIMIT_EXCEEDED",
      message:
        `This plan would export up to ${reportedRows} paired rows across same_batch, held_in, ` +
        `and held_out (${input.repeats} repeat${input.repeats === 1 ? "" : "s"}), exceeding the ` +
        `${maxRows}-row exchange limit. Reduce the planned cases or repeats and lock again.`,
    }
  }

  const question = defaultedPolicy["question"] as "improvement" | "non_regression"
  const screenRequires = stages.held_in.required_claims.filter(
    (claim): claim is ComparisonScreenClaimName => CALCULATED_CLAIMS.some((name) => name === claim),
  )
  const lockedPolicy: LockedComparisonPolicyValues = {
    one_means: "pass",
    question,
    error_per_direction: defaultedPolicy["error_per_direction"] as string,
    improvement_threshold: defaultedPolicy["improvement_threshold"] as string,
    ...(question === "non_regression" ? { margin: defaultedPolicy["margin"] as string } : {}),
    missing_outcomes: defaultedPolicy["missing_outcomes"] as "count_against_candidate" | "refuse",
    ...(question === "improvement"
      ? { minimum_pairs: defaultedPolicy["minimum_pairs"] as number }
      : {}),
    ...(typeof defaultedPolicy["maximum_case_drop_rate"] === "string"
      ? { maximum_case_drop_rate: defaultedPolicy["maximum_case_drop_rate"] }
      : {}),
  }

  return {
    kind: "locked",
    policy_schema: COMPARISON_POLICY_SCHEMA_V3,
    locked_policy: lockedPolicy,
    screen_requires: screenRequires,
    notices: planned.notices,
    planned_exchange_rows: plannedRows,
  }
}

/**
 * Fill ONLY the three spec-defined producer defaults when the author omitted them.
 * Explicit `null` or any wrong-type value is preserved untouched so G-A refuses it.
 */
export function materializeAuthoringDefaults(
  fields: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...fields }
  if (!hasDefinedOwn(fields, "error_per_direction")) {
    result["error_per_direction"] = COMPARISON_DEFAULT_ERROR_PER_DIRECTION
  }
  if (!hasDefinedOwn(fields, "missing_outcomes")) {
    result["missing_outcomes"] = COMPARISON_DEFAULT_MISSING_OUTCOMES
  }
  if (fields["question"] === "improvement" && !hasDefinedOwn(fields, "minimum_pairs")) {
    result["minimum_pairs"] = COMPARISON_DEFAULT_MINIMUM_PAIRS
  }
  return result
}

function hasDefinedOwn(record: Readonly<Record<string, unknown>>, key: string): boolean {
  return Object.hasOwn(record, key) && record[key] !== undefined
}

function formRefusal(advice: string): Extract<ComparisonPlanLockResult, { kind: "refused" }> {
  return {
    kind: "refused",
    code: "RECORD_FORM_INVALID",
    message: `The record does not have the necessary form. ${advice}`,
  }
}

function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isPositiveSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 1
}

function isNonNegativeSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0
}
