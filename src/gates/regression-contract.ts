import { ZodError, z } from "zod"

import { DigestSchema } from "../contracts/common.js"
import { GateEvaluationError, GateEvaluationErrorCode } from "./errors.js"
import { calculateRegressionAssessmentDigest } from "./regression-digest.js"

export const RegressionAssessmentKindSchema = z.enum([
  "stable",
  "indeterminate",
  "revert_candidate",
])

export type RegressionAssessmentKind = z.infer<typeof RegressionAssessmentKindSchema>

export const RegressionReasonCodeSchema = z.enum([
  "hard_failure",
  "disqualifying_claim_failed",
  "validity_claim_failed",
  "missing_required_claim",
  "claim_warn",
  "claim_not_measured",
  "all_required_claims_passed",
])

export type RegressionReasonCode = z.infer<typeof RegressionReasonCodeSchema>

const ReasonCodeListSchema = z
  .array(RegressionReasonCodeSchema)
  .min(1)
  .max(7)
  .readonly()
  .refine((codes) => new Set(codes).size === codes.length, {
    message: "regression reason codes must be unique",
  })

const SortedReasonCodeListSchema = ReasonCodeListSchema.refine(isSorted, {
  message: "regression reason codes must follow semantic precedence",
})

const REGRESSION_REASON_ORDER = {
  hard_failure: 0,
  disqualifying_claim_failed: 1,
  validity_claim_failed: 2,
  missing_required_claim: 3,
  claim_warn: 4,
  claim_not_measured: 5,
  all_required_claims_passed: 6,
} as const satisfies Readonly<Record<RegressionReasonCode, number>>

const RegressionAssessmentBodyShape = {
  schema: z.literal("goppi.regression_assessment.v1"),
  patch_id: z.string().trim().min(1),
  stage: z.literal("held_out"),
  assessment: RegressionAssessmentKindSchema,
  durable_state: z.literal("confirmed"),
  evidence_digest: DigestSchema,
  claim_policy_digest: DigestSchema,
  human_review: z.literal("required"),
  merge_authorized: z.literal(false),
  revert_authorized: z.literal(false),
} as const

const RegressionAssessmentSealInputSchema = z
  .object({ ...RegressionAssessmentBodyShape, reason_codes: ReasonCodeListSchema })
  .strict()
  .readonly()

export const RegressionAssessmentPayloadSchema = z
  .object({ ...RegressionAssessmentBodyShape, reason_codes: SortedReasonCodeListSchema })
  .strict()
  .readonly()
  .superRefine(validateReasonSemantics)

export type RegressionAssessmentPayload = z.infer<typeof RegressionAssessmentPayloadSchema>

export const RegressionAssessmentSchema = z
  .object({
    ...RegressionAssessmentBodyShape,
    reason_codes: SortedReasonCodeListSchema,
    content_digest: DigestSchema,
  })
  .strict()
  .readonly()
  .superRefine(validateReasonSemantics)
  .refine(
    (assessment) => assessment.content_digest === calculateRegressionAssessmentDigest(assessment),
    {
      message: "regression assessment content digest does not match contents",
      path: ["content_digest"],
    },
  )

export type RegressionAssessment = z.infer<typeof RegressionAssessmentSchema>

export function sealRegressionAssessment(input: unknown): RegressionAssessment {
  const parsed = parseBoundary(RegressionAssessmentSealInputSchema, input)
  const payload = parseBoundary(RegressionAssessmentPayloadSchema, {
    ...parsed,
    reason_codes: [...parsed.reason_codes].sort(compareReasonCodes),
  })
  return parseRegressionAssessment({
    ...payload,
    content_digest: calculateRegressionAssessmentDigest(payload),
  })
}

export function parseRegressionAssessment(input: unknown): RegressionAssessment {
  return parseBoundary(RegressionAssessmentSchema, input)
}

function parseBoundary<T>(schema: z.ZodType<T>, input: unknown): T {
  try {
    return schema.parse(input)
  } catch (error) {
    if (error instanceof ZodError) {
      throw new GateEvaluationError(
        GateEvaluationErrorCode.invalidInput,
        "regression assessment failed contract validation",
        { cause: error },
      )
    }
    throw error
  }
}

function isSorted(codes: readonly RegressionReasonCode[]): boolean {
  return codes.every(
    (code, index) => index === 0 || compareReasonCodes(codes[index - 1] ?? code, code) <= 0,
  )
}

function validateReasonSemantics(
  assessment: {
    readonly assessment: RegressionAssessmentKind
    readonly reason_codes: readonly RegressionReasonCode[]
  },
  context: z.RefinementCtx,
): void {
  const reasons = new Set(assessment.reason_codes)
  const hasRevertReason = reasons.has("hard_failure") || reasons.has("disqualifying_claim_failed")
  const hasIndeterminateReason =
    reasons.has("validity_claim_failed") ||
    reasons.has("missing_required_claim") ||
    reasons.has("claim_warn") ||
    reasons.has("claim_not_measured")
  const valid =
    (assessment.assessment === "stable" &&
      assessment.reason_codes.length === 1 &&
      reasons.has("all_required_claims_passed")) ||
    (assessment.assessment === "revert_candidate" &&
      hasRevertReason &&
      !reasons.has("all_required_claims_passed")) ||
    (assessment.assessment === "indeterminate" &&
      !hasRevertReason &&
      hasIndeterminateReason &&
      !reasons.has("all_required_claims_passed"))
  if (!valid) {
    context.addIssue({
      code: "custom",
      message: "regression assessment and reason codes are inconsistent",
      path: ["reason_codes"],
    })
  }
}

function compareReasonCodes(left: RegressionReasonCode, right: RegressionReasonCode): number {
  return REGRESSION_REASON_ORDER[left] - REGRESSION_REASON_ORDER[right]
}
