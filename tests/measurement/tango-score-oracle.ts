/** 95% quantile of the standard normal distribution. */
export const Z_95 = 1.6448536269514722

/**
 * Score of a paired table at one difference. The nuisance estimate comes from a numerical search
 * on the likelihood derivative, not from the closed form that the product uses.
 */
export function directScore(
  total: number,
  failPass: number,
  passFail: number,
  threshold: number,
): number {
  const nuisance = constrainedNuisance(total, failPass, passFail, threshold)
  const variance = total * (2 * nuisance + threshold - threshold ** 2)
  const numerator = failPass - passFail - total * threshold
  if (variance <= 0) return numerator >= 0 ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY
  return numerator / Math.sqrt(variance)
}

function constrainedNuisance(
  total: number,
  failPass: number,
  passFail: number,
  threshold: number,
): number {
  let lower = Math.max(0, -threshold)
  let upper = (1 - threshold) / 2
  const concordant = total - failPass - passFail
  if (likelihoodDerivative(lower, failPass, passFail, concordant, threshold) <= 0) return lower
  if (likelihoodDerivative(upper, failPass, passFail, concordant, threshold) >= 0) return upper
  for (let iteration = 0; iteration < 100; iteration += 1) {
    const middle = (lower + upper) / 2
    if (likelihoodDerivative(middle, failPass, passFail, concordant, threshold) > 0) lower = middle
    else upper = middle
  }
  return (lower + upper) / 2
}

function likelihoodDerivative(
  nuisance: number,
  failPass: number,
  passFail: number,
  concordant: number,
  threshold: number,
): number {
  return (
    positiveRatio(failPass, nuisance + threshold) +
    positiveRatio(passFail, nuisance) -
    positiveRatio(2 * concordant, 1 - 2 * nuisance - threshold)
  )
}

function positiveRatio(count: number, denominator: number): number {
  if (count === 0) return 0
  if (denominator <= 0) return Number.POSITIVE_INFINITY
  return count / denominator
}
