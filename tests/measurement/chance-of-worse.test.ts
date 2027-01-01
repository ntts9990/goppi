import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"

import {
  type MeasurementPolicyV2,
  MeasurementPolicyV2Schema,
} from "../../src/measurement/policy.js"
import { readImprovementRule } from "../../src/measurement/provider-claims.js"
import { createProviderFixture } from "./fixed-horizon-fixtures.js"

/** The numbers of docs/REPORT_SCHEMA.md, "How often `worse` occurs by chance", counted again. */
const PAIRS = 12
const section = readFileSync(new URL("../../docs/REPORT_SCHEMA.md", import.meta.url), "utf8")
  .split("#### How often `worse` occurs by chance\n")[1]
  ?.split("\n#")[0]

const fixture = createProviderFixture({ minimumPairs: PAIRS }).request.policy
const V2 = MeasurementPolicyV2Schema.parse({
  ...fixture,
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

it("names the pairs, the alpha and the minimum improvement that this test uses", () => {
  const { alpha, minimum_pairs } = V2.fixed_horizon

  expect(section).toContain(`${minimum_pairs} complete pairs in each stage and alpha ${alpha}:`)
  expect(section).toContain(
    `| \`${V2.schema}\` (score interval, minimum improvement ${V2.fixed_horizon.minimum_meaningful_improvement}) |`,
  )
})

describe.each([["goppi.measurement_policy.v2", V2]] as const)(
  "the chance of a wrong `worse` with %s",
  (schema, policy) => {
    const oneStage = chanceOfDecline(policy, new Array<number>(PAIRS).fill(0.5))

    it("is the number in the document", () => {
      const row = section?.split("\n").find((line) => line.startsWith(`| \`${schema}\``))

      expect(policy.schema).toBe(schema)
      expect(row?.match(/\d+\.\d+%/gu)).toEqual([
        percent(oneStage + oneStage ** 2),
        percent(1 - (1 - oneStage) ** 2),
      ])
      expect(section).toContain(`For one stage, the probability is ${percent(oneStage)} `)
    })

    it("is highest when each case passes half of the time", () => {
      // The chance is linear in `p * (1 - p)` of each case, so its maximum has only the values 0
      // and 1/4. A case that always gives the same result has the value 0.
      for (let certain = 1; certain <= PAIRS; certain += 1) {
        const rates = Array.from({ length: PAIRS }, (_, index) => (index < certain ? 1 : 0.5))
        expect(chanceOfDecline(policy, rates)).toBeLessThanOrEqual(oneStage)
      }
      // Rates between them, different for each case.
      const mixed = Array.from({ length: PAIRS }, (_, index) => (index + 1) / (PAIRS + 1))
      expect(chanceOfDecline(policy, mixed)).toBeLessThan(oneStage)
    })
  },
)

/**
 * The probability that one stage meets the improvement rule with the two arms exchanged, when both
 * arms pass each case with the same probability and all results are independent.
 */
function chanceOfDecline(policy: MeasurementPolicyV2, passRates: readonly number[]): number {
  // The probability of each number of wins and losses, one case after the other.
  let chances = new Map([["0,0", 1]])
  for (const rate of passRates) {
    const differs = rate * (1 - rate)
    const next = new Map<string, number>()
    for (const [key, chance] of chances) {
      const [wins = 0, losses = 0] = key.split(",").map(Number)
      for (const [to, share] of [
        [`${wins + 1},${losses}`, differs],
        [`${wins},${losses + 1}`, differs],
        [key, 1 - 2 * differs],
      ] as const)
        next.set(to, (next.get(to) ?? 0) + chance * share)
    }
    chances = next
  }
  let total = 0
  for (const [key, chance] of chances) {
    const [wins = 0, losses = 0] = key.split(",").map(Number)
    const exchanged = {
      fail_fail: 0,
      pass_pass: passRates.length - wins - losses,
      fail_pass: losses,
      pass_fail: wins,
    }
    if (
      readImprovementRule({ counts: exchanged, observed_pairs: passRates.length }, policy) ===
      "pass"
    )
      total += chance
  }
  return total
}

function percent(value: number): string {
  return `${(value * 100).toFixed(2)}%`
}
