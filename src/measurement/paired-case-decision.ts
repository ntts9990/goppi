import { createHash } from "node:crypto"

import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { measurementContractError } from "./errors.js"
import { countPairedBinary } from "./paired.js"
import {
  type Accepts,
  binomialCoefficients,
  familiesOf,
  type Region,
  regionFrom,
  statistic,
  statistics,
  upperLimit,
} from "./paired-case-probability.js"

// The rule text is PAIRED_CASE_DECISION_V1.md in ntts9990/eosa. The step numbers below are its
// numbers. Its shared samples and the source commit are in
// fixtures/conformance/paired-case-decision-v1.
const METHOD = "tango_score_case_table.v1"
const TABLE_SCHEMA = "goppi_eosa.paired_case_decision_table.v1"
const MAX_TABLE_CASES = 200
const TIE = 1e-9
const OUTWARD = 1e-9

// The version did not give a usable answer within its limits. A right answer that came over a limit
// has one of these reasons too. The list is closed: each other reason is a missing outcome.
const FAILED_SLOT_REASONS = [
  "agent_timeout",
  "agent_budget",
  "agent_answer",
  "agent_build",
] as const
const BASELINE_FAILURES: readonly string[] = ["fail", ...FAILED_SLOT_REASONS]

// Decimal text has six digits or fewer after the point. The schemas change it to an integer in
// millionths. So the comparisons and the steps of the lower limit are exact.
const ONE = 1_000_000
const LIMIT_STEP = 1_000
const DECIMAL_TEXT = /^(?!-0(?:\.0+)?$)-?(?:0|[1-9]\d*)(?:\.\d{1,6})?$/

const PlanSchema = z.strictObject({
  cases: z.int().min(1),
  threshold: decimal("Threshold must be above -1 and below 1", (value) => Math.abs(value) < ONE),
  error_per_direction: decimal(
    "Error must be above 0 and not above 0.05",
    (value) => value > 0 && value <= 0.05 * ONE,
  ),
})
const SmallPlanSchema = PlanSchema.extend({ cases: PlanSchema.shape.cases.max(MAX_TABLE_CASES) })
const TablePlanSchema = SmallPlanSchema.extend({ stage: z.enum(["held_in", "held_out"]) })
const probability = decimal("Probability must not be below 0", (value) => value >= 0)
const EqualCasesSchema = SmallPlanSchema.extend({
  improve: probability,
  worsen: probability,
}).refine(({ improve, worsen }) => improve + worsen <= ONE, {
  message: "The two probabilities must not add to more than 1",
})
const DeclaredPlanSchema = PlanSchema.extend({ cases_independent: z.boolean().nullable() })
const CountsSchema = DeclaredPlanSchema.extend({
  improved: z.int().min(0),
  worsened: z.int().min(0),
}).refine(({ cases, improved, worsened }) => improved + worsened <= cases, {
  message: "Improved plus worsened cases must not exceed the planned cases",
})
const OutcomesSchema = DeclaredPlanSchema.extend({
  /** One entry for each recorded case. An outcome is `pass`, `fail` or the reason for neither. */
  outcomes: z.array(z.strictObject({ baseline: z.string(), candidate: z.string() })).readonly(),
}).refine(({ cases, outcomes }) => outcomes.length <= cases, {
  message: "Recorded cases must not exceed the planned cases",
})

type Plan = Readonly<z.output<typeof PlanSchema>>
type DeclaredPlan = Readonly<z.output<typeof DeclaredPlanSchema>>
type Outcomes = z.output<typeof OutcomesSchema>["outcomes"]
type FailedSlotReason = (typeof FAILED_SLOT_REASONS)[number]
type Counts = Readonly<{ improved: number; worsened: number }>

export type PairedCaseTablePlan = Readonly<z.input<typeof TablePlanSchema>>
export type PairedCaseInput = Readonly<z.input<typeof CountsSchema>>
export type PairedOutcomeInput = Readonly<z.input<typeof OutcomesSchema>>
export type EqualCasesPlan = Readonly<z.input<typeof EqualCasesSchema>>

