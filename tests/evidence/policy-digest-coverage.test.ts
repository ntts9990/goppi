import { describe, expect, it } from "vitest"

import type { GateClaimPolicy } from "../../src/evidence/gate-claim-policy.js"
import { GateClaimPolicySchema } from "../../src/evidence/gate-claim-policy.js"
import { expectDigestFailure } from "./digest-test-assertions.js"
import { createPolicy, fixtureDigests } from "./fixtures.js"

type PolicyMutation = Readonly<{
  name: string
  apply: (policy: GateClaimPolicy) => unknown
}>

const SEMANTIC_MUTATIONS: readonly PolicyMutation[] = [
  {
    name: "content digest",
    apply: (policy) => ({ ...policy, content_digest: fixtureDigests.DIGEST_F }),
  },
  {
    name: "same_batch requirement",
    apply: (policy) => ({
      ...policy,
      required_claims: {
        ...policy.required_claims,
        same_batch: [{ claim_id: "changed", effect: "disqualifying" }],
      },
    }),
  },
  {
    name: "held_in requirement effect",
    apply: (policy) => ({
      ...policy,
      required_claims: {
        ...policy.required_claims,
        held_in: policy.required_claims.held_in.map((requirement) => ({
          ...requirement,
          effect: "validity" as const,
        })),
      },
    }),
  },
  {
    name: "held_out entry omission",
    apply: (policy) => ({
      ...policy,
      required_claims: {
        ...policy.required_claims,
        held_out: policy.required_claims.held_out.slice(1),
      },
    }),
  },
  {
    name: "held_out entry addition",
    apply: (policy) => ({
      ...policy,
      required_claims: {
        ...policy.required_claims,
        held_out: [
          ...policy.required_claims.held_out,
          { claim_id: "new-claim", effect: "validity" },
        ],
      },
    }),
  },
]

const STRUCTURAL_MUTATIONS: readonly PolicyMutation[] = [
  { name: "schema changed", apply: (value) => ({ ...value, schema: "unknown" }) },
  { name: "top-level field omitted", apply: omitPolicyRequirements },
  { name: "stage field omitted", apply: omitHeldOutRequirements },
  { name: "requirement field omitted", apply: omitRequirementEffect },
  { name: "unknown top-level field", apply: (value) => ({ ...value, unknown: true }) },
  {
    name: "unknown nested field",
    apply: (value) => ({
      ...value,
      required_claims: { ...value.required_claims, unknown: [] },
    }),
  },
]

describe("gate claim policy digest coverage", () => {
  it.each(SEMANTIC_MUTATIONS)("rejects semantic mutation: $name", ({ apply }) => {
    // Given
    const policy = createPolicy()

    // When
    const result = GateClaimPolicySchema.safeParse(apply(policy))

    // Then
    expectDigestFailure(result)
  })

  it.each(STRUCTURAL_MUTATIONS)("rejects structural mutation: $name", ({ apply }) => {
    // Given
    const policy = createPolicy()

    // When
    const result = GateClaimPolicySchema.safeParse(apply(policy))

    // Then
    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.issues.every((issue) => issue.path[0] !== "content_digest")).toBe(true)
    }
  })
})

function omitPolicyRequirements(policy: GateClaimPolicy): unknown {
  const { required_claims: _omitted, ...remainder } = policy
  return remainder
}

function omitHeldOutRequirements(policy: GateClaimPolicy): unknown {
  const { held_out: _omitted, ...requirements } = policy.required_claims
  return { ...policy, required_claims: requirements }
}

function omitRequirementEffect(policy: GateClaimPolicy): unknown {
  const first = policy.required_claims.same_batch[0]
  if (first === undefined) {
    throw new Error("fixture must contain a same-batch requirement")
  }
  const { effect: _omitted, ...requirement } = first
  return {
    ...policy,
    required_claims: { ...policy.required_claims, same_batch: [requirement] },
  }
}
