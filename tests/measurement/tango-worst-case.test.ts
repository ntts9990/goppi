import { describe, expect, it } from "vitest"

import { tangoScoreInterval } from "../../src/measurement/fixed-horizon.js"
import { measureStableBinary } from "../../src/measurement/provider.js"
import {
  bernsteinMaximum,
  highestWorstCase,
  worstCasePassProbability,
} from "../../src/measurement/tango-worst-case.js"
import { createProviderFixture } from "./fixed-horizon-fixtures.js"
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

  const NOT_NUMBERS = [undefined, null, "0.05", Number.NaN, Number.POSITIVE_INFINITY]
  it.each([...NOT_NUMBERS, 0, -0.05, 0.5, 1])("refuses alpha %s", (alpha) => {
    expect(() =>
      worstCasePassProbability({ pairs: 3, alpha: alpha as number, threshold: 0.05 }),
    ).toThrow(new RangeError("alpha must be above 0 and below 0.5"))
  })

  it.each([...NOT_NUMBERS, 1, -1, 1.5])("refuses threshold %s", (threshold) => {
    expect(() =>
      worstCasePassProbability({ pairs: 3, alpha: ALPHA, threshold: threshold as number }),
    ).toThrow(new RangeError("threshold must be above -1 and below 1"))
  })
})

describe("highest worst case of several pair counts", () => {
  const RANGES = [
    [1, 200],
    [2, 12],
    [2, 6],
    [4, 12],
    [5, 70],
    [13, 13],
  ] as const

  it.each([0.05, -0.1])(
    "is the maximum of the single values and of an independent calculation at %d",
    (threshold) => {
      const single = integers(1, 200).map((pairs) => worstCase(pairs, threshold))
      const independent = integers(1, 200).map((pairs) => gridMaximum(pairs, threshold))
      for (const [first, last] of RANGES) {
        const highest = highestWorstCase(integers(first, last), { alpha: ALPHA, threshold })
        if (highest === undefined) throw new Error("a range with pairs has a highest value")
        const values = single.slice(first - 1, last)
        const probability = Math.max(...values)
        expect(highest).toEqual({ pairs: first + values.indexOf(probability), probability })

        // The product code has no part in this: other score, other table walk, other search.
        const searched = searchMaximum(highest.pairs, threshold)
        expect(highest.probability).toBeGreaterThanOrEqual(searched)
        expect(highest.probability).toBeLessThanOrEqual(searched * (1 + 1e-7))
        expect(Math.max(...independent.slice(first - 1, last))).toBeLessThanOrEqual(
          highest.probability,
        )
      }
    },
  )

  it("does not follow from the ends of a range", () => {
    const highest = (first: number, last: number) => {
      const value = highestWorstCase(integers(first, last), { alpha: ALPHA, threshold: 0.05 })
      return [value?.pairs, ((value?.probability ?? 0) * 100).toFixed(2)]
    }

    expect(highest(2, 6)).toEqual([3, "14.47"])
    expect(highest(4, 12)).toEqual([7, "8.06"])
    expect(highest(5, 70)).toEqual([63, "10.06"])
  })

  it("has no value without a pair count", () => {
    expect(highestWorstCase([], { alpha: ALPHA, threshold: 0.05 })).toBeUndefined()
  })
})

describe("maximum of a polynomial in Bernstein form", () => {
  // Coefficient `peak` is 1 and the others are 0: C(n, k) t^k (1 - t)^(n - k) is highest at k / n.
  const basis = (degree: number, peak: number) =>
    Array.from({ length: degree + 1 }, (_, index) => (index === peak ? 1 : 0))
  const LIMITS = [0, 1, 2, 3, 10, 40, 1_000] as const

  it.each([
    [2, 1],
    [7, 2],
    [30, 11],
    [200, 63],
  ])("stays an upper bound at every segment limit for degree %d with peak %d", (degree, peak) => {
    const weight = peak / degree
    const maximum = choose(degree, peak) * weight ** peak * (1 - weight) ** (degree - peak)
    const bounds = LIMITS.map((limit) => bernsteinMaximum(basis(degree, peak), limit))

    for (const bound of bounds) expect(bound).toBeGreaterThanOrEqual(maximum)
    // Without a segment, only the largest coefficient is known. More segments never raise it.
    expect(bounds[0]).toBeCloseTo(1, 8)
    expect(bounds).toEqual([...bounds].sort((left, right) => right - left))
    expect(bounds.at(-1)).toBeLessThanOrEqual(maximum * (1 + 1e-8))
  })

  it("accepts a list that is too long for the arguments of one call", () => {
    const coefficients = Array.from({ length: 1_000_000 }, (_, index) => (index === 7 ? 0.5 : 0))

    expect(bernsteinMaximum(coefficients, 0)).toBeCloseTo(0.5, 8)
  })
})