export type PairedCaseTable = Readonly<{
  schema: typeof TABLE_SCHEMA
  stage: PairedCaseTablePlan["stage"]
  planned_cases: number
  alpha: string
  threshold: string
  /** Entry `c` is the smallest improved count that is `above` with `c` worsened cases. */
  required_improved: readonly number[]
}>

export type PairedCaseDecision = Readonly<{
  method: typeof METHOD
  state: "above" | "withheld"
  reason:
    | "independence_not_declared"
    | "too_many_cases"
    | "too_few_cases"
    | "not_enough_improved_cases"
    | null
  statistic: number
  probability: number | null
  lower_limit: string | null
  required_improved: readonly number[] | null
}>

export type PairedOutcomeDecision = PairedCaseDecision &
  Counts &
  Readonly<{
    failed_baseline_slots: number
    failed_baseline_slots_by_reason: Readonly<Record<FailedSlotReason, number>>
    improved_with_failed_baseline_missing: number
    worsened_with_failed_baseline_missing: number
    state_with_failed_baseline_missing: PairedCaseDecision["state"] | null
    baseline_failure_notice: boolean
  }>

/**
 * Compare the mean candidate-minus-baseline pass probability of single independent cases with a
 * threshold. If a planned unit has more than one case, this rule does not apply (step 1).
 *
 * `above` gives a position only. `withheld` is not evidence that the difference is at or below the
 * threshold.
 */
export function decidePairedCases(value: PairedCaseInput): PairedCaseDecision {
  const input = parse(CountsSchema, value)
  return decide(input, input)
}

/**
 * Count the recorded outcomes and decide. A failed baseline slot counts as fail, and that helps the
 * candidate. So a result that is `above` is compared a second time, with these slots as missing
 * outcomes. The notice is true if the second state is `withheld`. The first state does not change.
 *
 * This count is only for a test in which `pass` means that the task was done. With a negative
 * threshold, it does not answer if the candidate did not get worse: this version of the rule does not
 * fix how a failed baseline slot counts for that question.
 *
 * If the test did not keep the registered mixed order of the two arms, or if this is not known, the
 * state of the result is `state_with_failed_baseline_missing`. If that is `null`, it is `state`.
 */
export function decidePairedOutcomes(value: PairedOutcomeInput): PairedOutcomeDecision {
  const { outcomes, ...plan } = parse(OutcomesSchema, value)
  const counts = countChanges(plan.cases, outcomes, BASELINE_FAILURES)
  const secondCounts = countChanges(plan.cases, outcomes, ["fail"])
  const decision = decide(plan, counts)

  const slots = (reason: FailedSlotReason) =>
    outcomes.filter(({ baseline }) => baseline === reason).length
  const failedSlots = FAILED_SLOT_REASONS.reduce((sum, reason) => sum + slots(reason), 0)
  const secondState =
    decision.state === "above" && failedSlots > 0
      ? stateOf(decision.required_improved, secondCounts)
      : null
  return {
    ...decision,
    ...counts,
    failed_baseline_slots: failedSlots,
    failed_baseline_slots_by_reason: {
      agent_timeout: slots("agent_timeout"),
      agent_budget: slots("agent_budget"),
      agent_answer: slots("agent_answer"),
      agent_build: slots("agent_build"),
    },
    improved_with_failed_baseline_missing: secondCounts.improved,
    worsened_with_failed_baseline_missing: secondCounts.worsened,
    state_with_failed_baseline_missing: secondState,
    baseline_failure_notice: secondState === "withheld",
  }
}

/**
 * Decide with the two arms exchanged. The input has the recorded arms, and this function exchanges
 * them. `above` then means that the mean difference is below the threshold with its sign changed. Use
 * a threshold of 0 or more to ask if the candidate is worse. This question has no second comparison
 * and no notice.
 */
