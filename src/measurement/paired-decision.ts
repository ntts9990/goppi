import { z } from "zod"

import { measurementContractError } from "./errors.js"

// The rule text is PAIRED_DECISION_V1.md in ntts9990/eosa. The step numbers below are its numbers.
// Its shared samples and the source commit are in fixtures/conformance/paired-decision-v1.
const CASE_METHOD = "clopper_pearson_paired_union.v1"
const GROUP_METHOD = "chernoff_kl_group_union.v1"
const OUTWARD = 1e-9
const MAX_UNITS = 2 ** 40
// The rule text at the source commit permits 0 < error <= 0.025. This range is different by a
// maintainer decision (2026-12-22). A later change of the rule text gives the same range. The
// calculation does not change.
const MIN_ERROR_PER_DIRECTION = 1e-6
const MAX_ERROR_PER_DIRECTION = 0.05

type Unit = Readonly<{
  /** The planned number of cases. */
  cases: number
  /** The smallest and the largest possible net change: improved minus regressed cases. */
  lowest: number
  highest: number
}>

const InputSchema = z.strictObject({
  units: z
    .array(
      z.custom<Unit>(isUnit, "Unit must have integers with -cases <= lowest <= highest <= cases"),
    )
    .min(1)
    .refine((units) => Number.isSafeInteger(units.length * largestSize(units)), {
      message: "Unit count times the largest unit size must be a safe integer",
    })
    .readonly(),
  independence_declared: z.boolean().nullable(),
  threshold: z.number().gt(-1).lt(1),
  error_per_direction: z.number().min(MIN_ERROR_PER_DIRECTION).max(MAX_ERROR_PER_DIRECTION),
})

export type PairedDecisionInput = Readonly<z.infer<typeof InputSchema>>

export type PairedDecision = Readonly<{
  state: "at_or_above" | "below" | "withheld"
  reason:
    | "independence_not_declared"
    | "too_few_independent_units"
    | "interval_crosses_threshold"
    | null
  method: typeof CASE_METHOD | typeof GROUP_METHOD
  independent_units: number
  planned_cases: number
  size_ratio: number
  estimate: number | null
  lower: number | null
  upper: number | null
  minimum_units_at_or_above: number | null
  minimum_units_below: number | null
}>

/**
 * Compare the expected candidate-minus-baseline change per planned case with a threshold.
 *
 * `at_or_above` and `below` give a position only. They do not say that the candidate is better or
 * worse, and `withheld` is not evidence for one of the two positions.
 */
export function decidePairedDifference(value: PairedDecisionInput): PairedDecision {
  const parsed = InputSchema.safeParse(value)
  if (!parsed.success) throw measurementContractError(parsed.error)
  const { units, independence_declared, threshold, error_per_direction } = parsed.data

  // Step 1.
  const count = units.length
  const cases = total(units, (unit) => unit.cases)
  const largest = largestSize(units)
  const slots = count * largest
  const ratio = slots / cases
  // Step 3.
  const error = -Math.expm1(-error_per_direction / 2)
  // Step 5. The closed forms are the same in the two methods.
  const upperLimit = (events: number) =>
    largest === 1 && events > 0 && events < count
      ? binomialUpper(events, count, error)
      : groupUpper(events / slots, count, error)
  // Step 6. Move the limit outward first. Then multiply by the size ratio.
  const scaledHigh = (limit: number) => Math.min(1, ratio * (limit + OUTWARD))
  const scaledLow = (limitOfRest: number) => Math.max(0, ratio * (1 - limitOfRest - OUTWARD))
  const high = (events: number) => scaledHigh(upperLimit(events))
  const low = (events: number) => scaledLow(upperLimit(slots - events))
  // B(n) is the lower bound of n units if all cases improve. If all cases regress, the upper bound
  // is -B(n). For the planned number of units, these are the two extra runs of step 8.
  const restShare = (slots - cases) / slots
  const best = (size: number) =>
    scaledLow(groupUpper(restShare, size, error)) - scaledHigh(groupUpper(0, size, error))

  const lowest = total(units, (unit) => unit.lowest)
  const highest = total(units, (unit) => unit.highest)
  const profile = {
    // Step 2. Only the planned sizes choose the method.
    method: largest === 1 ? CASE_METHOD : GROUP_METHOD,
    independent_units: count,
    planned_cases: cases,
    size_ratio: ratio,
    estimate: lowest === highest ? lowest / cases : null,
    minimum_units_at_or_above: smallestCount((size) => best(size) >= threshold),
    minimum_units_below: smallestCount((size) => -best(size) < threshold),
  } as const

  // Step 8, line 1.
  if (independence_declared !== true)
    return {
      ...profile,
      state: "withheld",
      reason: "independence_not_declared",
      lower: null,
      upper: null,
    }
  // Steps 4 and 7.
  const lower =
    low(total(units, (unit) => Math.max(unit.lowest, 0))) -
    high(total(units, (unit) => Math.max(-unit.lowest, 0)))
  const upper =
    high(total(units, (unit) => Math.max(unit.highest, 0))) -
    low(total(units, (unit) => Math.max(-unit.highest, 0)))
  const measured = { ...profile, lower, upper }
  // Step 8, lines 2 to 5.
  if (lower >= threshold) return { ...measured, state: "at_or_above", reason: null }
  if (upper < threshold) return { ...measured, state: "below", reason: null }
  const outOfReach = best(count) < threshold || -best(count) >= threshold
  return {
    ...measured,
    state: "withheld",
    reason: outOfReach ? "too_few_independent_units" : "interval_crosses_threshold",
  }
}

