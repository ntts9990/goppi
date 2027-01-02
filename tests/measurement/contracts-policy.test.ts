import { describe, expect, it } from "vitest"

import { DocumentVersionError } from "../../src/measurement/document-version.js"
import {
  calculateMeasurementPolicyDigest,
  canonicalMeasurementPolicy,
  MeasurementPolicySchema,
  parseMeasurementPolicy,
  parseMeasurementRequest,
} from "../../src/measurement/policy.js"
import { expectMeasurementBoundaryCode } from "./contracts-helpers.js"
import { createProviderFixture } from "./fixed-horizon-fixtures.js"
import { createExperimentalPolicy, createStableInput } from "./fixtures.js"

describe("MeasurementPolicySchema", () => {
  it("refuses removed v1 experimental policies with VERSION_NOT_READ", () => {
    const policy = createExperimentalPolicy()

    expect(MeasurementPolicySchema.safeParse(policy).success).toBe(false)
    expect(() => parseMeasurementPolicy(policy)).toThrow(DocumentVersionError)
    expect(() => parseMeasurementRequest({ input: createStableInput(), policy })).toThrow(
      DocumentVersionError,
    )
  })

  it("rejects a policy whose expected repeats do not match its measurement input", () => {
    const policy = createProviderFixture().request.policy
    const request = { input: createStableInput(), policy }

    expectMeasurementBoundaryCode(() => parseMeasurementRequest(request), "profile_policy_mismatch")
  })

  it("canonicalizes claim order deterministically", () => {
    const policy = createProviderFixture().request.policy
    const reversed = { ...policy, stable_claims: [...policy.stable_claims].reverse() }

    const canonical = canonicalMeasurementPolicy(policy)
    const canonicalReversed = canonicalMeasurementPolicy(reversed)

    expect(canonicalReversed).toBe(canonical)
  })

  it("requires an explicit primary repeat and disabled confirmation mode", () => {
    const policy = createProviderFixture().request.policy
    const {
      primary_inference_repeat_index: _primary,
      confirmation: _confirmation,
      ...invalid
    } = policy

    expect(MeasurementPolicySchema.safeParse(invalid).success).toBe(false)
    expect(
      MeasurementPolicySchema.safeParse({
        ...policy,
        confirmation: { mode: "enabled" },
      }).success,
    ).toBe(false)
  })

  it("domain-separates a canonical policy digest and binds inferential choices", () => {
    const policy = createProviderFixture().request.policy
    const changed = {
      ...policy,
      fixed_horizon: { ...policy.fixed_horizon, non_inferiority_margin: 0.06 },
    }

    const digest = calculateMeasurementPolicyDigest(policy)

    expect(digest).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(calculateMeasurementPolicyDigest(changed)).not.toBe(digest)
  })

  it("preserves the pinned v2 A/A policy bytes while binding a declared false-fail budget", () => {
    const base = createProviderFixture().request.policy
    const parsed = parseMeasurementPolicy(base)
    if (parsed.schema !== "goppi.measurement_policy.v2") throw new Error("expected policy v2")
    const bound = {
      ...base,
      aa: { ...base.aa, max_false_fail_probability: 0.02 },
    }
    const explicitUndefined = {
      ...base,
      aa: { ...base.aa, max_false_fail_probability: undefined },
    }

    expect(parsed.aa).not.toHaveProperty("max_false_fail_probability")
    expect(canonicalMeasurementPolicy(parsed)).toBe(canonicalMeasurementPolicy(base))
    expect(canonicalMeasurementPolicy(explicitUndefined)).toBe(canonicalMeasurementPolicy(base))
    expect(calculateMeasurementPolicyDigest(explicitUndefined)).toBe(
      calculateMeasurementPolicyDigest(base),
    )
    expect(calculateMeasurementPolicyDigest(bound)).not.toBe(calculateMeasurementPolicyDigest(base))
    expect(
      calculateMeasurementPolicyDigest({
        ...bound,
        aa: { ...bound.aa, max_false_fail_probability: 0.03 },
      }),
    ).not.toBe(calculateMeasurementPolicyDigest(bound))
  })
})
