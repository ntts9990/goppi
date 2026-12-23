import { describe, expect, it } from "vitest"

import { tangoScoreInterval } from "../../src/measurement/fixed-horizon.js"
import { worstCasePassProbability } from "../../src/measurement/tango-worst-case.js"
import { directScore, Z_95 } from "./tango-score-oracle.js"

const ALPHA = 0.05
const THRESHOLDS = [0.05, 0.1, -0.1, -0.15, -0.2] as const
// Percentages at alpha 0.05, one column for each threshold. Four cells look one tenth lower than
// a table that was rounded twice: 4.3484 is 4.35 with two decimals and 4.3 with one, not 4.4.
const WORST_CASE_PERCENTAGES = [
  [1, "0.00", "0.00", "0.00", "0.00", "0.00"],
  [2, "0.00", "0.00", "0.00", "18.06", "16.00"],
  [3, "14.47", "0.00", "9.11", "9.83", "8.19"],
  [4, "7.60", "9.15", "5.16", "7.19", "5.64"],
  [5, "4.98", "6.28", "7.56", "10.77", "8.70"],
  [6, "4.35", "5.75", "6.92", "6.60", "7.17"],
  [8, "5.78", "6.32", "8.85", "6.71", "6.03"],
  [12, "5.86", "5.07", "6.18", "8.13", "6.87"],
  [20, "6.26", "7.46", "5.80", "5.71", "6.92"],
  [30, "6.08", "8.70", "7.14", "5.50", "5.50"],
  [80, "6.26", "5.69", "5.19", "5.34", "5.65"],
] as const

describe("worst-case pass probability of a Tango criterion", () => {
  it.each(WORST_CASE_PERCENTAGES)("gives the published values for %i pairs", (pairs, ...cells) => {
    expect(THRESHOLDS.map((threshold) => (worstCase(pairs, threshold) * 100).toFixed(2))).toEqual(
      cells,
    )
  })

  it.each(
    WORST_CASE_PERCENTAGES.flatMap(([pairs]) =>
      THRESHOLDS.map((threshold) => ({ pairs, threshold })),
    ),
  )("agrees with an independent search for $pairs pairs at $threshold", (design) => {
    const value = worstCase(design.pairs, design.threshold)
    const searched = searchMaximum(design.pairs, design.threshold)

    expect(value).toBeGreaterThanOrEqual(searched)
    expect(value).toBeLessThanOrEqual(searched * (1 + 1e-7))
  })

  it("is not below the maximum that a grid of discordance rates misses", () => {
    const tables = passingTables(80, 0.1)
    const onGrid = Math.max(
      ...discordanceGrid(0.1, 500).map((rate) => boundaryProbability(tables, 0.1, rate)),
    )

    expect((onGrid * 100).toFixed(4)).toBe("5.6879")
    expect((worstCase(80, 0.1) * 100).toFixed(4)).toBe("5.6881")
  })

  it.each([
    [3, 0.05],
    [5, -0.15],
    [12, 0.1],
    [30, -0.1],
  ] as const)(
    "covers every true difference below the threshold for %i pairs at %d",
    (pairs, threshold) => {
      const tables = passingTables(pairs, threshold)
      const value = worstCase(pairs, threshold)
      const steps = 60
      let checked = 0
      for (let favorable = 0; favorable <= steps; favorable += 1) {
        for (let unfavorable = 0; favorable + unfavorable <= steps; unfavorable += 1) {
          if ((favorable - unfavorable) / steps > threshold) continue
          checked += 1
          expect(
            passProbability(tables, favorable / steps, unfavorable / steps),
          ).toBeLessThanOrEqual(value)
        }
      }
      expect(checked).toBeGreaterThan(500)
    },
  )

  // Each fixed case keeps its own probabilities: some cases vary and the others always tie. The
  // average improvement is exactly the threshold and the two arms run separately.
  it.each([
    { pairs: 23, varying: 8, baseline: 0.428125, alpha: 0.05, fixed: "8.11", calculated: "7.12" },
    // Here the calculated value is below alpha, so it gives no warning.
    { pairs: 14, varying: 10, baseline: 0.465, alpha: 0.025, fixed: "2.52", calculated: "2.42" },
  ])(
    "is not a limit for $pairs fixed cases of which $varying vary",
    ({ pairs, varying, baseline, alpha, fixed, calculated }) => {
      const candidate = 1 - baseline
      const value = worstCasePassProbability({ pairs, alpha, threshold: 0.05 })
      let probability = 0
      for (let favorable = 0; favorable <= varying; favorable += 1) {
        for (let unfavorable = 0; favorable + unfavorable <= varying; unfavorable += 1) {
          if (lowerLimit(pairs, favorable, unfavorable, alpha) <= 0.05) continue
          const favorableRate = candidate * (1 - baseline)
          const unfavorableRate = baseline * (1 - candidate)
          probability +=
            choose(varying, favorable) *
            choose(varying - favorable, unfavorable) *
            favorableRate ** favorable *
            unfavorableRate ** unfavorable *
            (1 - favorableRate - unfavorableRate) ** (varying - favorable - unfavorable)
        }
      }

      expect((varying * (candidate - baseline)) / pairs).toBeCloseTo(0.05, 12)
      expect((probability * 100).toFixed(2)).toBe(fixed)
      expect((value * 100).toFixed(2)).toBe(calculated)
      expect(probability).toBeGreaterThan(Math.max(value, alpha))
    },
  )

  it("rests on limits that rise with favorable pairs and fall with unfavorable pairs", () => {
    const sizes = [...Array.from({ length: 60 }, (_, index) => index + 1), 100, 150, 200]
    for (const pairs of sizes) {
      let smallestStep = Number.POSITIVE_INFINITY
      let previous: readonly number[] = []
      for (let unfavorable = 0; unfavorable <= pairs; unfavorable += 1) {
        const limits = Array.from({ length: pairs - unfavorable + 1 }, (_, favorable) =>
          lowerLimit(pairs, favorable, unfavorable),
        )
        for (const [favorable, limit] of limits.entries()) {
          const lessFavorable = limits[favorable - 1]
          const lessUnfavorable = previous[favorable]
          if (lessFavorable !== undefined)
            smallestStep = Math.min(smallestStep, limit - lessFavorable)
          if (lessUnfavorable !== undefined)
            smallestStep = Math.min(smallestStep, lessUnfavorable - limit)
        }
        previous = limits
      }
      // Far above the rounding error of a limit, so rounding cannot reorder two tables.
      expect(smallestStep).toBeGreaterThan(1e-4)
    }
  })

  it("stays proportional to a very small alpha", () => {
    const value = worstCasePassProbability({ pairs: 196, alpha: 1e-12, threshold: 0.3 })

    expect(value).toBeGreaterThan(0)
    expect(value).toBeLessThan(1e-12)
  })

  it("finishes every design from 1 to 200 pairs within its time limit", () => {
    let slowest = 0
    for (let pairs = 1; pairs <= 200; pairs += 1) {
      for (const threshold of [0.05, -0.1]) {
        const before = process.cpuUsage()
        const value = worstCase(pairs, threshold)
        const { user, system } = process.cpuUsage(before)
        slowest = Math.max(slowest, (user + system) / 1_000)
        expect(value).toBeGreaterThanOrEqual(0)
        expect(value).toBeLessThan(0.2)
      }
    }
    // About 20 ms on the development host. CPU time does not include waiting for other processes.
    expect(slowest).toBeLessThan(500)
  }, 60_000)

  it.each([0, -1, 1.5, 201, Number.NaN])("refuses %d pairs", (pairs) => {
    expect(() => worstCase(pairs, 0.05)).toThrow(RangeError)
  })
})

