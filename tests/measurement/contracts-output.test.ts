import { describe, expect, it } from "vitest"

import { MeasurementOutputSchema, parseMeasurementOutput } from "../../src/measurement/contracts.js"
import { expectMeasurementBoundaryCode } from "./contracts-helpers.js"

function createExperimentalOutput(eValue: number) {
  return {
    schema: "goppi.measurement_output.v1",
    profile: "experimental",
    condition_audit: {
      status: "pass",
      expected_pairs: 2,
      audited_pairs: 2,
      mismatched_pairs: [],
    },
    claims: [
      {
        claim_id: "target_improvement",
        read: "not_measured",
        gate_effect: "advisory",
        evidence: { kind: "e_value", e_value: eValue, null_id: "bounded-mean-null" },
        limitations: ["experimental evidence cannot satisfy a stable claim"],
      },
    ],
  }
}

describe("MeasurementOutputSchema", () => {
  it("accepts a condition-audited method-neutral stable claim", () => {
    // Given
    const output = {
      schema: "goppi.measurement_output.v1",
      profile: "stable",
      condition_audit: {
        status: "pass",
        expected_pairs: 2,
        audited_pairs: 2,
        mismatched_pairs: [],
      },
      claims: [
        {
          claim_id: "data_completeness",
          read: "pass",
          gate_effect: "validity",
          evidence: { kind: "counts", expected: 2, observed: 2 },
          limitations: [],
        },
      ],
    }

    // When
    const parsed = MeasurementOutputSchema.safeParse(output)

    // Then
    expect(parsed.success).toBe(true)
  })

  it("rejects a claim with a gate effect outside its stable policy", () => {
    // Given
    const output = {
      schema: "goppi.measurement_output.v1",
      profile: "stable",
      condition_audit: {
        status: "pass",
        expected_pairs: 2,
        audited_pairs: 2,
        mismatched_pairs: [],
      },
      claims: [
        {
          claim_id: "target_improvement",
          read: "warn",
          gate_effect: "disqualifying",
          evidence: { kind: "interval", estimate: 0.1, level: 0.95, low: 0, high: 0.2 },
          limitations: [],
        },
      ],
    }

    // When
    const parsed = MeasurementOutputSchema.safeParse(output)

    // Then
    expect(parsed.success).toBe(false)
  })

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, 0])("rejects invalid e-value %s", (eValue) => {
    // Given
    const output = createExperimentalOutput(eValue)

    // When
    const parsed = MeasurementOutputSchema.safeParse(output)

    // Then
    expect(parsed.success).toBe(false)
  })

  it("reports invalid e-values with a stable error code", () => {
    // Given
    const output = createExperimentalOutput(0)

    // When / Then
    expectMeasurementBoundaryCode(() => parseMeasurementOutput(output), "invalid_e_value")
  })

  it("rejects experimental evidence from a stable output profile", () => {
    // Given
    const output = { ...createExperimentalOutput(2), profile: "stable" }

    // When
    const parsed = MeasurementOutputSchema.safeParse(output)

    // Then
    expect(parsed.success).toBe(false)
  })

  it.each(["warn", "fail"] as const)("rejects e-value evidence with stable read %s", (read) => {
    // Given
    const output = createExperimentalOutput(2)
    const invalid = { ...output, claims: output.claims.map((claim) => ({ ...claim, read })) }

    // When
    const parsed = MeasurementOutputSchema.safeParse(invalid)

    // Then
    expect(parsed.success).toBe(false)
  })
})
