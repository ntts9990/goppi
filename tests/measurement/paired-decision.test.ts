import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"

import { MeasurementContractError } from "../../src/measurement/errors.js"
import {
  decidePairedDifference,
  type PairedDecision,
  type PairedDecisionInput,
} from "../../src/measurement/paired-decision.js"

type Unit = PairedDecisionInput["units"][number]
type Sample = Readonly<{
  name: string
  input: Omit<PairedDecisionInput, "units"> & { units: readonly (Unit & { count: number })[] }
  expected: PairedDecision
}>

const SAMPLES_SHA256 = "7337a4a41b393932bbb09458c6ad3d6d5c160a4090f3e8e712003d82b85b1e4a"
// Do not add an input with a threshold within this distance of a bound. The last digits of two
// implementations can differ there, so their states can differ. The random comparison with the
// Python implementation excludes such thresholds for the same reason.
const TOLERANCE = 1e-10
const CLOSE = ["size_ratio", "estimate", "lower", "upper"] as const

const bytes = readFileSync(
  new URL("../../fixtures/conformance/paired-decision-v1/samples.json", import.meta.url),
)
const { samples } = JSON.parse(bytes.toString("utf8")) as { samples: readonly Sample[] }

describe("shared paired decision samples", () => {
  it("keeps the bytes of the source file", () => {
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(SAMPLES_SHA256)
    expect(samples).toHaveLength(56)
  })

  it.each(samples)("gives the expected result for $name", ({ input, expected }) => {
    const units = input.units.flatMap(({ count, ...unit }) => repeat(count, unit))
    const actual = decidePairedDifference({ ...input, units })

    for (const field of CLOSE) {
      const [value, target] = [actual[field], expected[field]]
      if (value === null || target === null) expect(value, field).toBe(target)
      else expect(Math.abs(value - target), field).toBeLessThanOrEqual(TOLERANCE)
    }
    // The other fields, and the set of fields, must be equal.
    const { size_ratio, estimate, lower, upper } = actual
    expect(actual).toStrictEqual({ ...expected, size_ratio, estimate, lower, upper })
  })
})

describe("paired decision input", () => {
  const valid: PairedDecisionInput = {
    units: [unit(2, -1, 1)],
    independence_declared: true,
    threshold: 0,
    error_per_direction: 0.025,
  }

  it("accepts the end values of the unit range and of the error", () => {
    const wide = decidePairedDifference({ ...valid, units: [unit(2, -2, 2)] })
    expect(wide).toMatchObject({ state: "withheld", estimate: null })
    // No shared sample has these two errors. For 20 units that all improve, each limit has a closed
    // form.
    const units = repeat(20, unit(1, 1, 1))
    for (const error of [1e-6, 0.05]) {
      const result = decidePairedDifference({ ...valid, units, error_per_direction: error })
      const limit = 1 - (-Math.expm1(-error / 2)) ** (1 / 20) + 1e-9
      expect(Math.abs(Number(result.lower) - (1 - 2 * limit))).toBeLessThanOrEqual(TOLERANCE)
      expect(result.upper).toBe(1)
    }
  })

  it.each<[string, unknown, (string | number)[]]>([
    ["no units", { units: [] }, ["units"]],
    ["zero cases", { units: [unit(0, 0, 0)] }, ["units", 0]],
    ["fractional cases", { units: [unit(1.5, 0, 0)] }, ["units", 0]],
    ["a fractional lowest", { units: [unit(2, 0.5, 1)] }, ["units", 0]],
    ["a fractional highest", { units: [unit(2, 0, 0.5)] }, ["units", 0]],
    ["NaN cases", { units: [unit(Number.NaN, 0, 0)] }, ["units", 0]],
    ["infinite cases", { units: [unit(Infinity, 0, 0)] }, ["units", 0]],
    ["a NaN lowest", { units: [unit(2, Number.NaN, 0)] }, ["units", 0]],
    ["an infinite highest", { units: [unit(2, 0, Infinity)] }, ["units", 0]],
    ["lowest above highest", { units: [unit(2, 1, 0)] }, ["units", 0]],
    ["lowest below -cases", { units: [unit(2, -3, 0)] }, ["units", 0]],
    ["highest above cases", { units: [unit(2, 0, 3)] }, ["units", 0]],
    ["a unit without a net change", { units: [{ cases: 1 }] }, ["units", 0]],
    ["an absent unit", { units: [null] }, ["units", 0]],
    ["a later invalid unit", { units: [unit(1, 0, 0), unit(2, 0, 3)] }, ["units", 1]],
    ["totals above the safe integers", { units: repeat(2, unit(2 ** 52, 0, 0)) }, ["units"]],
    ["a threshold of -1", { threshold: -1 }, ["threshold"]],
    ["a threshold of 1", { threshold: 1 }, ["threshold"]],
    ["a NaN threshold", { threshold: Number.NaN }, ["threshold"]],
    ["an infinite threshold", { threshold: -Infinity }, ["threshold"]],
    ["an error of 0", { error_per_direction: 0 }, ["error_per_direction"]],
    ["a negative error", { error_per_direction: -0.01 }, ["error_per_direction"]],
    [
      "the number next below 1e-6",
      { error_per_direction: 9.999999999999997e-7 },
      ["error_per_direction"],
    ],
    ["an error of 1e-7", { error_per_direction: 1e-7 }, ["error_per_direction"]],
    ["an error above 0.05", { error_per_direction: 0.0500001 }, ["error_per_direction"]],
    ["a NaN error", { error_per_direction: Number.NaN }, ["error_per_direction"]],
    ["an infinite error", { error_per_direction: Infinity }, ["error_per_direction"]],
    ["absent independence", { independence_declared: undefined }, ["independence_declared"]],
    ["independence as text", { independence_declared: "true" }, ["independence_declared"]],
  ])("refuses %s", (_name, change, path) => {
    const input = { ...valid, ...(change as Partial<PairedDecisionInput>) }
    let refusal: unknown
    try {
      decidePairedDifference(input)
    } catch (error) {
      refusal = error
    }
    expect(refusal).toBeInstanceOf(MeasurementContractError)
    expect(refusal).toMatchObject({ code: "invalid_contract", issues: [{ path }] })
  })
})

