import { z } from "zod"

import { StageArtifactSchema, StageArtifactV1Schema } from "../artifacts/contracts.js"
import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../contracts/common.js"
import { DevelopmentStageSchema } from "../contracts/stage.js"
import { EvaluationClassificationSchema } from "../lifecycle/classification.js"
import { PatchLifecycleStateSchema } from "../lifecycle/state.js"
import { ConditionAuditSchema } from "../measurement/condition-audit.js"

const CYCLE_RESULT_DOMAIN = "goppi:manual-cycle-result:v1"
const CYCLE_RESULT_V2_DOMAIN = "goppi:manual-cycle-result:v2"
export const REVIEW_REPORT_DOMAIN = "goppi:review-report:v1"

export const ManualCycleResultV1PayloadSchema = z
  .object({
    schema: z.literal("goppi.manual_cycle_result.v1"),
    run_id: DigestSchema,
    status: z.enum(["completed", "paused", "stopped"]),
    classification: EvaluationClassificationSchema,
    lifecycle_state: PatchLifecycleStateSchema,
    next_stage: DevelopmentStageSchema.optional(),
    max_iterations: z.literal(1),
    stage_artifacts: z.array(StageArtifactV1Schema).readonly(),
    human_review: z.literal("required"),
    merge_authorized: z.literal(false),
    revert_authorized: z.literal(false),
  })
  .strict()
  .readonly()

export const ManualCycleResultV1Schema = ManualCycleResultV1PayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema })
  .strict()
  .readonly()
  .superRefine((result, context) => {
    if (result.content_digest !== calculateManualCycleResultDigest(result)) {
      context.addIssue({ code: "custom", message: "manual cycle result digest mismatch" })
    }
    const artifactRunMismatch = result.stage_artifacts.some(
      (artifact) => artifact.run_id !== result.run_id,
    )
    if (artifactRunMismatch) {
      context.addIssue({ code: "custom", message: "stage artifact run ID mismatch" })
    }
  })

const ManualCycleResultV2ObjectSchema = ManualCycleResultV1PayloadSchema.unwrap()
  .extend({
    schema: z.literal("goppi.manual_cycle_result.v2"),
    expected_repeats: z.number().int().min(2).max(100),
    stage_artifacts: z.array(StageArtifactSchema).readonly(),
  })
  .strict()

export const ManualCycleResultV2PayloadSchema = ManualCycleResultV2ObjectSchema.superRefine(
  (result, context) => {
    for (const artifact of result.stage_artifacts) {
      if (
        artifact.status === "evaluated" &&
        (artifact.schema !== "goppi.cycle_stage_artifact.v2" ||
          artifact.measurement_receipt.schema !== "goppi.measurement_receipt.v2" ||
          artifact.measurement_receipt.repeats.length !== result.expected_repeats)
      ) {
        context.addIssue({ code: "custom", message: "cycle repeat count mismatch" })
      }
    }
  },
).readonly()

export const ManualCycleResultV2Schema = ManualCycleResultV2ObjectSchema.extend({
  content_digest: DigestSchema,
})
  .strict()
  .superRefine((result, context) => {
    for (const artifact of result.stage_artifacts) {
      if (
        artifact.status === "evaluated" &&
        (artifact.schema !== "goppi.cycle_stage_artifact.v2" ||
          artifact.measurement_receipt.schema !== "goppi.measurement_receipt.v2" ||
          artifact.measurement_receipt.repeats.length !== result.expected_repeats)
      ) {
        context.addIssue({ code: "custom", message: "cycle repeat count mismatch" })
      }
    }
  })
  .superRefine((result, context) => {
    if (result.content_digest !== calculateManualCycleResultDigest(result)) {
      context.addIssue({ code: "custom", message: "manual cycle result digest mismatch" })
    }
    if (result.stage_artifacts.some((artifact) => artifact.run_id !== result.run_id)) {
      context.addIssue({ code: "custom", message: "stage artifact run ID mismatch" })
    }
  })
  .readonly()

