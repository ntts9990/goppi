import { describe, expect, it } from "vitest"

import type { PairedBinaryCounts } from "../../src/measurement/paired.js"
import { MeasurementPolicyV2Schema } from "../../src/measurement/policy.js"
import { measureStableBinary } from "../../src/measurement/provider.js"
import { readImprovementRule } from "../../src/measurement/provider-claims.js"
import { createProviderFixture } from "./fixed-horizon-fixtures.js"

const PAIRS = 12

/** The built-in example design: 12 pairs, alpha 0.05, criterion 0.05. */
const DECLARED = MeasurementPolicyV2Schema.parse({
  ...createProviderFixture().request.policy,
  schema: "goppi.measurement_policy.v2",
  primary_metric: {
    kind: "paired_binary_task_success_rate",
    success_source: "independent_verifier",
    analysis_unit: "case",
    contrast: "candidate_minus_baseline",
  },
  fixed_horizon: {
    alpha: 0.05,
    minimum_meaningful_improvement: 0.05,
    non_inferiority_margin: 0.1,
    minimum_pairs: PAIRS,
  },
})

const LEGACY = MeasurementPolicyV2Schema.parse({
  ...createProviderFixture({ minimumPairs: PAIRS }).request.policy,
})

const POLICIES = [
  // The smallest number of candidate wins, with no loss, that meets each rule at 12 pairs.
  { name: "declared criterion", policy: DECLARED, boundary: 4 },
  { name: "mid-p", policy: LEGACY, boundary: 4 },
] as const

describe.each(POLICIES)(
  "improvement rule ($name) in the two directions",
  ({ policy, boundary }) => {
    it("is met at the pass boundary and not met one win below it", () => {
      expect(read(wins(boundary), policy)).toBe("pass")
      expect(read(wins(boundary - 1), policy)).not.toBe("pass")
    })

    it("exchanges its result when the two arms are exchanged, on each side of the boundary", () => {
      for (const count of [boundary, boundary - 1]) {
        const better = wins(count)
        const worse = exchangeArms(better)

        // The same function reads the two directions. Only the arms change.
        expect(read(exchangeArms(worse), policy)).toBe(read(better, policy))
        expect(read(worse, policy)).not.toBe("pass")
        expect(read(exchangeArms(better), policy)).toBe(read(worse, policy))
      }
      expect(read(exchangeArms(exchangeArms(wins(boundary))), policy)).toBe("pass")
      expect(read(exchangeArms(exchangeArms(wins(boundary - 1))), policy)).not.toBe("pass")
    })

    it("is never met in the two directions for one set of counts", () => {
      for (const counts of everyCounts()) {
        const forward = read(counts, policy) === "pass"
        const exchanged = read(exchangeArms(counts), policy) === "pass"
        expect(forward && exchanged, JSON.stringify(counts)).toBe(false)
      }
    })

    it("is not met below the minimum pairs in either direction", () => {
      const short = { pass_pass: 0, pass_fail: 0, fail_pass: PAIRS - 1, fail_fail: 0 }

      expect(read(short, policy)).toBe("not_measured")
      expect(read(exchangeArms(short), policy)).toBe("not_measured")
    })

    it("reads the same value as the sealed held-in claim", () => {
      for (const count of [boundary, boundary - 1]) {
        for (const counts of [wins(count), exchangeArms(wins(count))]) {
          const sealed = measureStableBinary({
            ...createProviderFixture({ stage: "held_in", pairs: pairsOf(counts) }),
            request: {
              ...createProviderFixture({ stage: "held_in", pairs: pairsOf(counts) }).request,
              policy,
            },
          })
          const claim = sealed.measurement.claims.find(
            (item) => item.claim_id === "target_improvement",
          )

          expect(claim?.read, JSON.stringify(counts)).toBe(read(counts, policy))
        }
      }
    })
  },
)

describe("improvement rule (mid-p) at each alpha that a stage can seal", () => {
  // The two one-sided mid-p values of one set of counts add up to 1. So an alpha below 0.5 cannot
  // pass the two directions. A measurement receipt does not seal an alpha of 0.5 or more.
  it.each([0.01, 0.05, 0.25, 0.49])("is never met in the two directions at alpha %s", (alpha) => {
    const policy = MeasurementPolicyV2Schema.parse({
      ...LEGACY,
      fixed_horizon: { ...LEGACY.fixed_horizon, alpha, minimum_pairs: 1 },
    })
    for (const counts of everyCounts()) {
      const forward = read(counts, policy) === "pass"
      const exchanged = read(exchangeArms(counts), policy) === "pass"
      expect(forward && exchanged, JSON.stringify(counts)).toBe(false)
    }
  })
})

function read(counts: PairedBinaryCounts, policy: (typeof POLICIES)[number]["policy"]) {
  const observedPairs = counts.pass_pass + counts.pass_fail + counts.fail_pass + counts.fail_fail
  return readImprovementRule({ counts, observed_pairs: observedPairs }, policy)
}

/** The candidate wins `count` pairs and loses none. Each other pair passes in the two arms. */
function wins(count: number): PairedBinaryCounts {
  return { pass_pass: PAIRS - count, pass_fail: 0, fail_pass: count, fail_fail: 0 }
}

function exchangeArms(counts: PairedBinaryCounts): PairedBinaryCounts {
  return { ...counts, pass_fail: counts.fail_pass, fail_pass: counts.pass_fail }
}

function everyCounts(): readonly PairedBinaryCounts[] {
  const all: PairedBinaryCounts[] = []
  for (let failPass = 0; failPass <= PAIRS; failPass += 1)
    for (let passFail = 0; passFail <= PAIRS - failPass; passFail += 1)
      for (let failFail = 0; failFail <= PAIRS - failPass - passFail; failFail += 1)
        all.push({
          pass_pass: PAIRS - failPass - passFail - failFail,
          pass_fail: passFail,
          fail_pass: failPass,
          fail_fail: failFail,
        })
  return all
}

function pairsOf(counts: PairedBinaryCounts): readonly (readonly [boolean, boolean])[] {
  return [
    ...Array.from({ length: counts.pass_pass }, () => [true, true] as const),
    ...Array.from({ length: counts.pass_fail }, () => [true, false] as const),
    ...Array.from({ length: counts.fail_pass }, () => [false, true] as const),
    ...Array.from({ length: counts.fail_fail }, () => [false, false] as const),
  ]
}
