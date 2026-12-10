import { describe, expect, it } from "vitest"

import { measureStableBinary } from "../../src/measurement/provider.js"
import { createProviderFixture } from "./fixed-horizon-fixtures.js"

describe("stable provider observation accounting", () => {
  it("reports unique tasks rather than case-repeat pairs", () => {
    // Given
    const fixture = createProviderFixture({
      pairs: [
        [false, true],
        [true, true],
      ],
      minimumPairs: 1,
    })
    const primary = fixture.request.input.observations
    const repeated = primary.map((observation) => ({ ...observation, repeat_index: 1 }))
    const request = {
      ...fixture.request,
      input: {
        ...fixture.request.input,
        expected_repeats: 2,
        observations: [...primary, ...repeated],
      },
      policy: { ...fixture.request.policy, expected_repeats: 2 },
    }

    // When
    const result = measureStableBinary({ ...fixture, request })

    // Then
    expect(result.observations).toEqual({ tasks: 2, runs_per_task: 2, paired: 2, missing: 0 })
    expect(result.accounting).toEqual({
      unique_cases: 2,
      planned_primary_pairs: 2,
      primary_complete_pairs: 2,
      all_complete_pairs: 4,
      variant_attempts: 8,
      missing_units: {
        total: 0,
        baseline: 0,
        candidate: 0,
        by_reason: { infra: 0, verifier_infra: 0, exhausted_retries: 0, not_started: 0 },
      },
      endpoint_failures: {
        total: 0,
        baseline: 0,
        candidate: 0,
        by_reason: { agent_timeout: 0, agent_budget: 0 },
      },
    })
  })

  it("leaves non-regression unmeasured when worst-case missingness cannot establish it", () => {
    // Given
    const fixture = createProviderFixture({
      pairs: Array.from({ length: 8 }, () => [true, true] as const),
      minimumPairs: 1,
    })
    const firstCandidate = fixture.request.input.observations.find(
      (observation) => observation.variant === "candidate",
    )
    if (firstCandidate === undefined) throw new Error("fixture requires a candidate observation")
    const observations = fixture.request.input.observations.map((observation) =>
      observation === firstCandidate
        ? {
            ...observation,
            outcome: {
              schema: "goppi.planned_unit_disposition.v1" as const,
              kind: "missing" as const,
              reason: "verifier_infra" as const,
              attempts: 1,
              source_receipt_digest: observation.condition_digest,
            },
          }
        : observation,
    )
    const request = {
      ...fixture.request,
      input: { ...fixture.request.input, observations },
      policy: {
        ...fixture.request.policy,
        completeness: { maximum_case_drop_rate: 0.2 },
      },
    }

    // When
    const result = measureStableBinary({ ...fixture, request })

    // Then
    expect(result.measurement.claims).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ claim_id: "catastrophe_absence", read: "pass" }),
        expect.objectContaining({ claim_id: "data_completeness", read: "pass" }),
        expect.objectContaining({ claim_id: "non_regression", read: "not_measured" }),
        expect.objectContaining({ claim_id: "selection_validity", read: "pass" }),
      ]),
    )
    expect(result.observations).toEqual({ tasks: 8, runs_per_task: 1, paired: 7, missing: 1 })
  })

  it("withholds non-regression for balanced missingness on different cases", () => {
    const fixture = createProviderFixture({
      pairs: Array.from({ length: 40 }, () => [true, true] as const),
      minimumPairs: 30,
    })
    const observations = fixture.request.input.observations.map((observation) => {
      const caseIndex = Number(observation.case_id.slice(-3))
      const baselineMissing = caseIndex < 4 && observation.variant === "baseline"
      const candidateMissing =
        caseIndex >= 4 && caseIndex < 8 && observation.variant === "candidate"
      if (!baselineMissing && !candidateMissing) return observation
      return {
        ...observation,
        outcome: {
          schema: "goppi.planned_unit_disposition.v1" as const,
          kind: "missing" as const,
          reason: "infra" as const,
          attempts: 1,
          source_receipt_digest: observation.condition_digest,
        },
      }
    })
    const result = measureStableBinary({
      ...fixture,
      request: {
        ...fixture.request,
        input: { ...fixture.request.input, observations },
        policy: {
          ...fixture.request.policy,
          completeness: { maximum_case_drop_rate: 0.25 },
        },
      },
    })

    expect(result.measurement.claims).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ claim_id: "data_completeness", read: "pass" }),
        expect.objectContaining({ claim_id: "non_regression", read: "not_measured" }),
      ]),
    )
    expect(result.missingness_sensitivity).toMatchObject({
      planned_cases: 40,
      complete_cases: 32,
      missingness: {
        baseline_missing: 4,
        candidate_missing: 4,
        arm_missing_rate_difference: 0,
      },
      confirmation_eligible: false,
      reasons: ["worst_case_non_inferiority_not_established"],
    })
  })

  it("populates deterministic accounting and sensitivity when measurement fails closed", () => {
    // Given
    const fixture = createProviderFixture({
      pairs: [
        [true, true],
        [true, true],
      ],
    })

    // When
    const result = measureStableBinary({ ...fixture, request: { schema: "invalid" } })

    // Then
    expect(result.accounting).toMatchObject({
      unique_cases: 2,
      planned_primary_pairs: 2,
      primary_complete_pairs: 0,
      all_complete_pairs: 0,
      variant_attempts: null,
    })
    expect(result.missingness_sensitivity).toMatchObject({
      planned_cases: 2,
      complete_cases: 0,
      confirmation_eligible: false,
    })
    expect(result.confirmation_readiness).toEqual({
      read: "not_measured",
      reasons: ["stable_prerequisites_unavailable"],
      power_guaranteed: false,
    })
  })

  it("preserves observed attempt and disposition accounting when only policy parsing fails", () => {
    // Given
    const fixture = createProviderFixture({
      pairs: [
        [true, true],
        [true, true],
      ],
    })
    const observations = fixture.request.input.observations.map((observation) => {
      if (observation.case_id === "case-000" && observation.variant === "baseline") {
        return {
          ...observation,
          outcome: {
            schema: "goppi.planned_unit_disposition.v1" as const,
            kind: "endpoint_failure" as const,
            reason: "agent_timeout" as const,
            attempts: 2,
            source_receipt_digest: observation.condition_digest,
          },
        }
      }
      if (observation.case_id === "case-001" && observation.variant === "candidate") {
        return {
          ...observation,
          outcome: {
            schema: "goppi.planned_unit_disposition.v1" as const,
            kind: "missing" as const,
            reason: "verifier_infra" as const,
            attempts: 3,
            source_receipt_digest: observation.condition_digest,
          },
        }
      }
      return observation
    })
    const request = {
      ...fixture.request,
      input: { ...fixture.request.input, observations },
      policy: { ...fixture.request.policy, confirmation: undefined },
    }

    // When
    const result = measureStableBinary({ ...fixture, request })

    // Then
    expect(result.accounting).toMatchObject({
      primary_complete_pairs: 1,
      all_complete_pairs: 1,
      variant_attempts: 7,
      endpoint_failures: {
        total: 1,
        baseline: 1,
        candidate: 0,
        by_reason: { agent_timeout: 1, agent_budget: 0 },
      },
      missing_units: {
        total: 1,
        baseline: 0,
        candidate: 1,
        by_reason: { infra: 0, verifier_infra: 1, exhausted_retries: 0, not_started: 0 },
      },
    })
  })

  it("keeps recovered repeat accounting and observations consistent when policy parsing fails", () => {
    // Given
    const fixture = createProviderFixture({
      pairs: [
        [true, true],
        [true, true],
      ],
    })
    const primary = fixture.request.input.observations
    const repeated = primary.map((observation) => ({ ...observation, repeat_index: 1 }))
    const request = {
      ...fixture.request,
      input: {
        ...fixture.request.input,
        expected_repeats: 2,
        observations: [...primary, ...repeated],
      },
      policy: { ...fixture.request.policy, expected_repeats: 2, confirmation: undefined },
    }

    // When
    const result = measureStableBinary({ ...fixture, request })

    // Then
    expect(result.observations).toEqual({ tasks: 2, runs_per_task: 2, paired: 2, missing: 0 })
    expect(result.accounting).toEqual({
      unique_cases: 2,
      planned_primary_pairs: 2,
      primary_complete_pairs: 2,
      all_complete_pairs: 4,
      variant_attempts: 8,
      missing_units: {
        total: 0,
        baseline: 0,
        candidate: 0,
        by_reason: { infra: 0, verifier_infra: 0, exhausted_retries: 0, not_started: 0 },
      },
      endpoint_failures: {
        total: 0,
        baseline: 0,
        candidate: 0,
        by_reason: { agent_timeout: 0, agent_budget: 0 },
      },
    })
  })
})
