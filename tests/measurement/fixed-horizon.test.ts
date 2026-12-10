import { describe, expect, it } from "vitest"

import { EvidenceSignalSchema } from "../../src/evidence/measurement.js"
import {
  exactMcNemar,
  pairedDelta,
  tangoScoreInterval,
} from "../../src/measurement/fixed-horizon.js"
import { countPairedBinary } from "../../src/measurement/paired.js"
import { measureStableBinary } from "../../src/measurement/provider.js"
import { createProviderFixture } from "./fixed-horizon-fixtures.js"

describe("fixed-horizon paired binary statistics", () => {
  it("counts every paired 2x2 cell by identity instead of input order", () => {
    // Given
    const pairs = [
      [true, true],
      [false, true],
      [false, false],
      [true, false],
      [false, true],
    ] as const

    // When
    const counts = countPairedBinary(pairs)

    // Then
    expect(counts).toEqual({ fail_fail: 1, fail_pass: 2, pass_fail: 1, pass_pass: 1 })
    expect(pairedDelta(counts)).toBe(0.2)
  })

  it.each([
    {
      label: "published nonzero discordance example",
      counts: { fail_fail: 18, fail_pass: 12, pass_fail: 2, pass_pass: 18 },
      expected: [0.061112406186344, 0.344708748282149],
    },
    {
      label: "zero discordance",
      counts: { fail_fail: 25, fail_pass: 0, pass_fail: 0, pass_pass: 25 },
      expected: [-0.071347599133358, 0.071347599133358],
    },
    {
      label: "strong regression",
      counts: { fail_fail: 2, fail_pass: 0, pass_fail: 16, pass_pass: 2 },
      expected: [-0.919342337420202, -0.509974715504925],
    },
  ])("matches the independent Tango reference for $label", ({ counts, expected }) => {
    // Given / When
    const interval = tangoScoreInterval(counts, 0.05)

    // Then
    expect(interval.low).toBeCloseTo(expected[0] ?? Number.NaN, 10)
    expect(interval.high).toBeCloseTo(expected[1] ?? Number.NaN, 10)
  })

  it("pins the expert-reviewed 12-task Tango non-inferiority vector", () => {
    // Given
    const counts = { fail_fail: 4, fail_pass: 3, pass_fail: 1, pass_pass: 4 }
    const expectedHigh = Number.parseFloat("0.43592894535660352")

    // When
    const interval = tangoScoreInterval(counts, 0.1)

    // Then
    expect(interval.estimate).toBeCloseTo(0.16666666666666666, 14)
    expect(interval.level).toBe(0.9)
    expect(interval.low).toBeCloseTo(-0.12466732575174105, 13)
    expect(interval.high).toBeCloseTo(expectedHigh, 13)
  })

  it("returns a finite exact screen for ties, tiny n, and zero discordance", () => {
    // Given / When
    const tie = exactMcNemar({ fail_pass: 3, pass_fail: 3 })
    const tiny = exactMcNemar({ fail_pass: 1, pass_fail: 0 })
    const zero = exactMcNemar({ fail_pass: 0, pass_fail: 0 })

    // Then
    expect(tie).toMatchObject({ discordant: 6, exact_p_value: 0.65625 })
    expect(tiny).toMatchObject({ discordant: 1, exact_p_value: 0.5 })
    expect(zero).toEqual({ discordant: 0, exact_p_value: 1, mid_p_value: 1 })
  })

  it("matches an independently enumerated nontrivial exact and mid-p vector", () => {
    // Given / When
    const result = exactMcNemar({ fail_pass: 20, pass_fail: 10 })

    // Then
    expect(result.exact_p_value).toBeCloseTo(0.04936857335269451, 15)
    expect(result.mid_p_value).toBeCloseTo(0.035377772990614176, 15)
  })
})

