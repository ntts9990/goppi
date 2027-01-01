import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"

import {
  CommonPairedInputError,
  calculateCommonPaired,
} from "../../src/measurement/common-paired.js"

const root = new URL("../../fixtures/statistics-contract/", import.meta.url)
const read = (name: string) => JSON.parse(readFileSync(new URL(name, root), "utf8"))
const invalidCases: { id: string; base: string; patch: Patch[] }[] =
  read("common-invalid-v1.json").cases
const unassertedCases: { id: string; patch: Patch[]; expected_reason: string }[] = read(
  "common-unasserted-v1.json",
).cases
const mcThresholdCases: {
  id: string
  alpha: number
  expected_p: number
  expected_decision: string
}[] = read("common-mc-threshold-v1.json").cases

describe("optional common paired method", () => {
  it("does not turn one case or an unasserted independence claim into a measurement", () => {
    const fixture = read("common-12-v1.json")
    const one = calculateCommonPaired(
      { ...fixture.input, cases: fixture.input.cases.slice(0, 1) },
      { ...fixture.policy, bootstrap_indices: fixture.policy.bootstrap_indices.map(() => [0]) },
    )
    expect(one).toMatchObject({
      state: "not_measured",
      reason: "insufficient_cases",
      effect: null,
      interval: null,
      test: null,
    })
    const dependent = calculateCommonPaired(fixture.input, {
      ...fixture.policy,
      independent_units: false,
    })
    expect(dependent).toMatchObject({
      state: "not_measured",
      reason: "independent_units_unasserted",
      effect: null,
      interval: null,
      test: null,
    })
  })
  it.each([
    "common-12-v1.json",
    "common-13-v1.json",
    "common-missing-v1.json",
    "common-endpoint-v1.json",
    "common-zeros-v1.json",
    "common-negative-v1.json",
    "common-one-case-v1.json",
    "common-threshold-equal-v1.json",
    "common-threshold-below-v1.json",
    "common-one-rule-v1.json",
    "common-blank-one-rule-v3.json",
    "common-blank-all-rules-v3.json",
    "common-one-case-one-rule-v3.json",
    "common-one-case-blank-all-rules-v3.json",
    "common-two-rules-v3.json",
  ])("matches the independent fixture %s", (name) => {
    const fixture = read(name)
    const actual = calculateCommonPaired(fixture.input, fixture.policy)
    const expected = fixture.expected
    if (expected.state === "measured") {
      if (actual.effect === null || actual.interval === null || actual.test === null)
        throw new Error("measured fixture lacks statistics")
      expect(Math.abs(actual.effect - expected.effect)).toBeLessThanOrEqual(1e-12)
      expect(Math.abs(actual.interval.low - expected.interval.low)).toBeLessThanOrEqual(1e-12)
      expect(Math.abs(actual.interval.high - expected.interval.high)).toBeLessThanOrEqual(1e-12)
      expect(Math.abs(actual.test.p_value - expected.test.p_value)).toBeLessThanOrEqual(1e-12)
      expect({
        ...actual,
        effect: expected.effect,
        interval: { ...actual.interval, low: expected.interval.low, high: expected.interval.high },
        test: { ...actual.test, p_value: expected.test.p_value },
      }).toEqual(expected)
    } else {
      expect(actual).toEqual(expected)
    }
  })

  it.each(invalidCases)("rejects $id", (vector) => {
    const fixture = read(vector.base)
    for (const patch of vector.patch) applyPatch(fixture, patch)
    expect(() => calculateCommonPaired(fixture.input, fixture.policy)).toThrow(
      CommonPairedInputError,
    )
  })

  it.each(unassertedCases)("fails closed for $id", (vector) => {
    const fixture = read("common-12-v1.json")
    for (const patch of vector.patch) applyPatch(fixture, patch)
    const result = calculateCommonPaired(fixture.input, fixture.policy)
    expect(result.state).toBe("not_measured")
    expect(result.reason).toBe(vector.expected_reason)
    expect(result.effect).toBeNull()
    expect(result.interval).toBeNull()
    expect(result.test).toBeNull()
  })

  it("names every reason in the fixed order and writes v3 only for two or more", () => {
    const names = [
      "insufficient_cases",
      "primary_unavailable",
      "independent_units_unasserted",
      "sign_flip_invariance_unasserted",
      "fixed_sample_unasserted",
      "pre_outcome_uniform_sampling_unasserted",
    ]
    const one = read("common-one-case-v1.json")
    const two = read("common-zeros-v1.json")
    for (let bits = 0; bits < 2 ** names.length; bits += 1) {
      const applies = names.map((_, index) => (bits & (1 << index)) !== 0)
      const [single, blank, units, signs, sample, sampling] = applies
      const { input, policy } = structuredClone(single ? one : two)
      if (blank) input.cases[0].candidate = { status: "missing", reason: "infra" }
      const result = calculateCommonPaired(input, {
        ...policy,
        independent_units: !units,
        sign_flip_invariance: !signs,
        fixed_sample: !sample,
        pre_outcome_uniform_sampling: !sampling,
      })
      const expected = names.filter((_, index) => applies[index])
      expect(result.reason).toBe(expected[0] ?? null)
      expect(result.state).toBe(expected.length === 0 ? "measured" : "not_measured")
      expect(result.counts.missing_cases).toBe(blank ? 1 : 0)
      expect({ schema: result.schema, reasons: result.reasons }).toEqual(
        expected.length > 1
          ? { schema: "goppi_eosa.paired_binary_common_result.v3", reasons: expected }
          : { schema: "goppi_eosa.paired_binary_common_result.v1", reasons: undefined },
      )
      expect("reasons" in result).toBe(expected.length > 1)
    }
  })

  it("keeps the field order of v1, because the order is part of the output bytes", () => {
    const fields = (name: string) => {
      const { input, policy } = read(name)
      return Object.keys(calculateCommonPaired(input, policy))
    }
    const after = [
      "stage",
      "split",
      "primary_repeat_index",
      "counts",
      "transitions",
      "unavailable_by_reason",
      "effect",
      "direction",
      "interval",
      "test",
      "human_review",
      "merge_authorized",
      "execution_authorized",
    ]
    const before = ["schema", "method", "state", "reason"]
    expect(fields("common-12-v1.json")).toEqual([...before, ...after])
    expect(fields("common-one-rule-v1.json")).toEqual([...before, ...after])
    expect(fields("common-two-rules-v3.json")).toEqual([...before, "reasons", ...after])
  })

  it("uses bytewise case order for the supplied bootstrap matrix", () => {
    const fixture = read("common-12-v1.json")
    const first = calculateCommonPaired(fixture.input, fixture.policy)
    const reversed = calculateCommonPaired(
      {
        ...fixture.input,
        cases: [...fixture.input.cases].reverse(),
      },
      fixture.policy,
    )
    expect(reversed).toEqual(first)
  })

  it("keeps excluded repeat slots inside the exact integer range", () => {
    const fixture = read("common-12-v1.json")
    expect(
      calculateCommonPaired(
        { ...fixture.input, additional_repeat_slots_excluded: Number.MAX_SAFE_INTEGER },
        fixture.policy,
      ).counts.additional_repeat_slots_excluded,
    ).toBe(Number.MAX_SAFE_INTEGER)
    expect(() =>
      calculateCommonPaired(
        { ...fixture.input, additional_repeat_slots_excluded: Number.MAX_SAFE_INTEGER + 1 },
        fixture.policy,
      ),
    ).toThrow(CommonPairedInputError)
  })

  it.each(mcThresholdCases)("keeps the supplied-sign threshold at $id", (vector) => {
    const fixture = read("common-13-v1.json")
    const result = calculateCommonPaired(fixture.input, { ...fixture.policy, alpha: vector.alpha })
    expect(result.test?.p_value).toBe(vector.expected_p)
    expect(result.test?.test_decision).toBe(vector.expected_decision)
  })
})

type Patch = { op: "replace" | "add" | "remove"; path: string; value?: unknown }

function applyPatch(value: Record<string, unknown>, patch: Patch): void {
  const parts = patch.path.split("/").slice(1)
  let target: unknown = value
  for (const part of parts.slice(0, -1)) {
    target = Array.isArray(target)
      ? target[Number(part)]
      : (target as Record<string, unknown>)[part]
  }
  const key = parts.at(-1) ?? ""
  if (Array.isArray(target)) {
    if (patch.op === "remove") target.splice(Number(key), 1)
    else target[Number(key)] = patch.value
  } else if (target !== null && typeof target === "object") {
    if (patch.op === "remove") delete (target as Record<string, unknown>)[key]
    else (target as Record<string, unknown>)[key] = patch.value
  }
}