describe("non-inferiority with missing outcomes", () => {
  const ARMS = [true, false, undefined] as const
  const CASES = ARMS.flatMap((baseline) => ARMS.map((candidate) => ({ baseline, candidate })))

  // Thus the value for all planned cases covers every number of complete pairs. The value for the
  // complete pairs alone is too high: a missing outcome counts against the candidate.
  it("passes only when the complete run also passes, whatever the missing outcomes are", () => {
    let passes = 0
    for (const margin of [0.2, 0.5, 0.8])
      for (const cases of multisets(CASES, 4)) {
        if (nonInferiorityRead(cases, margin) !== "pass") continue
        if (cases.some((item) => item.baseline === undefined || item.candidate === undefined))
          passes += 1
        for (const complete of completions(cases)) {
          const favorable = complete.filter((item) => !item.baseline && item.candidate).length
          const unfavorable = complete.filter((item) => item.baseline && !item.candidate).length
          expect(lowerLimit(4, favorable, unfavorable)).toBeGreaterThan(-margin)
        }
      }
    expect(passes).toBeGreaterThan(20)
  })
})

type Table = Readonly<{ favorable: number; unfavorable: number; other: number; logWays: number }>
type PlannedCase = Readonly<{ baseline: boolean | undefined; candidate: boolean | undefined }>

function multisets<Item>(items: readonly Item[], size: number): readonly (readonly Item[])[] {
  if (size === 0) return [[]]
  return items.flatMap((item, index) =>
    multisets(items.slice(index), size - 1).map((rest) => [item, ...rest]),
  )
}

/** Every way to replace the missing outcomes with real ones. */
function completions(
  cases: readonly PlannedCase[],
): readonly (readonly Readonly<{ baseline: boolean; candidate: boolean }>[])[] {
  const values = (value: boolean | undefined) => (value === undefined ? [true, false] : [value])
  return cases.reduce<readonly (readonly Readonly<{ baseline: boolean; candidate: boolean }>[])[]>(
    (previous, item) =>
      previous.flatMap((done) =>
        values(item.baseline).flatMap((baseline) =>
          values(item.candidate).map((candidate) => [...done, { baseline, candidate }]),
        ),
      ),
    [[]],
  )
}

/** The read of the held-out stage. The policy accepts almost any difference in missing outcomes. */
function nonInferiorityRead(cases: readonly PlannedCase[], margin: number) {
  const fixture = createProviderFixture({
    pairs: cases.map((item) => [item.baseline ?? true, item.candidate ?? true] as const),
    minimumPairs: 1,
    margin,
  })
  const { input, policy } = fixture.request
  const arms = cases.flatMap(({ baseline, candidate }) => [baseline, candidate])
  const { measurement } = measureStableBinary({
    ...fixture,
    request: {
      policy: { ...policy, completeness: { maximum_case_drop_rate: 0.99 } },
      input: {
        ...input,
        observations: input.observations.map((observation, index) =>
          arms[index] === undefined
            ? {
                ...observation,
                outcome: {
                  schema: "goppi.planned_unit_disposition.v1",
                  kind: "missing",
                  reason: "not_started",
                  attempts: 0,
                },
              }
            : observation,
        ),
      },
    },
  })
  return measurement.claims.find((item) => item.claim_id === "non_regression")?.read
}

function worstCase(pairs: number, threshold: number): number {
  return worstCasePassProbability({ pairs, alpha: ALPHA, threshold })
}

function integers(first: number, last: number): readonly number[] {
  return Array.from({ length: last - first + 1 }, (_, index) => first + index)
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

const LOG_FACTORIALS = [0]
for (let count = 1; count <= 200; count += 1)
  LOG_FACTORIALS.push((LOG_FACTORIALS[count - 1] ?? 0) + Math.log(count))

function countedTable(pairs: number, favorable: number, unfavorable: number): Table {
  const other = pairs - favorable - unfavorable
  const logWays = [favorable, unfavorable, other].reduce(
    (sum, count) => sum - (LOG_FACTORIALS[count] ?? 0),
    LOG_FACTORIALS[pairs] ?? 0,
  )
  return { favorable, unfavorable, other, logWays }
}

/** Every table whose score at the threshold is above the critical value. */
function passingTables(pairs: number, threshold: number): readonly Table[] {
  const tables: Table[] = []
  for (let favorable = 0; favorable <= pairs; favorable += 1) {
    for (let unfavorable = 0; favorable + unfavorable <= pairs; unfavorable += 1) {
      if (directScore(pairs, favorable, unfavorable, threshold) > Z_95)
        tables.push(countedTable(pairs, favorable, unfavorable))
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

/** Highest value on a grid. It walks along the edge of the passing tables, so it is fast. */
function gridMaximum(pairs: number, threshold: number): number {
  const tables: Table[] = []
  let least = 0
  for (let unfavorable = 0; unfavorable <= pairs; unfavorable += 1) {
    while (
      least + unfavorable <= pairs &&
      directScore(pairs, least, unfavorable, threshold) <= Z_95
    )
      least += 1
    for (let favorable = least; favorable + unfavorable <= pairs; favorable += 1)
      tables.push(countedTable(pairs, favorable, unfavorable))
  }
  return Math.max(
    ...discordanceGrid(threshold, 40).map((rate) => boundaryProbability(tables, threshold, rate)),
  )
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