export const ManualCycleResultPayloadSchema = z.discriminatedUnion("schema", [
  ManualCycleResultV1PayloadSchema,
  ManualCycleResultV2PayloadSchema,
])

export const ManualCycleResultSchema = z.discriminatedUnion("schema", [
  ManualCycleResultV1Schema,
  ManualCycleResultV2Schema,
])

export type ManualCycleResult = z.infer<typeof ManualCycleResultSchema>
export type ManualCycleResultPayload = z.infer<typeof ManualCycleResultPayloadSchema>
export type ManualCycleResultV1 = z.infer<typeof ManualCycleResultV1Schema>
export type ManualCycleResultV2 = z.infer<typeof ManualCycleResultV2Schema>

const ProposalReferenceSchema = z.discriminatedUnion("status", [
  z
    .object({ status: z.literal("not_requested") })
    .strict()
    .readonly(),
  z
    .object({ status: z.literal("available"), proposal_digest: DigestSchema })
    .strict()
    .readonly(),
  z
    .object({ status: z.literal("unavailable"), limitation: z.string().trim().min(1) })
    .strict()
    .readonly(),
])

const ConditionAuditReferenceSchema = z
  .object({
    stage_artifact_digest: DigestSchema,
    condition_audit: ConditionAuditSchema,
  })
  .strict()
  .readonly()

export const ReportRenderRequestV1Schema = z
  .object({
    schema: z.literal("goppi.review_report_request.v1"),
    cycle: ManualCycleResultV1Schema,
    condition_audits: z.array(ConditionAuditReferenceSchema).readonly().default([]),
    proposal: ProposalReferenceSchema.default({ status: "not_requested" }),
  })
  .strict()
  .readonly()

export const ReportRenderRequestV2Schema = z
  .object({
    schema: z.literal("goppi.review_report_request.v2"),
    cycle: ManualCycleResultV2Schema,
    condition_audits: z.array(ConditionAuditReferenceSchema).readonly().default([]),
    proposal: ProposalReferenceSchema.default({ status: "not_requested" }),
  })
  .strict()
  .readonly()

export const ReportRenderRequestSchema = z.discriminatedUnion("schema", [
  ReportRenderRequestV1Schema,
  ReportRenderRequestV2Schema,
])

export type ReportRenderRequest = z.infer<typeof ReportRenderRequestSchema>

export function calculateManualCycleResultDigest(input: ManualCycleResultPayload): string
export function calculateManualCycleResultDigest(input: ManualCycleResult): string
export function calculateManualCycleResultDigest(
  input: Readonly<
    Record<string, unknown> & {
      readonly schema: "goppi.manual_cycle_result.v1" | "goppi.manual_cycle_result.v2"
    }
  >,
): string
export function calculateManualCycleResultDigest(
  input: Readonly<
    Record<string, unknown> & {
      readonly schema: "goppi.manual_cycle_result.v1" | "goppi.manual_cycle_result.v2"
    }
  >,
): string {
  const payload = "content_digest" in input ? withoutResultDigest(input) : input
  return calculateLengthPrefixedSha256([
    payload.schema === "goppi.manual_cycle_result.v2"
      ? CYCLE_RESULT_V2_DOMAIN
      : CYCLE_RESULT_DOMAIN,
    canonicalJson(payload),
  ])
}

export function calculateReviewReportDigest(payload: unknown): string {
  return calculateLengthPrefixedSha256([REVIEW_REPORT_DOMAIN, canonicalJson(payload)])
}

function withoutResultDigest(
  input: Readonly<
    Record<string, unknown> & {
      readonly schema: "goppi.manual_cycle_result.v1" | "goppi.manual_cycle_result.v2"
    }
  >,
): ManualCycleResultPayload {
  const { content_digest: _digest, ...payload } = input
  return ManualCycleResultPayloadSchema.parse(payload)
}
