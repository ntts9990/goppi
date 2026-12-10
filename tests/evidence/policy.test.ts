import { describe, expect, it } from "vitest"

import {
  calculateGateClaimPolicyDigest,
  GateClaimPolicySchema,
  sealGateClaimPolicy,
} from "../../src/evidence/gate-claim-policy.js"
import { createPolicy } from "./fixtures.js"

describe("GateClaimPolicySchema", () => {
  it("seals every development-stage claim set deterministically", () => {
    // Given
    const policy = createPolicy()

    // When
    const result = GateClaimPolicySchema.safeParse(policy)

    // Then
    expect(result.success).toBe(true)
    expect(policy.content_digest).toBe(calculateGateClaimPolicyDigest(policy))
    expect(policy.content_digest).toBe(
      "sha256:3ab2d00dca44d0fc06c164a0655c59165d9ff464af53695830e407d744ed1541",
    )
  })

  it.each(["same_batch", "held_in", "held_out"] as const)(
    "rejects an empty %s requirement list",
    (stage) => {
      // Given
      const policy = createPolicy()
      const payload = {
        schema: policy.schema,
        required_claims: { ...policy.required_claims, [stage]: [] },
      }

      // When
      const result = GateClaimPolicySchema.safeParse({
        ...payload,
        content_digest: calculateGateClaimPolicyDigest(payload),
      })

      // Then
      expect(result.success).toBe(false)
    },
  )

  it("rejects duplicate and over-budget requirements", () => {
    // Given
    const policy = createPolicy()
    const duplicate = [
      { claim_id: "same", effect: "validity" as const },
      { claim_id: "same", effect: "disqualifying" as const },
    ]
    const overBudget = Array.from({ length: 65 }, (_, index) => ({
      claim_id: `claim-${index}`,
      effect: "validity" as const,
    }))

    // When
    const duplicatePayload = {
      schema: policy.schema,
      required_claims: { ...policy.required_claims, held_out: duplicate },
    }
    const overBudgetPayload = {
      schema: policy.schema,
      required_claims: { ...policy.required_claims, held_out: overBudget },
    }
    const duplicateResult = GateClaimPolicySchema.safeParse({
      ...duplicatePayload,
      content_digest: calculateGateClaimPolicyDigest(duplicatePayload),
    })
    const budgetResult = GateClaimPolicySchema.safeParse({
      ...overBudgetPayload,
      content_digest: calculateGateClaimPolicyDigest(overBudgetPayload),
    })

    // Then
    expect(duplicateResult.success).toBe(false)
    expect(budgetResult.success).toBe(false)
    expect(duplicateResult.error?.issues.every((issue) => issue.path[0] !== "content_digest")).toBe(
      true,
    )
    expect(budgetResult.error?.issues.every((issue) => issue.path[0] !== "content_digest")).toBe(
      true,
    )
  })

  it("sorts declared claim sets before sealing", () => {
    // Given
    const policy = createPolicy()
    const reversed = {
      schema: policy.schema,
      required_claims: {
        ...policy.required_claims,
        held_out: [...policy.required_claims.held_out].reverse(),
      },
    }

    // When
    const resealed = sealGateClaimPolicy(reversed)

    // Then
    expect(resealed).toEqual(policy)
    expect(calculateGateClaimPolicyDigest(reversed)).toBe(policy.content_digest)
  })

  it("rejects a changed requirement with the original digest", () => {
    // Given
    const policy = createPolicy()
    const tampered = {
      ...policy,
      required_claims: {
        ...policy.required_claims,
        held_out: policy.required_claims.held_out.map((requirement) =>
          requirement.claim_id === "non_regression"
            ? { ...requirement, effect: "validity" as const }
            : requirement,
        ),
      },
    }

    // When
    const result = GateClaimPolicySchema.safeParse(tampered)

    // Then
    expect(result.success).toBe(false)
  })
})
