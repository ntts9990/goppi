import { describe, expect, it } from "vitest"

import { exactMcNemar, tangoScoreInterval } from "../../src/measurement/fixed-horizon.js"

describe("fixed-seed calibration", () => {
  it.each([
    [4, 0.0625],
    [7, 0.0625],
    [12, 0.072998046875],
    [30, 0.04936857335269451],
  ])("exactly enumerates directional mid-p Type-I at discordance m=%i", (discordant, expected) => {
    // Given
    const alpha = 0.05

    // When
    const typeIError = conditionalDirectionalMidPTypeI(discordant, alpha)

    // Then
    expect(typeIError).toBeCloseTo(expected, 14)
  })

  it("pins the exact Tango boundary rejection probability without Monte Carlo", () => {
    // Given
    const design = {
      cases: 80,
      fail_pass_probability: 0.05,
      pass_fail_probability: 0.15,
      concordant_probability: 0.8,
      margin: 0.1,
      two_sided_alpha: 0.1,
    }

    // When
    const typeIError = exactTangoBoundaryTypeI(design)

    // Then
    expect(typeIError).toBeCloseTo(0.04650577123997735, 14)
  })
})

function conditionalDirectionalMidPTypeI(discordant: number, alpha: number): number {
  let probability = 0
  for (let failPass = 0; failPass <= discordant; failPass += 1) {
    const rejects =
      exactMcNemar({
        fail_pass: failPass,
        pass_fail: discordant - failPass,
      }).mid_p_value <= alpha
    if (rejects) probability += binomialMass(discordant, failPass, 0.5)
  }
  return probability
}

function exactTangoBoundaryTypeI(
  design: Readonly<{
    cases: number
    fail_pass_probability: number
    pass_fail_probability: number
    concordant_probability: number
    margin: number
    two_sided_alpha: number
  }>,
): number {
  let probability = 0
  for (let failPass = 0; failPass <= design.cases; failPass += 1) {
    for (let passFail = 0; passFail <= design.cases - failPass; passFail += 1) {
      const concordant = design.cases - failPass - passFail
      const rejects =
        tangoScoreInterval(
          { fail_fail: concordant, fail_pass: failPass, pass_fail: passFail, pass_pass: 0 },
          design.two_sided_alpha,
        ).low > -design.margin
      if (rejects) {
        probability += trinomialMass(
          design.cases,
          failPass,
          passFail,
          concordant,
          design.fail_pass_probability,
          design.pass_fail_probability,
          design.concordant_probability,
        )
      }
    }
  }
  return probability
}

function binomialMass(trials: number, successes: number, probability: number): number {
  return Math.exp(
    logFactorial(trials) -
      logFactorial(successes) -
      logFactorial(trials - successes) +
      successes * Math.log(probability) +
      (trials - successes) * Math.log1p(-probability),
  )
}

function trinomialMass(
  trials: number,
  first: number,
  second: number,
  third: number,
  firstProbability: number,
  secondProbability: number,
  thirdProbability: number,
): number {
  return Math.exp(
    logFactorial(trials) -
      logFactorial(first) -
      logFactorial(second) -
      logFactorial(third) +
      first * Math.log(firstProbability) +
      second * Math.log(secondProbability) +
      third * Math.log(thirdProbability),
  )
}

function logFactorial(value: number): number {
  let total = 0
  for (let factor = 2; factor <= value; factor += 1) total += Math.log(factor)
  return total
}
