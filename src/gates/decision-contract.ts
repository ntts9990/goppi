import { ZodError, z } from "zod"

import { DigestSchema } from "../contracts/common.js"
import { DevelopmentStageSchema, TraceReportStageSchema } from "../contracts/stage.js"
import { EvidenceBundleV2Schema } from "../evidence/evidence-contract.js"
import {
  type GateClaimPolicy,
  GateClaimPolicySchema,
  requirementsForStage,
} from "../evidence/gate-claim-policy.js"
import { EvaluationClassificationSchema } from "../lifecycle/classification.js"
import { PatchLifecycleStateSchema } from "../lifecycle/state.js"
import { calculateAcceptanceDecisionDigest } from "./decision-digest.js"
import {
  GateEvaluationError,
  GateEvaluationErrorCode,
  UnsupportedGateStageCause,
} from "./errors.js"

export const AcceptanceReasonCodeSchema = z.enum([
  "hard_failure",
  "disqualifying_claim_failed",
  "validity_claim_failed",
  "missing_required_claim",
  "claim_warn",
  "claim_not_measured",
  "stage_screened",
  "stage_confirmed",
  "lifecycle_ineligible",
])

export type AcceptanceReasonCode = z.infer<typeof AcceptanceReasonCodeSchema>

const ACCEPTANCE_REASON_ORDER = {
  hard_failure: 0,
  disqualifying_claim_failed: 1,
  validity_claim_failed: 2,
  missing_required_claim: 3,
  claim_warn: 4,
  claim_not_measured: 5,
  stage_screened: 6,
  stage_confirmed: 7,
  lifecycle_ineligible: 8,
} as const satisfies Readonly<Record<AcceptanceReasonCode, number>>

const ReasonCodeListSchema = z
  .array(AcceptanceReasonCodeSchema)
  .min(1)
  .max(9)
  .readonly()
  .refine((codes) => new Set(codes).size === codes.length, {
    message: "acceptance reason codes must be unique",
  })

const SortedReasonCodeListSchema = ReasonCodeListSchema.refine(isSorted, {
  message: "acceptance reason codes must follow semantic precedence",
})

const AcceptanceDecisionBodySchema = z
  .object({
    schema: z.literal("goppi.acceptance_decision.v1"),
    patch_id: z.string().trim().min(1),
    stage: DevelopmentStageSchema,
    classification: EvaluationClassificationSchema,
    from_state: PatchLifecycleStateSchema,
    next_state: PatchLifecycleStateSchema,
    evidence_digest: DigestSchema,
    claim_policy_digest: DigestSchema,
    human_review: z.literal("required"),
    merge_authorized: z.literal(false),
  })
  .strict()
  .readonly()

const AcceptanceDecisionSealInputSchema = AcceptanceDecisionBodySchema.unwrap()
  .extend({ reason_codes: ReasonCodeListSchema })
  .strict()
  .readonly()

export const AcceptanceDecisionPayloadSchema = AcceptanceDecisionBodySchema.unwrap()
  .extend({ reason_codes: SortedReasonCodeListSchema })
  .strict()
  .readonly()

export type AcceptanceDecisionPayload = z.infer<typeof AcceptanceDecisionPayloadSchema>

export const AcceptanceDecisionSchema = AcceptanceDecisionPayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema })
  .strict()
  .readonly()
  .refine((decision) => decision.content_digest === calculateAcceptanceDecisionDigest(decision), {
    message: "acceptance decision content digest does not match contents",
    path: ["content_digest"],
  })

export type AcceptanceDecision = z.infer<typeof AcceptanceDecisionSchema>

export const GateEvaluationRequestSchema = z
  .object({
    schema: z.literal("goppi.gate_evaluation_request.v1"),
    policy: GateClaimPolicySchema,
    evidence: EvidenceBundleV2Schema,
    current_state: PatchLifecycleStateSchema,
  })
  .strict()
  .readonly()