type Table = Readonly<{ favorable: number; unfavorable: number; other: number; logWays: number }>

function worstCase(pairs: number, threshold: number): number {
  return worstCasePassProbability({ pairs, alpha: ALPHA, threshold })
}

function choose(total: number, chosen: number): number {
  let ways = 1
  for (let step = 1; step <= chosen; step += 1) ways = (ways * (total - chosen + step)) / step
  return ways
}

function lowerLimit(
  pairs: number,
  favorable: number,
  unfavorable: number,
  alpha: number = ALPHA,
): number {
  return tangoScoreInterval(
    {
      fail_fail: pairs - favorable - unfavorable,
      fail_pass: favorable,
      pass_fail: unfavorable,
      pass_pass: 0,
    },
    2 * alpha,
  ).low
}

/** Every table whose score at the threshold is above the critical value. */
function passingTables(pairs: number, threshold: number): readonly Table[] {
  const logFactorials = [0]
  for (let count = 1; count <= pairs; count += 1)
    logFactorials.push((logFactorials[count - 1] ?? 0) + Math.log(count))
  const tables: Table[] = []
  for (let favorable = 0; favorable <= pairs; favorable += 1) {
    for (let unfavorable = 0; favorable + unfavorable <= pairs; unfavorable += 1) {
      if (directScore(pairs, favorable, unfavorable, threshold) <= Z_95) continue
      const other = pairs - favorable - unfavorable
      const logWays = [favorable, unfavorable, other].reduce(
        (sum, count) => sum - (logFactorials[count] ?? 0),
        logFactorials[pairs] ?? 0,
      )
      tables.push({ favorable, unfavorable, other, logWays })
    }
  }
  return tables
}

function passProbability(
  tables: readonly Table[],
  favorableRate: number,
  unfavorableRate: number,
): number {
  const otherRate = Math.max(0, 1 - favorableRate - unfavorableRate)
  const logPower = (count: number, rate: number) => (count === 0 ? 0 : count * Math.log(rate))
  return tables.reduce(
    (sum, { favorable, unfavorable, other, logWays }) =>
      sum +
      Math.exp(
        logWays +
          logPower(favorable, favorableRate) +
          logPower(unfavorable, unfavorableRate) +
          logPower(other, otherRate),
      ),
    0,
  )
}

/** Pass probability when the true difference is the threshold, at one discordance rate. */
function boundaryProbability(tables: readonly Table[], threshold: number, rate: number): number {
  return passProbability(
    tables,
    Math.max(0, (rate + threshold) / 2),
    Math.max(0, (rate - threshold) / 2),
  )
}

function discordanceGrid(threshold: number, steps: number): readonly number[] {
  const lowest = Math.abs(threshold)
  return Array.from({ length: steps + 1 }, (_, step) => lowest + ((1 - lowest) * step) / steps)
}

/** Grid search, then golden-section search around the best grid point. */
function searchMaximum(pairs: number, threshold: number): number {
  const tables = passingTables(pairs, threshold)
  const probability = (rate: number) => boundaryProbability(tables, threshold, rate)
  const rates = discordanceGrid(threshold, 400)
  const values = rates.map(probability)
  const best = values.indexOf(Math.max(...values))
  let low = rates[Math.max(0, best - 1)] ?? 0
  let high = rates[Math.min(rates.length - 1, best + 1)] ?? 1
  const ratio = (Math.sqrt(5) - 1) / 2
  for (let step = 0; step < 60; step += 1) {
    const left = high - ratio * (high - low)
    const right = low + ratio * (high - low)
    if (probability(left) < probability(right)) low = left
    else high = right
  }
  return Math.max(values[best] ?? 0, probability((low + high) / 2))
}
