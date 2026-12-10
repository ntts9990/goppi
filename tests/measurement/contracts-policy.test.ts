import { describe, expect, it } from "vitest"

import {
  calculateMeasurementPolicyDigest,
  canonicalMeasurementPolicy,
  MeasurementPolicySchema,
  parseMeasurementPolicy,
  parseMeasurementRequest,
} from "../../src/measurement/policy.js"
import { expectMeasurementBoundaryCode } from "./contracts-helpers.js"
import { createProviderFixture } from "./fixed-horizon-fixtures.js"
import { createExperimentalPolicy, createStableInput, DIGEST_A } from "./fixtures.js"

describe("MeasurementPolicySchema", () => {
  it("rejects an enabled sequential policy without all budgets", () => {
    // Given
    const policy = createExperimentalPolicy()
    const invalid = { ...policy, sequential: { ...policy.sequential, max_cost_usd: undefined } }

    // When
    const parsed = MeasurementPolicySchema.safeParse(invalid)

    // Then
    expect(parsed.success).toBe(false)
  })

  it("reports a missing sequential budget with a stable error code", () => {
    // Given
    const policy = createExperimentalPolicy()
    const invalid = { ...policy, sequential: { ...policy.sequential, timeout_ms: undefined } }

    // When / Then
    expectMeasurementBoundaryCode(
      () => parseMeasurementPolicy(invalid),
      "sequential_budget_required",
    )
  })

  it("rejects a policy whose profile does not match its measurement input", () => {
    // Given
    const request = { input: createStableInput(), policy: createExperimentalPolicy() }

    // When / Then
    expectMeasurementBoundaryCode(() => parseMeasurementRequest(request), "profile_policy_mismatch")
  })

  it("canonicalizes claim order deterministically", () => {
    // Given
    const policy = createExperimentalPolicy()
    const reversed = { ...policy, stable_claims: [...policy.stable_claims].reverse() }

    // When
    const canonical = canonicalMeasurementPolicy(policy)
    const canonicalReversed = canonicalMeasurementPolicy(reversed)

    // Then
    expect(canonicalReversed).toBe(canonical)
  })

  it("requires an explicit primary repeat and confirmation mode", () => {
    // Given
    const policy = createExperimentalPolicy()
    const {
      primary_inference_repeat_index: _primary,
      confirmation: _confirmation,
      ...invalid
    } = policy

    // When / Then
    expect(MeasurementPolicySchema.safeParse(invalid).success).toBe(false)
  })

  it("binds the confirmation margin and prerequisites when confirmation is enabled", () => {
    // Given
    const policy = createExperimentalPolicy()
    const enabled = {
      ...policy,
      fixed_horizon: { ...policy.fixed_horizon, non_inferiority_margin: 0.15 },
      confirmation: {
        mode: "enabled" as const,
        human_approved_non_inferiority_margin: 0.15,
        gate_policy_digest: DIGEST_A,
        baseline_pilot_digest: `sha256:${"b".repeat(64)}`,
        calibration_bundle_digests: [`sha256:${"c".repeat(64)}`],
        missingness: { active: true as const, maximum_arm_missing_rate_difference: 0.05 },
      },
    }

    // When / Then
    expect(MeasurementPolicySchema.safeParse(enabled).success).toBe(true)
    expect(
      MeasurementPolicySchema.safeParse({
        ...enabled,
        fixed_horizon: { ...enabled.fixed_horizon, non_inferiority_margin: 0.2 },
      }).success,
    ).toBe(false)
  })

  it("domain-separates a canonical policy digest and binds inferential choices", () => {
    // Given
    const policy = createExperimentalPolicy()
    const changed = {
      ...policy,
      fixed_horizon: { ...policy.fixed_horizon, non_inferiority_margin: 0.06 },
    }

    // When
    const digest = calculateMeasurementPolicyDigest(policy)

    // Then
    expect(digest).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(calculateMeasurementPolicyDigest(changed)).not.toBe(digest)
  })

  it("preserves the historical A/A policy bytes while binding a declared false-fail budget", () => {
    const legacy = createProviderFixture().request.policy
    const parsed = parseMeasurementPolicy(legacy)
    const bound = {
      ...legacy,
      aa: { ...legacy.aa, max_false_fail_probability: 0.02 },
    }
    const explicitUndefined = {
      ...legacy,
      aa: { ...legacy.aa, max_false_fail_probability: undefined },
    }

    expect(parsed.aa).not.toHaveProperty("max_false_fail_probability")
    expect(canonicalMeasurementPolicy(parsed)).toBe(canonicalMeasurementPolicy(legacy))
    expect(canonicalMeasurementPolicy(explicitUndefined)).toBe(canonicalMeasurementPolicy(legacy))
    expect(calculateMeasurementPolicyDigest(legacy)).toBe(
      "sha256:e9d66df2085090327501bc1511ded93c02cc53cc3fdda2bc4207fc262bae08bc",
    )
    expect(calculateMeasurementPolicyDigest(explicitUndefined)).toBe(
      calculateMeasurementPolicyDigest(legacy),
    )
    expect(calculateMeasurementPolicyDigest(bound)).not.toBe(
      calculateMeasurementPolicyDigest(legacy),
    )
    expect(
      calculateMeasurementPolicyDigest({
        ...bound,
        aa: { ...bound.aa, max_false_fail_probability: 0.03 },
      }),
    ).not.toBe(calculateMeasurementPolicyDigest(bound))
  })

  it("binds calibration references in the policy digest", () => {
    // Given
    const policy = createExperimentalPolicy()
    const enabled = {
      ...policy,
      fixed_horizon: { ...policy.fixed_horizon, non_inferiority_margin: 0.15 },
      confirmation: {
        mode: "enabled" as const,
        human_approved_non_inferiority_margin: 0.15,
        gate_policy_digest: DIGEST_A,
        baseline_pilot_digest: `sha256:${"b".repeat(64)}`,
        calibration_bundle_digests: [`sha256:${"c".repeat(64)}`],
        missingness: { active: true as const, maximum_arm_missing_rate_difference: 0.05 },
      },
    }
    const changed = {
      ...enabled,
      confirmation: {
        ...enabled.confirmation,
        calibration_bundle_digests: [`sha256:${"d".repeat(64)}`],
      },
    }

    // When / Then
    expect(calculateMeasurementPolicyDigest(changed)).not.toBe(
      calculateMeasurementPolicyDigest(enabled),
    )
  })
})
