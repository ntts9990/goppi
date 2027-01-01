import { tangoScoreInterval } from "./fixed-horizon.js"
import type { MeasurementPolicyV2 } from "./policy.js"

/**
 * The fewest complete pairs with which each criterion of a policy can pass. `minimum_pairs` is a
 * separate condition and has no effect here. Infinity means that no number of pairs is enough.
 */
export function leastPassingPairs(policy: MeasurementPolicyV2): Readonly<{
  improvement: number
  non_inferiority: number
  non_inferiority_without_change: number
}> {
  const { alpha, non_inferiority_margin: margin } = policy.fixed_horizon
  // No result is better than a favorable change in every pair.
  const bestLimit = (pairs: number) => lowerLimit(pairs, pairs, alpha)
  return {
    improvement: fewest(
      (pairs) => bestLimit(pairs) > policy.fixed_horizon.minimum_meaningful_improvement,
    ),
    non_inferiority: fewest((pairs) => bestLimit(pairs) > -margin),
    non_inferiority_without_change: fewest(
      (pairs) => largestDecreaseWithoutChange(pairs, alpha) < margin,
    ),
  }
}

/** The largest decrease that the Tango interval still contains when no pair changes. */
export function largestDecreaseWithoutChange(pairs: number, alpha: number): number {
  return -lowerLimit(pairs, 0, alpha)
}

function lowerLimit(pairs: number, favorable: number, alpha: number): number {
  return tangoScoreInterval(
    { fail_fail: pairs - favorable, fail_pass: favorable, pass_fail: 0, pass_pass: 0 },
    2 * alpha,
  ).low
}

/** Every pair of the result is of one kind, so more pairs never stop a pass. */
function fewest(passes: (pairs: number) => boolean): number {
  let failing = 0
  let passing = Number.MAX_SAFE_INTEGER
  if (!passes(passing)) return Number.POSITIVE_INFINITY
  while (passing - failing > 1) {
    const middle = failing + Math.floor((passing - failing) / 2)
    if (passes(middle)) passing = middle
    else failing = middle
  }
  return passing
}
