import { describe, expect, it } from "vitest"

import { parseMeasurementInput } from "../../src/measurement/contracts.js"
import { pairStableBinary } from "../../src/measurement/paired.js"
import { measureStableBinary } from "../../src/measurement/provider.js"
import { createProviderFixture } from "./fixed-horizon-fixtures.js"
import { createStableInput, DIGEST_A } from "./fixtures.js"

const endpointReasons = ["agent_timeout", "agent_budget"] as const
const missingReasons = ["infra", "verifier_infra", "exhausted_retries"] as const

describe("primary-repeat inference boundaries", () => {
  it("keeps fixed-horizon inference unchanged when repeat one is adversarial", () => {
    // Given
    const fixture = createProviderFixture({ minimumPairs: 1 })
    const primary = fixture.request.input.observations
    const repeated = primary.map((observation) => ({
      ...observation,
      repeat_index: 1,
      outcome: { kind: "binary" as const, value: observation.variant === "baseline" },
    }))
    const repeatedRequest = {
      ...fixture,
      request: {
        ...fixture.request,
        input: {
          ...fixture.request.input,
          expected_repeats: 2,
          observations: [...primary, ...repeated],
        },
        policy: { ...fixture.request.policy, expected_repeats: 2 },
      },
    }

    // When
    const primaryOnly = measureStableBinary(fixture)
    const withAdversarialRepeat = measureStableBinary(repeatedRequest)

    // Then
    expect(withAdversarialRepeat.measurement).toEqual(primaryOnly.measurement)
    expect(withAdversarialRepeat.observations).toMatchObject({ tasks: 80, runs_per_task: 2 })
  })

  it("returns not_measured with honest pair counts when every planned primary unit is missing", () => {
    // Given
    const fixture = createProviderFixture({ pairs: [[true, true]], minimumPairs: 1 })
    const observations = fixture.request.input.observations.map((observation) => ({
      ...observation,
      outcome: {
        schema: "goppi.planned_unit_disposition.v1" as const,
        kind: "missing" as const,
        reason: "infra" as const,
        attempts: 1,
        source_receipt_digest: observation.condition_digest,
      },
    }))

    // When
    const result = measureStableBinary({
      ...fixture,
      request: { ...fixture.request, input: { ...fixture.request.input, observations } },
    })

    // Then
    expect(result.observations).toEqual({ tasks: 1, runs_per_task: 1, paired: 0, missing: 1 })
    expect(result.measurement.claims).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ claim_id: "data_completeness", read: "fail" }),
        expect.objectContaining({ claim_id: "non_regression", read: "not_measured" }),
      ]),
    )
  })

  it.each(endpointReasons)("treats %s as observed failure for either variant", (reason) => {
    // Given
    const input = createStableInput()

    // When / Then
    for (const variant of ["baseline", "candidate"] as const) {
      const observations = replacePrimaryOutcome(input, variant, {
        schema: "goppi.planned_unit_disposition.v1" as const,
        kind: "endpoint_failure" as const,
        reason,
        attempts: 1,
        source_receipt_digest: DIGEST_A,
      })
      const result = pairStableBinary(parseMeasurementInput({ ...input, observations }), [
        "case-a",
        "case-b",
      ])
      expect(result.kind).toBe("complete")
      if (result.kind !== "complete") continue
      expect(result.sample.primary_complete_pairs).toBe(2)
      expect(result.sample.missing_pairs).toBe(0)
      expect(result.sample.endpoint_failures).toMatchObject({
        total: 1,
        [variant]: 1,
        by_reason: { [reason]: 1 },
      })
    }
  })

  it.each([
    "answer_malformed",
    "answer_byte_limit",
    "answer_case_mismatch",
    "answer_duplicate_path",
    "answer_path_not_allowed",
    "no_answer",
  ] as const)("treats agent_answer (%s) as observed failure for either variant", (detail) => {
    // Given
    const input = createStableInput()

    // When / Then
    for (const variant of ["baseline", "candidate"] as const) {
      const observations = replacePrimaryOutcome(input, variant, {
        schema: "goppi.planned_unit_disposition.v1" as const,
        kind: "endpoint_failure" as const,
        reason: "agent_answer" as const,
        detail,
        attempts: 1,
        source_receipt_digest: DIGEST_A,
      })
      const result = pairStableBinary(parseMeasurementInput({ ...input, observations }), [
        "case-a",
        "case-b",
      ])
      expect(result.kind).toBe("complete")
      if (result.kind !== "complete") continue
      expect(result.sample.primary_complete_pairs).toBe(2)
      expect(result.sample.missing_pairs).toBe(0)
      expect(result.sample.endpoint_failures).toEqual({
        total: 1,
        baseline: variant === "baseline" ? 1 : 0,
        candidate: variant === "candidate" ? 1 : 0,
        by_reason: { agent_timeout: 0, agent_budget: 0, agent_answer: 1 },
      })
    }
  })

  it("refuses an agent_answer unit without a detail from the closed set", () => {
    const input = createStableInput()
    for (const detail of [undefined, "answer_suspicious", "companion_test_indeterminate"]) {
      const observations = replacePrimaryOutcome(input, "candidate", {
        schema: "goppi.planned_unit_disposition.v1" as const,
        kind: "endpoint_failure" as const,
        reason: "agent_answer" as const,
        ...(detail === undefined ? {} : { detail }),
        attempts: 1,
        source_receipt_digest: DIGEST_A,
      })
      expect(() => parseMeasurementInput({ ...input, observations })).toThrow()
    }
  })

  it.each(missingReasons)("keeps %s out of the inferential sample for either variant", (reason) => {
    // Given
    const input = createStableInput()

    // When / Then
    for (const variant of ["baseline", "candidate"] as const) {
      const observations = replacePrimaryOutcome(input, variant, {
        schema: "goppi.planned_unit_disposition.v1" as const,
        kind: "missing" as const,
        reason,
        attempts: 1,
        source_receipt_digest: DIGEST_A,
      })
      const result = pairStableBinary(parseMeasurementInput({ ...input, observations }), [
        "case-a",
        "case-b",
      ])
      expect(result.kind).toBe("complete")
      if (result.kind !== "complete") continue
      expect(result.sample.primary_complete_pairs).toBe(1)
      expect(result.sample.missing_pairs).toBe(1)
      expect(result.sample.missing_units).toMatchObject({
        total: 1,
        [variant]: 1,
        by_reason: { [reason]: 1 },
      })
    }
  })
})

function replacePrimaryOutcome(
  input: ReturnType<typeof createStableInput>,
  variant: "baseline" | "candidate",
  outcome: unknown,
) {
  return input.observations.map((observation) =>
    observation.case_id === "case-a" &&
    observation.repeat_index === 0 &&
    observation.variant === variant
      ? { ...observation, outcome }
      : observation,
  )
}