// One plain check for each unit. An object schema for each unit is too slow for a million units.
function isUnit(value: unknown): boolean {
  const { cases, lowest, highest } = (value ?? {}) as Partial<Unit>
  return (
    isInteger(cases) &&
    isInteger(lowest) &&
    isInteger(highest) &&
    cases >= 1 &&
    -cases <= lowest &&
    lowest <= highest &&
    highest <= cases
  )
}

function isInteger(value: unknown): value is number {
  return Number.isSafeInteger(value)
}

function total(units: readonly Unit[], value: (unit: Unit) => number): number {
  return units.reduce((sum, unit) => sum + value(unit), 0)
}

function largestSize(units: readonly Unit[]): number {
  return units.reduce((largest, unit) => Math.max(largest, unit.cases), 0)
}

/** The rate for which `events` or fewer of `trials` have the probability `error`. */
function binomialUpper(events: number, trials: number, error: number): number {
  return lastRate(events / trials, (rate) => binomialAtMost(events, trials, rate) > error)
}

/**
 * P(X <= events) relative to the mass at `events`. The sums stop at terms that cannot change them,
 * so the work grows with the standard deviation. The reliability module forms all masses, which is
 * too slow for the many rates of this search.
 */
function binomialAtMost(events: number, trials: number, rate: number): number {
  const odds = rate / (1 - rate)
  let atMost = 1
  for (let k = events, mass = 1; k > 0 && mass > atMost * Number.EPSILON; k -= 1) {
    mass *= k / ((trials - k + 1) * odds)
    atMost += mass
  }
  let above = 0
  for (let k = events, mass = 1; k < trials && mass > above * Number.EPSILON; k += 1) {
    mass *= ((trials - k) * odds) / (k + 1)
    above += mass
  }
  return atMost / (atMost + above)
}

/** The rate above `share` for which `units` times the divergence is ln(1 / error). */
function groupUpper(share: number, units: number, error: number): number {
  if (share === 0) return -Math.expm1(Math.log(error) / units)
  if (share === 1) return 1
  const budget = -Math.log(error) / units
  return lastRate(share, (rate) => {
    // The two logarithms almost cancel for many units. This form of the divergence keeps the digits.
    const step = rate - share
    const divergence =
      -share * Math.log1p(step / share) - (1 - share) * Math.log1p(-step / (1 - share))
    return divergence < budget
  })
}

/** Bisect from `inside` to 1 until no number is between the two ends. Give the outer end. */
function lastRate(start: number, isInside: (rate: number) => boolean): number {
  let inside = start
  let outside = 1
  for (;;) {
    const middle = (inside + outside) / 2
    if (middle <= inside || middle >= outside) return outside
    if (isInside(middle)) inside = middle
    else outside = middle
  }
}

/** The smallest unit count for a condition that stays true when the count increases. */
function smallestCount(isReached: (units: number) => boolean): number | null {
  let reached = 1
  while (!isReached(reached)) {
    reached *= 2
    if (reached > MAX_UNITS) return null
  }
  let missed = Math.floor(reached / 2)
  while (reached - missed > 1) {
    const middle = Math.floor((missed + reached) / 2)
    if (isReached(middle)) reached = middle
    else missed = middle
  }
  return reached
}
