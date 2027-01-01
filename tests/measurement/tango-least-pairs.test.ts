import { describe, expect, it } from "vitest"

import {
  type MeasurementPolicyV2,
  MeasurementPolicyV2Schema,
} from "../../src/measurement/policy.js"
import { measureStableBinary } from "../../src/measurement/provider.js"
import {
  largestDecreaseWithoutChange,
  leastPassingPairs,
} from "../../src/measurement/tango-least-pairs.js"
import { createProviderFixture } from "./fixed-horizon-fixtures.js"
import { Z_95 } from "./tango-score-oracle.js"

type Results = readonly (readonly [baseline: boolean, candidate: boolean])[]

const BEST = [false, true] as const
const UNCHANGED = [true, true] as const
const POLICIES = [0.01, 0.025, 0.05, 0.2].flatMap((alpha) =>
  [0.05, 0.1, 0.2, 0.5].map((threshold) => ({ alpha, threshold })),
)

describe("fewest pairs with which a criterion can pass", () => {
  it.each([
    [0.05, 52],
    [0.1, 25],
    [0.2, 11],
  ])("needs for margin %d and no changed pair %d pairs", (threshold, pairs) => {
    expect(leastPassingPairs(policy({ threshold })).non_inferiority_without_change).toBe(pairs)
  })

  it("agrees with the closed form when no pair changes", () => {
    // Without a discordant pair, the lower Tango limit is -z^2 / (n + z^2).
    for (let pairs = 1; pairs <= 300; pairs += 1)
      expect(largestDecreaseWithoutChange(pairs, 0.05)).toBeCloseTo(
        Z_95 ** 2 / (pairs + Z_95 ** 2),
        10,
      )
    for (const threshold of [0.001, 0.01, 0.03, 0.05, 0.1, 0.15, 0.2, 0.5, 0.9])
      expect(leastPassingPairs(policy({ threshold })).non_inferiority_without_change).toBe(
        Math.floor((Z_95 ** 2 * (1 - threshold)) / threshold) + 1,
      )
  })

  it("has no number of pairs for a margin of zero", () => {
    // The policy schema refuses this margin. The calculation must not name a number for it.
    const { fixed_horizon: horizon, ...rest } = policy({})
    const zero = { ...rest, fixed_horizon: { ...horizon, non_inferiority_margin: 0 } }

    expect(leastPassingPairs(zero as MeasurementPolicyV2).non_inferiority_without_change).toBe(
      Number.POSITIVE_INFINITY,
    )
  })

  it.each(POLICIES)(
    "agrees with the verdict for policy v2, alpha $alpha and threshold $threshold",
    (declared) => {
      const measured = policy(declared)
      const least = leastPassingPairs(measured)
      for (const [count, claim, result] of [
        [least.improvement, "target_improvement", BEST],
        [least.non_inferiority, "non_regression", BEST],
        [least.non_inferiority_without_change, "non_regression", UNCHANGED],
      ] as const) {
        const read = (pairs: number) =>
          verdict(
            measured,
            claim,
            Array.from({ length: pairs }, () => result),
          )
        expect(read(count)).toBe("pass")
        if (count > 1) expect(read(count - 1)).not.toBe("pass")
      }
    },
  )

  it.each([
    { claim: "target_improvement", key: "improvement" },
    { claim: "non_regression", key: "non_inferiority" },
  ] as const)(
    "finds no result that passes $claim of policy v2 with fewer pairs",
    ({ claim, key }) => {
      const measured = policy({ alpha: 0.01, threshold: 0.3 })
      const least = leastPassingPairs(measured)[key]
      let results = 0
      for (let pairs = 1; pairs < least; pairs += 1)
        for (let favorable = 0; favorable <= pairs; favorable += 1)
          for (let unfavorable = 0; favorable + unfavorable <= pairs; unfavorable += 1) {
            results += 1
            const outcome = Array.from({ length: pairs }, (_, index) =>
              index < favorable
                ? BEST
                : index < favorable + unfavorable
                  ? ([true, false] as const)
                  : UNCHANGED,
            )
            expect(verdict(measured, claim, outcome)).not.toBe("pass")
          }
      expect(results).toBeGreaterThan(5)
    },
  )
})

function policy({
  alpha = 0.05,
  threshold = 0.1,
}: Readonly<{ alpha?: number; threshold?: number }>): MeasurementPolicyV2 {
  const { policy: base } = createProviderFixture().request
  const horizon = {
    alpha,
    minimum_meaningful_improvement: threshold,
    non_inferiority_margin: threshold,
    minimum_pairs: 1,
  }
  return MeasurementPolicyV2Schema.parse({
    ...base,
    schema: "goppi.measurement_policy.v2",
    primary_metric: {
      kind: "paired_binary_task_success_rate",
      success_source: "independent_verifier",
      analysis_unit: "case",
      contrast: "candidate_minus_baseline",
    },
    fixed_horizon: horizon,
  })
}

/** The read that a run with these complete results gets. */
function verdict(
  measured: MeasurementPolicyV2,
  claim: "target_improvement" | "non_regression",
  results: Results,
) {
  const fixture = createProviderFixture({
    stage: claim === "target_improvement" ? "held_in" : "held_out",
    pairs: results,
  })
  const { measurement } = measureStableBinary({
    ...fixture,
    request: { ...fixture.request, policy: measured },
  })
  return measurement.claims.find((item) => item.claim_id === claim)?.read
}