export type GateEvaluationRequest = z.infer<typeof GateEvaluationRequestSchema>

const GateEvaluationStageProbeSchema = z
  .object({
    evidence: z.object({ basis: TraceReportStageSchema }).passthrough(),
  })
  .passthrough()

export function parseGateEvaluationRequest(input: unknown): GateEvaluationRequest {
  const stage = parseBoundary(GateEvaluationStageProbeSchema, input).evidence.basis
  if (stage === "sealed_test") {
    const cause = new UnsupportedGateStageCause(stage)
    throw new GateEvaluationError(GateEvaluationErrorCode.unsupportedStage, cause.message, {
      cause,
      context: { stage },
    })
  }
  const request = parseBoundary(GateEvaluationRequestSchema, input)
  validatePolicyBinding(request)
  validateClaims(request.policy, request.evidence.basis, request.evidence.signals)
  return request
}

export function sealAcceptanceDecision(input: unknown): AcceptanceDecision {
  const parsed = parseBoundary(AcceptanceDecisionSealInputSchema, input)
  const payload = parseBoundary(AcceptanceDecisionPayloadSchema, {
    ...parsed,
    reason_codes: [...parsed.reason_codes].sort(compareReasonCodes),
  })
  return parseAcceptanceDecision({
    ...payload,
    content_digest: calculateAcceptanceDecisionDigest(payload),
  })
}

export function parseAcceptanceDecision(input: unknown): AcceptanceDecision {
  return parseBoundary(AcceptanceDecisionSchema, input)
}

function validatePolicyBinding(request: GateEvaluationRequest): void {
  if (request.policy.content_digest === request.evidence.claim_policy_digest) {
    return
  }
  throw new GateEvaluationError(
    GateEvaluationErrorCode.policyDigestMismatch,
    "evidence is not bound to the supplied gate claim policy",
    {
      context: {
        expected_digest: request.evidence.claim_policy_digest,
        actual_digest: request.policy.content_digest,
      },
    },
  )
}

function validateClaims(
  policy: GateClaimPolicy,
  stage: GateEvaluationRequest["evidence"]["basis"],
  signals: GateEvaluationRequest["evidence"]["signals"],
): void {
  const expected = new Set(requirementsForStage(policy, stage).map((claim) => claim.claim_id))
  const seen = new Set<string>()
  for (const signal of signals) {
    if (seen.has(signal.claim_id)) {
      throw claimError(GateEvaluationErrorCode.duplicateClaim, signal.claim_id)
    }
    if (!expected.has(signal.claim_id)) {
      throw claimError(GateEvaluationErrorCode.unexpectedClaim, signal.claim_id)
    }
    seen.add(signal.claim_id)
  }
}

function claimError(
  code:
    | typeof GateEvaluationErrorCode.duplicateClaim
    | typeof GateEvaluationErrorCode.unexpectedClaim,
  claimId: string,
): GateEvaluationError {
  return new GateEvaluationError(code, `gate evidence contains ${code} ${claimId}`, {
    context: { claim_id: claimId },
  })
}

function parseBoundary<T>(schema: z.ZodType<T>, input: unknown): T {
  try {
    return schema.parse(input)
  } catch (error) {
    if (error instanceof ZodError) {
      throw new GateEvaluationError(
        GateEvaluationErrorCode.invalidInput,
        "gate input failed contract validation",
        { cause: error },
      )
    }
    throw error
  }
}

function isSorted(codes: readonly AcceptanceReasonCode[]): boolean {
  return codes.every(
    (code, index) => index === 0 || compareReasonCodes(codes[index - 1] ?? code, code) <= 0,
  )
}

function compareReasonCodes(left: AcceptanceReasonCode, right: AcceptanceReasonCode): number {
  return ACCEPTANCE_REASON_ORDER[left] - ACCEPTANCE_REASON_ORDER[right]
}