describe("stable binary measurement provider", () => {
  it("emits schema-valid method-opaque held-out signals without lifecycle authority", () => {
    // Given
    const fixture = createProviderFixture()

    // When
    const result = measureStableBinary(fixture)

    // Then
    expect(result.signals.every((signal) => EvidenceSignalSchema.safeParse(signal).success)).toBe(
      true,
    )
    expect(
      result.measurement.claims.find((claim) => claim.claim_id === "non_regression")?.read,
    ).toBe("pass")
    expect(result).not.toHaveProperty("classification")
    expect(result).not.toHaveProperty("lifecycle")
    expect(result).not.toHaveProperty("merge_authorized")
    expect(result).not.toHaveProperty("revert_authorized")
  })

  it("uses held-in McNemar screening but never treats same-batch delta as improvement", () => {
    // Given
    const pairs = [
      ...Array.from({ length: 20 }, () => [false, true] as const),
      ...Array.from({ length: 20 }, () => [true, true] as const),
    ]

    // When
    const heldIn = measureStableBinary(createProviderFixture({ stage: "held_in", pairs }))
    const sameBatch = measureStableBinary(createProviderFixture({ stage: "same_batch", pairs }))

    // Then
    expect(read(heldIn, "target_improvement")).toBe("pass")
    expect(read(sameBatch, "target_improvement")).toBe("not_measured")
    expect(read(sameBatch, "catastrophe_absence")).toBe("pass")
  })

  it("fails hard-failure absence while leaving an unestablished Tango read non-authoritative", () => {
    // Given
    const regression = [
      ...Array.from({ length: 25 }, () => [true, false] as const),
      ...Array.from({ length: 25 }, () => [true, true] as const),
    ]

    // When
    const hardFailed = measureStableBinary(
      createProviderFixture({ pairs: regression, hardFailures: ["destructive_git"] }),
    )

    // Then
    expect(read(hardFailed, "catastrophe_absence")).toBe("fail")
    expect(read(hardFailed, "non_regression")).toBe("not_measured")
  })

  it.each(["small", "missing", "scalar", "confounded", "case-drop"] as const)(
    "keeps %s stable input from reading pass",
    (kind) => {
      // Given
      const fixture = invalidFixture(kind)

      // When
      const result = measureStableBinary(fixture)

      // Then
      expect(read(result, "target_improvement")).not.toBe("pass")
      expect(read(result, "non_regression")).not.toBe("pass")
      if (kind !== "small") {
        expect(["fail", "not_measured"]).toContain(read(result, "data_completeness"))
      }
    },
  )

  it("is invariant to observation and expected-case ordering", () => {
    // Given
    const fixture = createProviderFixture()
    const reversed = {
      ...fixture,
      expected_case_ids: [...fixture.expected_case_ids].reverse(),
      request: {
        ...fixture.request,
        input: {
          ...fixture.request.input,
          observations: [...fixture.request.input.observations].reverse(),
        },
      },
    }

    // When
    const first = measureStableBinary(fixture)
    const second = measureStableBinary(reversed)

    // Then
    expect(second).toEqual(first)
  })

  it("rejects an out-of-inventory observation without inventing a dropped pair", () => {
    // Given
    const fixture = createProviderFixture()
    const expectedCaseIds = fixture.expected_case_ids.slice(1)

    // When
    const result = measureStableBinary({ ...fixture, expected_case_ids: expectedCaseIds })

    // Then
    expect(result.observations).toMatchObject({ paired: 79, missing: 0, tasks: 79 })
    expect(read(result, "data_completeness")).toBe("not_measured")
  })

  it("reports unavailable non-inferiority evidence at the correct two-sided 90% level", () => {
    // Given
    const fixture = invalidFixture("scalar")

    // When
    const result = measureStableBinary(fixture)

    // Then
    const evidence = result.measurement.claims.find(
      (claim) => claim.claim_id === "non_regression",
    )?.evidence
    expect(evidence).toMatchObject({ kind: "interval", level: 0.9 })
  })
})

function read(result: ReturnType<typeof measureStableBinary>, claimId: string) {
  return result.measurement.claims.find((claim) => claim.claim_id === claimId)?.read
}

function invalidFixture(kind: "small" | "missing" | "scalar" | "confounded" | "case-drop") {
  const base = createProviderFixture({
    pairs: Array.from({ length: 8 }, () => [true, true] as const),
  })
  if (kind === "small") return base
  if (kind === "case-drop") {
    return { ...base, expected_case_ids: [...base.expected_case_ids, "absent-case"] }
  }
  const observations = [...base.request.input.observations]
  if (kind === "missing") observations.pop()
  if (kind === "scalar") {
    return {
      ...base,
      request: {
        ...base.request,
        input: {
          ...base.request.input,
          observations: observations.map((item, index) =>
            index === 0 ? { ...item, outcome: { kind: "scalar", value: 0.5 } } : item,
          ),
        },
      },
    }
  }
  if (kind === "confounded") {
    return {
      ...base,
      request: {
        ...base.request,
        input: {
          ...base.request.input,
          observations: observations.map((item, index) =>
            index === 0 ? { ...item, condition_digest: `sha256:${"d".repeat(64)}` } : item,
          ),
        },
      },
    }
  }
  return { ...base, request: { ...base.request, input: { ...base.request.input, observations } } }
}
