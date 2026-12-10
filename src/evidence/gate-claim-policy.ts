import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../contracts/common.js"
import type { DevelopmentStage } from "../contracts/stage.js"

const POLICY_DIGEST_DOMAIN = "goppi:gate-claim-policy-digest:v1"

export const ClaimIdSchema = z.string().trim().min(1)

export const GateClaimRequirementSchema = z
  .object({
    claim_id: ClaimIdSchema,
    effect: z.enum(["disqualifying", "validity"]),
  })
  .strict()
  .readonly()

export type GateClaimRequirement = z.infer<typeof GateClaimRequirementSchema>

const RequirementListSchema = z
  .array(GateClaimRequirementSchema)
  .min(1)
  .max(64)
  .readonly()
  .refine(
    (requirements) =>
      new Set(requirements.map((item) => item.claim_id)).size === requirements.length,
    {
      message: "gate claim IDs must be unique within a development stage",
    },
  )

const RequiredClaimsSchema = z
  .object({
    same_batch: RequirementListSchema,
    held_in: RequirementListSchema,
    held_out: RequirementListSchema,
  })
  .strict()
  .readonly()

export const GATE_CLAIM_POLICY_SCHEMA = "goppi.gate_claim_policy.v1" as const

export const GateClaimPolicyPayloadSchema = z
  .object({
    schema: z.literal(GATE_CLAIM_POLICY_SCHEMA),
    required_claims: RequiredClaimsSchema,
  })
  .strict()
  .readonly()

export type GateClaimPolicyPayload = z.infer<typeof GateClaimPolicyPayloadSchema>

export const GateClaimPolicySchema = GateClaimPolicyPayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema })
  .strict()
  .readonly()
  .refine((policy) => policy.content_digest === calculateGateClaimPolicyDigest(policy), {
    message: "gate claim policy content digest does not match contents",
    path: ["content_digest"],
  })

export type GateClaimPolicy = z.infer<typeof GateClaimPolicySchema>

export function calculateGateClaimPolicyDigest(policy: GateClaimPolicyPayload): string {
  return calculateLengthPrefixedSha256([
    POLICY_DIGEST_DOMAIN,
    canonicalJson(
      normalizePolicy({ schema: policy.schema, required_claims: policy.required_claims }),
    ),
  ])
}

export function sealGateClaimPolicy(input: unknown): GateClaimPolicy {
  const parsed = GateClaimPolicyPayloadSchema.parse(input)
  const payload = normalizePolicy(parsed)
  return GateClaimPolicySchema.parse({
    ...payload,
    content_digest: calculateGateClaimPolicyDigest(payload),
  })
}

export function requirementsForStage(
  policy: GateClaimPolicy,
  stage: DevelopmentStage,
): readonly GateClaimRequirement[] {
  return policy.required_claims[stage]
}

function normalizePolicy(policy: GateClaimPolicyPayload): GateClaimPolicyPayload {
  return {
    ...policy,
    required_claims: {
      same_batch: [...policy.required_claims.same_batch].sort(compareRequirements),
      held_in: [...policy.required_claims.held_in].sort(compareRequirements),
      held_out: [...policy.required_claims.held_out].sort(compareRequirements),
    },
  }
}

function compareRequirements(left: GateClaimRequirement, right: GateClaimRequirement): number {
  return compareText(left.claim_id, right.claim_id) || compareText(left.effect, right.effect)
}

function compareText(left: string, right: string): number {
  if (left < right) {
    return -1
  }
  if (left > right) {
    return 1
  }
  return 0
}
