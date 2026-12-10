import { describe, expect, it } from "vitest"

import { MeasurementInputSchema, parseMeasurementInput } from "../../src/measurement/contracts.js"
import { MeasurementContractError } from "../../src/measurement/errors.js"
import { expectMeasurementBoundaryCode } from "./contracts-helpers.js"
import { createStableInput, DIGEST_A } from "./fixtures.js"

describe("MeasurementInputSchema", () => {
  it("accepts complete binary pairs independent of observation order", () => {
    // Given
    const input = createStableInput()

    // When
    const parsed = MeasurementInputSchema.safeParse(input)

    // Then
    expect(parsed.success).toBe(true)
  })

  it("rejects a duplicate variant and pair key", () => {
    // Given
    const input = createStableInput()
    const observations = input.observations

    // When / Then
    expectMeasurementBoundaryCode(
      () => parseMeasurementInput({ ...input, observations: [...observations, observations[0]] }),
      "duplicate_pair_key",
    )
  })

  it("rejects an observation whose config does not match its declared variant", () => {
    // Given
    const input = createStableInput()
    const observations = input.observations
    const invalid = { ...observations[0], config_digest: DIGEST_A }

    // When / Then
    expectMeasurementBoundaryCode(
      () => parseMeasurementInput({ ...input, observations: [invalid, ...observations.slice(1)] }),
      "unmatched_variant",
    )
  })

  it("rejects conditions that differ within a baseline/candidate pair", () => {
    // Given
    const input = createStableInput()
    const observations = input.observations
    const invalid = { ...observations[0], condition_digest: DIGEST_A }

    // When / Then
    expectMeasurementBoundaryCode(
      () => parseMeasurementInput({ ...input, observations: [invalid, ...observations.slice(1)] }),
      "mismatched_condition",
    )
  })

  it("accepts a missing planned unit for provider-level missingness analysis", () => {
    // Given
    const input = createStableInput()
    const observations = input.observations

    // When
    const parsed = MeasurementInputSchema.safeParse({
      ...input,
      observations: observations.slice(1),
    })

    // Then
    expect(parsed.success).toBe(true)
  })

  it("rejects a repeat index outside the declared fixed horizon", () => {
    // Given
    const input = createStableInput()
    const surplus = { ...input.observations[0], repeat_index: input.expected_repeats }

    // When / Then
    expectMeasurementBoundaryCode(
      () => parseMeasurementInput({ ...input, observations: [...input.observations, surplus] }),
      "missing_repeat",
    )
  })

  it("rejects a scalar outcome from the stable profile", () => {
    // Given
    const input = createStableInput()
    const observations = input.observations
    const invalid = { ...observations[0], outcome: { kind: "scalar", value: 0.75 } }

    // When / Then
    expectMeasurementBoundaryCode(
      () => parseMeasurementInput({ ...input, observations: [invalid, ...observations.slice(1)] }),
      "stable_scalar_outcome",
    )
  })

  it("surfaces typed contract failures", () => {
    // Given
    const input = { schema: "unknown" }

    // When
    const capture = (): void => {
      parseMeasurementInput(input)
    }

    // Then
    expect(capture).toThrowError(MeasurementContractError)
  })
})