export function decideExchangedOutcomes(value: PairedOutcomeInput): PairedCaseDecision {
  const { outcomes, ...plan } = parse(OutcomesSchema, value)
  const exchanged = outcomes.map(({ baseline, candidate }) => ({
    baseline: candidate,
    candidate: baseline,
  }))
  return decide(plan, countChanges(plan.cases, exchanged, BASELINE_FAILURES))
}

/** Step 8. The table depends on the plan only, so a plan can record it before a result exists. */
export function pairedCaseTable(
  value: PairedCaseTablePlan,
): Readonly<{ table: PairedCaseTable; digest: string }> {
  const { stage, ...plan } = parse(TablePlanSchema, value)
  const table = {
    schema: TABLE_SCHEMA,
    stage,
    planned_cases: plan.cases,
    alpha: decimalText(plan.error_per_direction),
    threshold: decimalText(plan.threshold),
    required_improved: requiredImproved(plan, statistics(plan.cases, plan.threshold / ONE)),
  } as const
  const digest = createHash("sha256").update(canonicalJson(table)).digest("hex")
  return { table, digest: `sha256:${digest}` }
}

/**
 * Numbers that help to plan the number of cases. They never decide a result. The chance of `above`
 * is for cases that all improve with one probability and get worse with one probability.
 */
export function planPairedCases(
  value: EqualCasesPlan,
): Readonly<{ required_improved_without_worsened: number | null; chance_of_above: number }> {
  const { improve, worsen, ...plan } = parse(EqualCasesSchema, value)
  const required = requiredImproved(plan, statistics(plan.cases, plan.threshold / ONE))
  const choose = binomialCoefficients(plan.cases)
  const [toImprove, toWorsen, toStay] = [
    improve / ONE,
    worsen / ONE,
    (ONE - improve - worsen) / ONE,
  ]
  let chance = 0
  required.forEach((least, worsened) => {
    const others = plan.cases - worsened
    for (let improved = least; improved <= others; improved += 1) {
      const ways = (choose[plan.cases]?.[worsened] ?? 0) * (choose[others]?.[improved] ?? 0)
      const same = others - improved
      chance += ways * toImprove ** improved * toWorsen ** worsened * toStay ** same
    }
  })
  return { required_improved_without_worsened: required[0] ?? null, chance_of_above: chance }
}

/** Steps 3 to 9 for the counts of one question. */
function decide(plan: DeclaredPlan, counts: Counts): PairedCaseDecision {
  const { cases, threshold } = plan
  const score = statistic(cases, counts.improved, counts.worsened, threshold / ONE)
  const noResult = {
    method: METHOD,
    state: "withheld",
    statistic: score,
    probability: null,
    lower_limit: null,
    required_improved: null,
  } as const
  // Step 9, lines 1 and 2.
  if (plan.cases_independent !== true) return { ...noResult, reason: "independence_not_declared" }
  if (cases > MAX_TABLE_CASES) return { ...noResult, reason: "too_many_cases" }

  const scores = statistics(cases, threshold / ONE)
  const required = requiredImproved(plan, scores)
  const state = stateOf(required, counts)
  const region = regionFrom(scores, score - TIE)
  return {
    method: METHOD,
    state,
    reason: withheldReason(state, required),
    statistic: score,
    probability: outward(upperLimit(region, threshold / ONE, familiesOf(cases))),
    lower_limit: lowerLimit(region, plan, state),
    required_improved: required,
  }
}

/** Step 9, line 3. */
function stateOf(
  required: readonly number[] | null,
  { improved, worsened }: Counts,
): PairedCaseDecision["state"] {
  return improved >= (required?.[worsened] ?? Infinity) ? "above" : "withheld"
}

/** Step 9, lines 3 to 5. */
function withheldReason(
  state: PairedCaseDecision["state"],
  required: readonly number[],
): PairedCaseDecision["reason"] {
  if (state === "above") return null
  return required.length === 0 ? "too_few_cases" : "not_enough_improved_cases"
}

