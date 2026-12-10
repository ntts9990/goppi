import { describe, expect, it } from "vitest"

import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { EvidenceSignalSchema } from "../../src/evidence/measurement.js"

describe("EvidenceSignalSchema", () => {
  it.each([
    {
      kind: "interval",
      claim_id: "claim-interval",
      read: "pass",
      method: "future interval method",
      estimand: "difference",
      estimate: 0.1,
      interval: { level: 0.9, low: 0, high: 0.2 },
    },
    {
      kind: "sequential",
      claim_id: "claim-sequential",
      read: "warn",
      method: "future sequential method",
      e_value: 3,
      null_id: "future-null",
      stop_reason: "budget_exhausted",
      observations_used: 12,
      cost_used: 4.5,
    },
    {
      kind: "reliability",
      claim_id: "claim-reliability",
      read: "not_measured",
      method: "future reliability method",
      score: 0.5,
    },
  ] as const)("accepts method-agnostic $kind measurements", (signal) => {
    // Given
    const input: unknown = signal

    // When
    const result = EvidenceSignalSchema.safeParse(input)

    // Then
    expect(result.success).toBe(true)
  })

  it.each(["approved", "qualified", "uncertain"])("rejects unknown read %s", (read) => {
    // Given
    const signal = {
      kind: "reliability",
      claim_id: "claim-reliability",
      read,
      method: "future method",
      score: 0.5,
    }

    // When
    const result = EvidenceSignalSchema.safeParse(signal)

    // Then
    expect(result.success).toBe(false)
  })

  it("preserves a legacy interval signal's canonical representation", () => {
    // Given
    const signal = {
      kind: "interval",
      claim_id: "claim-interval",
      read: "pass",
      method: "score_ci",
      estimand: "paired outcome difference",
      estimate: 0.1,
      interval: { level: 0.9, low: -0.125, high: 0.436 },
    } as const

    // When
    const parsed = EvidenceSignalSchema.parse(signal)

    // Then
    expect(canonicalJson(parsed)).toBe(canonicalJson(signal))
  })

  it("accepts complete lower-bound confidence metadata", () => {
    // Given
    const signal = {
      kind: "interval",
      claim_id: "claim-interval",
      read: "pass",
      method: "score_ci",
      estimand: "paired outcome difference",
      estimate: 0.1,
      interval: { level: 0.9, low: -0.125, high: 0.436 },
      two_sided_level: 0.9,
      one_sided_confidence: 0.95,
      direction: "lower",
    } as const

    // When
    const result = EvidenceSignalSchema.safeParse(signal)

    // Then
    expect(result.success).toBe(true)
  })

  it.each([
    {
      name: "incomplete metadata",
      signal: {
        kind: "interval",
        claim_id: "claim-interval",
        read: "pass",
        method: "score_ci",
        estimand: "paired outcome difference",
        estimate: 0.1,
        interval: { level: 0.9, low: -0.125, high: 0.436 },
        two_sided_level: 0.9,
      },
    },
    {
      name: "inconsistent two-sided level",
      signal: {
        kind: "interval",
        claim_id: "claim-interval",
        read: "pass",
        method: "score_ci",
        estimand: "paired outcome difference",
        estimate: 0.1,
        interval: { level: 0.9, low: -0.125, high: 0.436 },
        two_sided_level: 0.95,
        one_sided_confidence: 0.95,
        direction: "lower",
      },
    },
    {
      name: "inconsistent lower-bound confidence",
      signal: {
        kind: "interval",
        claim_id: "claim-interval",
        read: "pass",
        method: "score_ci",
        estimand: "paired outcome difference",
        estimate: 0.1,
        interval: { level: 0.9, low: -0.125, high: 0.436 },
        two_sided_level: 0.9,
        one_sided_confidence: 0.9,
        direction: "lower",
      },
    },
  ] as const)("rejects $name", ({ signal }) => {
    // Given
    const input: unknown = signal

    // When
    const result = EvidenceSignalSchema.safeParse(input)

    // Then
    expect(result.success).toBe(false)
  })
})
