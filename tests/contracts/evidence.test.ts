import { describe, expect, it } from "vitest"

import { EvidenceBundleSchema } from "../../src/contracts/index.js"
import { createEvidenceBundle } from "./fixtures.js"

describe("EvidenceBundleSchema", () => {
  it("accepts fixed, sequential, and reliability evidence without fixing method names", () => {
    // Given
    const evidence = createEvidenceBundle()

    // When
    const result = EvidenceBundleSchema.safeParse(evidence)

    // Then
    expect(result.success).toBe(true)
  })

  it("rejects a sequential signal without a null identifier", () => {
    // Given
    const evidence = createEvidenceBundle()
    const invalid = {
      ...evidence,
      signals: evidence.signals.map((signal) =>
        signal.kind === "sequential" ? { ...signal, null_id: "" } : signal,
      ),
    }

    // When
    const result = EvidenceBundleSchema.safeParse(invalid)

    // Then
    expect(result.success).toBe(false)
  })

  it("rejects operational decision vocabulary in a measurement signal", () => {
    // Given
    const evidence = createEvidenceBundle()
    const invalid = {
      ...evidence,
      signals: [{ kind: "reliability", method: "aacheck", verdict: "confirmed", score: 1 }],
    }

    // When
    const result = EvidenceBundleSchema.safeParse(invalid)

    // Then
    expect(result.success).toBe(false)
  })

  it("keeps indeterminate out of the measurement vocabulary", () => {
    // Given
    const evidence = createEvidenceBundle()
    const invalid = {
      ...evidence,
      signals: [{ kind: "reliability", method: "aacheck", verdict: "indeterminate", score: 1 }],
    }

    // When
    const result = EvidenceBundleSchema.safeParse(invalid)

    // Then
    expect(result.success).toBe(false)
  })

  it("accepts warn as non-authoritative measurement vocabulary", () => {
    // Given
    const evidence = createEvidenceBundle()
    const warning = {
      ...evidence,
      signals: [{ kind: "reliability", method: "aacheck", verdict: "warn", score: 0.6 }],
    }

    // When
    const result = EvidenceBundleSchema.safeParse(warning)

    // Then
    expect(result.success).toBe(true)
  })

  it("rejects an interval whose bounds are reversed", () => {
    // Given
    const evidence = createEvidenceBundle()
    const invalid = {
      ...evidence,
      signals: evidence.signals.map((signal) =>
        signal.kind === "interval"
          ? { ...signal, interval: { ...signal.interval, low: 0.2, high: -0.2 } }
          : signal,
      ),
    }

    // When
    const result = EvidenceBundleSchema.safeParse(invalid)

    // Then
    expect(result.success).toBe(false)
  })

  it("rejects impossible paired and missing observation totals", () => {
    // Given
    const evidence = createEvidenceBundle()
    const invalid = {
      ...evidence,
      observations: { ...evidence.observations, paired: 40, missing: 1 },
    }

    // When
    const result = EvidenceBundleSchema.safeParse(invalid)

    // Then
    expect(result.success).toBe(false)
  })

  it("rejects statistical signals without observed tasks", () => {
    // Given
    const evidence = createEvidenceBundle()
    const invalid = {
      ...evidence,
      observations: { ...evidence.observations, tasks: 0, paired: 0 },
    }

    // When
    const result = EvidenceBundleSchema.safeParse(invalid)

    // Then
    expect(result.success).toBe(false)
  })

  it("accepts a future statistical method without changing the contract", () => {
    // Given
    const evidence = createEvidenceBundle()
    const futureMethod = {
      ...evidence,
      signals: evidence.signals.map((signal) => ({ ...signal, method: `future_${signal.kind}` })),
    }

    // When
    const result = EvidenceBundleSchema.safeParse(futureMethod)

    // Then
    expect(result.success).toBe(true)
  })
})
