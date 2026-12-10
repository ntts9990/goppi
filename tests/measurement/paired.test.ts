import { describe, expect, it } from "vitest"

import { parseMeasurementInput } from "../../src/measurement/contracts.js"
import { pairStableBinary } from "../../src/measurement/paired.js"
import { createStableInput, DIGEST_A } from "./fixtures.js"

describe("primary-repeat binary pairing", () => {
  it("uses one independent pair per case when k equals two", () => {
    // Given
    const input = parseMeasurementInput(createStableInput())

    // When
    const result = pairStableBinary(input, ["case-a", "case-b"])

    // Then
    expect(result.kind).toBe("complete")
    if (result.kind !== "complete") return
    expect(result.sample.counts).toEqual({
      fail_fail: 1,
      fail_pass: 1,
      pass_fail: 0,
      pass_pass: 0,
    })
    expect(result.sample.unique_cases).toBe(2)
    expect(result.sample.planned_primary_pairs).toBe(2)
    expect(result.sample.primary_complete_pairs).toBe(2)
    expect(result.sample.all_complete_pairs).toBe(4)
    expect(result.sample.variant_runs).toBe(8)
  })

  it("keeps primary inference when a non-primary repeat is explicitly missing", () => {
    // Given
    const input = createStableInput()
    const observations = input.observations.map((observation) =>
      observation.case_id === "case-a" &&
      observation.repeat_index === 1 &&
      observation.variant === "candidate"
        ? {
            ...observation,
            outcome: {
              schema: "goppi.planned_unit_disposition.v1" as const,
              kind: "missing" as const,
              reason: "infra" as const,
              attempts: 1,
              source_receipt_digest: DIGEST_A,
            },
          }
        : observation,
    )

    // When
    const result = pairStableBinary(parseMeasurementInput({ ...input, observations }), [
      "case-a",
      "case-b",
    ])

    // Then
    expect(result.kind).toBe("complete")
    if (result.kind !== "complete") return
    expect(result.sample.primary_complete_pairs).toBe(2)
    expect(result.sample.all_complete_pairs).toBe(3)
    expect(result.sample.missing_units).toEqual({
      total: 1,
      baseline: 0,
      candidate: 1,
      by_reason: { infra: 1, verifier_infra: 0, exhausted_retries: 0, not_started: 0 },
    })
  })

  it("counts endpoint failure as false for the predeclared binary endpoint", () => {
    // Given
    const input = createStableInput()
    const observations = input.observations.map((observation) =>
      observation.case_id === "case-a" &&
      observation.repeat_index === 0 &&
      observation.variant === "candidate"
        ? {
            ...observation,
            outcome: {
              schema: "goppi.planned_unit_disposition.v1" as const,
              kind: "endpoint_failure" as const,
              reason: "agent_timeout" as const,
              attempts: 1,
              source_receipt_digest: DIGEST_A,
            },
          }
        : observation,
    )

    // When
    const result = pairStableBinary(parseMeasurementInput({ ...input, observations }), [
      "case-a",
      "case-b",
    ])

    // Then
    expect(result.kind).toBe("complete")
    if (result.kind !== "complete") return
    expect(result.sample.counts).toEqual({
      fail_fail: 2,
      fail_pass: 0,
      pass_fail: 0,
      pass_pass: 0,
    })
    expect(result.sample.endpoint_failures).toEqual({
      total: 1,
      baseline: 0,
      candidate: 1,
      by_reason: { agent_timeout: 1, agent_budget: 0 },
    })
  })

  it("keeps an infrastructure failure missing from the inferential sample", () => {
    // Given
    const input = createStableInput()
    const observations = input.observations.map((observation) =>
      observation.case_id === "case-a" &&
      observation.repeat_index === 0 &&
      observation.variant === "candidate"
        ? {
            ...observation,
            outcome: {
              schema: "goppi.planned_unit_disposition.v1" as const,
              kind: "missing" as const,
              reason: "verifier_infra" as const,
              attempts: 1,
              source_receipt_digest: DIGEST_A,
            },
          }
        : observation,
    )

    // When
    const result = pairStableBinary(parseMeasurementInput({ ...input, observations }), [
      "case-a",
      "case-b",
    ])

    // Then
    expect(result.kind).toBe("complete")
    if (result.kind !== "complete") return
    expect(result.sample.primary_complete_pairs).toBe(1)
    expect(result.sample.missing_pairs).toBe(1)
    expect(result.sample.missing_units.by_reason.verifier_infra).toBe(1)
  })
})

describe("planned-unit disposition contract", () => {
  it.each([
    { kind: "endpoint_failure", reason: "agent_timeout" },
    { kind: "endpoint_failure", reason: "agent_budget" },
    { kind: "missing", reason: "infra" },
    { kind: "missing", reason: "verifier_infra" },
    { kind: "missing", reason: "exhausted_retries" },
    { kind: "missing", reason: "not_started" },
  ] as const)("accepts an explicit $kind:$reason disposition", (disposition) => {
    // Given
    const input = createStableInput()
    const first = input.observations[0]
    if (first === undefined) throw new Error("fixture requires an observation")
    const outcome = {
      schema: "goppi.planned_unit_disposition.v1",
      ...disposition,
      ...(disposition.reason === "not_started"
        ? { attempts: 0 }
        : { attempts: 1, source_receipt_digest: DIGEST_A }),
    }

    // When
    const parsed = parseMeasurementInput({
      ...input,
      observations: [{ ...first, outcome }, ...input.observations.slice(1)],
    })

    // Then
    expect(parsed.observations).toHaveLength(input.observations.length)
  })

  it("accepts an explicitly observed v1 binary outcome", () => {
    // Given
    const input = createStableInput()
    const first = input.observations[0]
    if (first === undefined) throw new Error("fixture requires an observation")
    const outcome = {
      schema: "goppi.planned_unit_disposition.v1",
      kind: "observed",
      attempts: 1,
      source_receipt_digest: DIGEST_A,
      outcome: { kind: "binary", value: true },
    }

    // When
    const parsed = parseMeasurementInput({
      ...input,
      observations: [{ ...first, outcome }, ...input.observations.slice(1)],
    })

    // Then
    expect(parsed.observations).toHaveLength(input.observations.length)
  })

  it.each([
    {
      schema: "goppi.planned_unit_disposition.v1",
      kind: "endpoint_failure",
      reason: "agent_timeout",
      attempts: 0,
      source_receipt_digest: DIGEST_A,
    },
    {
      schema: "goppi.planned_unit_disposition.v1",
      kind: "missing",
      reason: "not_started",
      attempts: 0,
      source_receipt_digest: DIGEST_A,
    },
  ] as const)("rejects an incoherent disposition provenance", (outcome) => {
    // Given
    const input = createStableInput()
    const first = input.observations[0]
    if (first === undefined) throw new Error("fixture requires an observation")

    // When
    const parse = (): unknown =>
      parseMeasurementInput({
        ...input,
        observations: [{ ...first, outcome }, ...input.observations.slice(1)],
      })

    // Then
    expect(parse).toThrow()
  })
})