/**
 * Count the planned cases that change. A baseline slot counts as pass if its outcome is not one of
 * `baselineFailures`, and a candidate slot counts as pass only if it passed. So a missing outcome
 * never helps the candidate. A planned case with no record has two missing outcomes, so it is
 * worsened.
 */
function countChanges(
  cases: number,
  outcomes: Outcomes,
  baselineFailures: readonly string[],
): Counts {
  const counts = countPairedBinary(
    outcomes.map(({ baseline, candidate }) => [
      !baselineFailures.includes(baseline),
      candidate === "pass",
    ]),
  )
  return {
    improved: counts.fail_pass,
    worsened: counts.pass_fail + cases - outcomes.length,
  }
}

function parse<Output>(schema: z.ZodType<Output>, value: unknown): Output {
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw measurementContractError(parsed.error)
  return parsed.data
}

function decimal(message: string, isInRange: (millionths: number) => boolean) {
  return z
    .string()
    .regex(DECIMAL_TEXT)
    .transform((text) => Math.round(Number(text) * ONE))
    .refine(isInRange, { message })
}

/** The canonical decimal text. JavaScript writes no exponent for a multiple of one millionth. */
function decimalText(millionths: number): string {
  return String(millionths / ONE)
}

/** Step 7. */
function outward(limit: number): number {
  return Math.min(1, limit + OUTWARD)
}

function acceptance({ error_per_direction }: Plan): Accepts {
  const error = error_per_direction / ONE
  return (limit) => outward(limit) <= error
}

/** Step 8. Entry `c` is for `c` worsened cases. The array ends at the first unreachable count. */
function requiredImproved(plan: Plan, scores: readonly Float64Array[]): readonly number[] {
  const accepts = acceptance(plan)
  const ascending = Float64Array.from(scores.flatMap((row) => [...row])).sort()
  const regionAt = (index: number) => regionFrom(scores, (ascending[index] ?? Infinity) - TIE)

  // `first` is the least favorable result that each family up to here accepts. If a family accepts
  // a region, it accepts each part of it. So one pass over the families is sufficient.
  let first = 0
  let region = regionAt(first)
  for (const family of familiesOf(plan.cases)) {
    const isAccepted = (part: Region) =>
      accepts(upperLimit(part, plan.threshold / ONE, [family], accepts))
    if (isAccepted(region)) continue
    first = bisect(first, ascending.length, (index) => isAccepted(regionAt(index)))
    region = regionAt(first)
  }
  return regionFrom(scores, ascending[first] ?? Infinity).leastImproved.filter(
    (improved, worsened) => improved + worsened <= plan.cases,
  )
}

/** The largest threshold on the grid for which the same region is accepted. */
function lowerLimit(region: Region, plan: Plan, state: PairedCaseDecision["state"]): string {
  const { threshold } = plan
  const accepts = acceptance(plan)
  const families = familiesOf(plan.cases)
  const ends =
    state === "above"
      ? { refused: Math.ceil((ONE - threshold) / LIMIT_STEP), accepted: 0 }
      : { refused: 0, accepted: Math.floor((-ONE - threshold) / LIMIT_STEP) }
  const steps = bisect(ends.refused, ends.accepted, (middle) =>
    accepts(upperLimit(region, (threshold + middle * LIMIT_STEP) / ONE, families, accepts)),
  )
  return decimalText(Math.max(-ONE, threshold + steps * LIMIT_STEP))
}

/** The accepted integer that is next to a refused integer. The two ends are not checked. */
function bisect(refused: number, accepted: number, accepts: (middle: number) => boolean): number {
  if (Math.abs(accepted - refused) <= 1) return accepted
  const middle = Math.floor((refused + accepted) / 2)
  return accepts(middle) ? bisect(refused, middle, accepts) : bisect(middle, accepted, accepts)
}
