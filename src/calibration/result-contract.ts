import { z } from "zod"

import { DigestSchema } from "../contracts/common.js"
import { CalibrationRoleSchema } from "./contracts.js"
import { calculateCalibrationArtifactDigest } from "./digests.js"

export const CalibrationReasonCodeSchema = z.enum([
  "insufficient_real_cases",
  "missing_receipt",
  "duplicate_receipt",
  "receipt_contract_invalid",
  "receipt_binding_mismatch",
  "receipt_digest_mismatch",
  "positive_direction_reversed",
  "positive_separation_absent",
  "null_false_separation",
  "candidate_instability",
  "baseline_instability",
  "repeat_instability",
  "arm_swap_inconsistent",
  "receipt_authority_unavailable",
  "git_identity_authority_unavailable",
])

const ControlReadSchema = z.enum(["pass", "non_pass", "not_measured"])

export const HistoricalCalibrationResultSchema = z
  .object({
    schema: z.literal("goppi.historical_calibration_result.v1"),
    plan_digest: DigestSchema,
    receipts_digest: DigestSchema,
    classification: z.enum(["indeterminate", "rejected"]),
    reason_codes: z.array(CalibrationReasonCodeSchema).readonly(),
    observations: z
      .object({
        positive_cases: z.number().int().nonnegative(),
        null_cases: z.number().int().nonnegative(),
        receipts: z
          .array(
            z
              .object({
                case_id: z.string().trim().min(1),
                role: CalibrationRoleSchema,
                comparison: z.enum(["primary", "arm_swap", "baseline_self", "candidate_self"]),
                arm: z.enum(["baseline", "candidate"]),
                repeat_index: z.union([z.literal(1), z.literal(2)]),
                outcome: z.boolean(),
                receipt_digest: DigestSchema,
              })
              .strict()
              .readonly(),
          )
          .readonly(),
      })
      .strict()
      .readonly(),
    controls: z
      .object({
        positive_correct_direction: ControlReadSchema,
        null_no_false_separation: ControlReadSchema,
        arm_swap: ControlReadSchema,
        baseline_vs_baseline: ControlReadSchema,
        candidate_vs_candidate: ControlReadSchema,
      })
      .strict()
      .readonly(),
    authority: z
      .object({
        human_review: z.literal("required"),
        merge_authorized: z.literal(false),
        revert_authorized: z.literal(false),
        confirmation_authorized: z.literal(false),
      })
      .strict()
      .readonly(),
    limitations: z
      .tuple([
        z.literal("calibration_only"),
        z.literal("benchmark_claims_prohibited"),
        z.literal("does_not_measure_harness_capability"),
      ])
      .readonly(),
    content_digest: DigestSchema,
  })
  .strict()
  .readonly()
  .superRefine((result, context) => {
    const { content_digest: _ignored, ...withoutDigest } = result
    if (result.content_digest !== calculateCalibrationArtifactDigest("result", withoutDigest)) {
      context.addIssue({ code: "custom", message: "result digest does not match" })
    }
    if (result.reason_codes.length === 0) {
      context.addIssue({ code: "custom", message: "non-screened result requires a reason" })
    }
  })

export type CalibrationReasonCode = z.infer<typeof CalibrationReasonCodeSchema>
export type HistoricalCalibrationResult = z.infer<typeof HistoricalCalibrationResultSchema>
