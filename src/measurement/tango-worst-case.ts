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
  const { pairs, threshold } = criterion
  if (!Number.isInteger(pairs) || pairs < 1 || pairs > WORST_CASE_MAXIMUM_PAIRS)
    throw new RangeError(`pairs must be an integer from 1 to ${WORST_CASE_MAXIMUM_PAIRS}`)

  // No value inside a segment exceeds its largest coefficient. Its end coefficients are values
  // that the pass probability reaches, so the largest end is a lower bound on the maximum.
  let reached = 0
  const open = [bernsteinCoefficients(pairs, threshold, leastPassingFavorable(criterion))]
  for (let examined = 0; examined < MAXIMUM_SEGMENTS; examined += 1) {
    const segment = open.pop()
    if (segment === undefined) break
    reached = Math.max(reached, segment[0] ?? 0, segment.at(-1) ?? 0)
    if (Math.max(...segment) > reached * (1 + MARGIN / 2)) open.push(...splitInHalf(segment))
  }
  return Math.min(1, Math.max(reached, ...open.flat()) * (1 + MARGIN))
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