describe("paired decision properties", () => {
  it.each<[string, readonly Unit[]]>([
    ["single cases", [...repeat(15, unit(1, 1, 1)), ...repeat(45, unit(1, 0, 0))]],
    ["equal groups", [...repeat(9, unit(4, 4, 4)), ...repeat(11, unit(4, -1, -1))]],
    ["different sizes", [...repeat(20, unit(1, 1, 1)), ...repeat(9, unit(6, -2, 3))]],
    ["missing outcomes", [...repeat(30, unit(1, 0, 1)), ...repeat(8, unit(1, -1, 1))]],
  ])("exchanges the negated bounds when the arms are exchanged: %s", (_name, units) => {
    const shared = { independence_declared: true, error_per_direction: 0.025 }
    const original = decidePairedDifference({ ...shared, units, threshold: 0.07 })
    const exchanged = decidePairedDifference({
      ...shared,
      units: units.map(({ cases, lowest, highest }) => unit(cases, 0 - highest, 0 - lowest)),
      threshold: -0.07,
    })

    expect(original.lower).not.toBeNull()
    expect(exchanged.lower).toBe(0 - Number(original.upper))
    expect(exchanged.upper).toBe(0 - Number(original.lower))
    expect(exchanged.minimum_units_at_or_above).toBe(original.minimum_units_below)
    expect(exchanged.minimum_units_below).toBe(original.minimum_units_at_or_above)
  })

  it("gives no minimum if 2^40 units are not sufficient", () => {
    // The outward rounding keeps the best lower bound below 1 - 2e-9 for each number of units.
    const result = decidePairedDifference({
      units: [unit(1, 1, 1)],
      independence_declared: null,
      threshold: 1 - 1e-9,
      error_per_direction: 0.025,
    })
    expect(result.minimum_units_at_or_above).toBeNull()
    expect(result.minimum_units_below).toBe(1)
  })
})

function unit(cases: number, lowest: number, highest: number): Unit {
  return { cases, lowest, highest }
}

function repeat(count: number, value: Unit): readonly Unit[] {
  return Array<Unit>(count).fill(value)
}
