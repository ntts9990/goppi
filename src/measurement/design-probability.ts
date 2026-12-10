// Start at the mode so tail probabilities do not depend on an underflowed P(X=0).
export function binomialMasses(trials: number, probability: number): readonly number[] {
  const masses = Array<number>(trials + 1).fill(0)
  if (probability === 0 || probability === 1) {
    masses[probability === 0 ? 0 : trials] = 1
    return masses
  }
  const mode = Math.floor((trials + 1) * probability)
  masses[mode] = 1
  let mass = 1
  for (let successes = mode; successes > 0; successes -= 1) {
    mass *= (successes / (trials - successes + 1)) * ((1 - probability) / probability)
    masses[successes - 1] = mass
  }
  mass = 1
  for (let successes = mode; successes < trials; successes += 1) {
    mass *= ((trials - successes) / (successes + 1)) * (probability / (1 - probability))
    masses[successes + 1] = mass
  }
  const total = masses.reduce((sum, value) => sum + value, 0)
  return masses.map((value) => value / total)
}
