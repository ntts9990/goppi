import { binomialMasses } from "./design-probability.js"
import { tangoScoreInterval } from "./fixed-horizon.js"

/** The calculation accepts at most this many pairs, which limits its work. */
export const WORST_CASE_MAXIMUM_PAIRS = 200

/** Relative margin. One half ends the search; the other half covers floating-point rounding. */
const MARGIN = 1e-9
/** Limits the work. A search that reaches it returns a less precise value, still an upper bound. */
const MAXIMUM_SEGMENTS = 1_000

type TangoCriterion = Readonly<{ pairs: number; alpha: number; threshold: number }>

/**
 * Upper bound on the probability that `tangoScoreInterval(counts, 2 * alpha).low > threshold`
 * holds when the true difference is not above `threshold`. All complete pairs must be independent
 * and have the same outcome probabilities, as in a random sample of cases from one population.
 * A fixed set of cases, each with its own probabilities, can pass more often than this value.
 *
 * Within that assumption, it covers every discordance rate. It is never below the true maximum,
 * and above it by approximately one part in a billion. docs/TANGO_DESIGN_DIAGNOSTICS.md gives the
 * method, the proof and an example outside the assumption.
 */
export function worstCasePassProbability(criterion: TangoCriterion): number {
  const { pairs, alpha, threshold } = criterion
  if (!Number.isInteger(pairs) || pairs < 1 || pairs > WORST_CASE_MAXIMUM_PAIRS)
    throw new RangeError(`pairs must be an integer from 1 to ${WORST_CASE_MAXIMUM_PAIRS}`)
  if (!Number.isFinite(alpha) || alpha <= 0 || alpha >= 0.5)
    throw new RangeError("alpha must be above 0 and below 0.5")
  if (!Number.isFinite(threshold) || Math.abs(threshold) >= 1)
    throw new RangeError("threshold must be above -1 and below 1")
  return Math.min(
    1,
    bernsteinMaximum(bernsteinCoefficients(pairs, threshold, leastPassingFavorable(criterion))),
  )
}

/**
 * The pair count with the highest worst case. The value rises and falls with the count, so the
 * ends of a range do not show it. Each count has its own calculation. No count has no value.
 */
export function highestWorstCase(
  counts: readonly number[],
  criterion: Omit<TangoCriterion, "pairs">,
): Readonly<{ pairs: number; probability: number }> | undefined {
  let highest: Readonly<{ pairs: number; probability: number }> | undefined
  for (const pairs of counts) {
    const probability = worstCasePassProbability({ ...criterion, pairs })
    if (highest === undefined || probability > highest.probability) highest = { pairs, probability }
  }
  return highest
}

/**
 * Upper bound on the maximum of a polynomial from 0 to 1. Its Bernstein coefficients must not be
 * negative. No known design reaches the segment limit, so only a test gives a lower one.
 */
export function bernsteinMaximum(
  coefficients: readonly number[],
  maximumSegments: number = MAXIMUM_SEGMENTS,
): number {
  // No value inside a segment exceeds its largest coefficient. Its end coefficients are values
  // that the polynomial reaches, so the largest end is a lower bound on the maximum.
  let reached = 0
  const open = [coefficients]
  for (let examined = 0; examined < maximumSegments; examined += 1) {
    const segment = open.pop()
    if (segment === undefined) break
    reached = Math.max(reached, segment[0] ?? 0, segment.at(-1) ?? 0)
    if (largest(segment) > reached * (1 + MARGIN / 2)) open.push(...splitInHalf(segment))
  }
  return Math.max(reached, largest(open.map(largest))) * (1 + MARGIN)
}

/** `Math.max(...values)` throws when there are too many values for the arguments of one call. */
function largest(values: readonly number[]): number {
  return values.reduce((highest, value) => Math.max(highest, value), 0)
}

/**
 * The least favorable count that passes, for each unfavorable count. One more favorable or one
 * fewer unfavorable pair never stops a pass, so one walk along the edge finds the passing set.
 */
function leastPassingFavorable({ pairs, alpha, threshold }: TangoCriterion): readonly number[] {
  let favorable = 0
  return Array.from({ length: pairs + 1 }, (_, unfavorable) => {
    while (
      favorable + unfavorable <= pairs &&
      tangoScoreInterval(
        {
          fail_fail: pairs - favorable - unfavorable,
          fail_pass: favorable,
          pass_fail: unfavorable,
          pass_pass: 0,
        },
        2 * alpha,
      ).low <= threshold
    )
      favorable += 1
    return favorable
  })
}

/**
 * At a true difference of `threshold`, each pair is a mixture of two extremes: the lowest possible
 * discordance, |threshold|, and full discordance. Coefficient k is the pass probability when
 * exactly k pairs come from the second extreme. These are the Bernstein coefficients of the pass
 * probability as a polynomial in the mixing weight.
 */
function bernsteinCoefficients(
  pairs: number,
  threshold: number,
  leastFavorable: readonly number[],
): readonly number[] {
  const passes = (favorable: number, unfavorable: number) =>
    favorable >= (leastFavorable[unfavorable] ?? Number.POSITIVE_INFINITY)
  return Array.from({ length: pairs + 1 }, (_, discordant) => {
    const others = binomialMasses(pairs - discordant, Math.abs(threshold))
    return binomialMasses(discordant, (1 + threshold) / 2).reduce((total, mass, favorable) => {
      const unfavorable = discordant - favorable
      const passing = others.reduce(
        (sum, otherMass, extra) =>
          (
            threshold > 0
              ? passes(favorable + extra, unfavorable)
              : passes(favorable, unfavorable + extra)
          )
            ? sum + otherMass
            : sum,
        0,
      )
      return total + mass * passing
    }, 0)
  })
}

/** De Casteljau subdivision at the middle. It only averages, so rounding errors do not grow. */
function splitInHalf(segment: readonly number[]): readonly (readonly number[])[] {
  const left: number[] = []
  const right: number[] = []
  let row = segment
  while (row.length > 0) {
    left.push(row[0] ?? 0)
    right.push(row.at(-1) ?? 0)
    row = row.slice(1).map((value, index) => ((row[index] ?? 0) + value) / 2)
  }
  return [left, right.reverse()]
}
