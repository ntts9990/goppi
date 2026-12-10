import { z } from "zod"

import { VerifierEvidenceBundleSchema } from "../../binding/types.js"
import { DigestSchema } from "../../contracts/common.js"
import { PatchManifestV2Schema } from "../../contracts/patch-manifest-v2.js"
import { DevelopmentStageSchema } from "../../contracts/stage.js"
import { StageStopReceiptSchema } from "../../measurement/receipts.js"
import {
  CompletedRepeatEvidenceSchema,
  MAX_REPEATED_EXECUTIONS,
  MIN_REPEATED_EXECUTIONS,
} from "../../measurement/repeat-evidence.js"

export const CYCLE_STAGES = ["same_batch", "held_in", "held_out"] as const

const RequestedStagesSchema = z
  .array(DevelopmentStageSchema)
  .length(CYCLE_STAGES.length)
  .readonly()
  .refine((stages) => stages.every((stage, index) => stage === CYCLE_STAGES[index]), {
    message: "cycle stages must use the complete development sequence",
  })

const ManualCycleRequestV1ObjectSchema = z
  .object({
    schema: z.literal("goppi.manual_cycle_request.v1"),
    approved_draft_digest: DigestSchema,
    patch: PatchManifestV2Schema,
    max_iterations: z.literal(1).default(1),
    stages: RequestedStagesSchema.default(CYCLE_STAGES),
    resume_run_id: DigestSchema.optional(),
    pause_after_stage: DevelopmentStageSchema.optional(),
  })
  .strict()

export const ManualCycleRequestV1Schema = ManualCycleRequestV1ObjectSchema.readonly()

export const ManualCycleRequestV2Schema = ManualCycleRequestV1ObjectSchema.extend({
  schema: z.literal("goppi.manual_cycle_request.v2"),
  execution_identity_digest: DigestSchema,
})
  .strict()
  .readonly()

export const ManualCycleRequestSchema = z.discriminatedUnion("schema", [
  ManualCycleRequestV1Schema,
  ManualCycleRequestV2Schema,
])

export type ManualCycleRequest = z.infer<typeof ManualCycleRequestSchema>

const CompletedStageResultSchema = z
  .object({
    kind: z.literal("completed"),
    baseline: VerifierEvidenceBundleSchema,
    candidate: VerifierEvidenceBundleSchema,
  })
  .strict()
  .readonly()

const CompletedRepeatedStageResultSchema = z
  .object({
    kind: z.literal("completed_repeats"),
    repeats: z
      .array(CompletedRepeatEvidenceSchema)
      .min(MIN_REPEATED_EXECUTIONS)
      .max(MAX_REPEATED_EXECUTIONS)
      .readonly(),
  })
  .strict()
  .readonly()
  .superRefine((result, context) => {
    result.repeats.forEach((repeat, index) => {
      if (repeat.repeat_index !== index) {
        context.addIssue({
          code: "custom",
          path: ["repeats", index, "repeat_index"],
          message: "repeat indices must be contiguous and ascending",
        })
      }
    })
    if (
      new Set(result.repeats.map((repeat) => repeat.repeat_run_id)).size !== result.repeats.length
    ) {
      context.addIssue({ code: "custom", message: "repeat run IDs must be unique" })
    }
  })

const StoppedStageResultSchema = z
  .object({
    kind: z.literal("stopped"),
    receipt: StageStopReceiptSchema,
  })
  .strict()
  .readonly()

export const StageExecutionResultSchema = z.discriminatedUnion("kind", [
  CompletedStageResultSchema,
  CompletedRepeatedStageResultSchema,
  StoppedStageResultSchema,
])

export type StageExecutionResult = z.infer<typeof StageExecutionResultSchema>
export type CompletedStageExecution = Extract<
  StageExecutionResult,
  { readonly kind: "completed" | "completed_repeats" }
>
