import { z } from "zod"
import {
  type OfflineAssessmentCommandOutput,
  OfflineAssessmentCommandOutputSchema,
} from "./command-output.js"
import { OFFLINE_ASSESSMENT_LIMITS } from "./contracts.js"
import {
  type ReviewedOfflineAssessmentPublicView,
  ReviewedOfflineAssessmentPublicViewSchema,
} from "./reviewed-contracts.js"

const ReviewedVerifierProcessStartsSchema = z
  .object({
    observed: z.number().int().nonnegative().max(OFFLINE_ASSESSMENT_LIMITS.maxAttempts),
    observed_not_started: z.number().int().nonnegative().max(OFFLINE_ASSESSMENT_LIMITS.maxAttempts),
    unresolved: z.number().int().nonnegative().max(OFFLINE_ASSESSMENT_LIMITS.maxAttempts),
    completeness: z.enum(["complete", "incomplete"]),
  })
  .strict()
  .readonly()
  .superRefine((starts, context) => {
    if ((starts.unresolved === 0) !== (starts.completeness === "complete"))
      context.addIssue({ code: "custom", message: "start coverage differs" })
    if (starts.observed + starts.observed_not_started + starts.unresolved > 3)
      context.addIssue({ code: "custom", message: "more starts than reviewed assessment slots" })
  })

const ReviewedInvocationSchema = z
  .object({
    mode: z.enum(["new_assessment", "completed_replay", "read_only_inspection"]),
    verifier_process_starts: ReviewedVerifierProcessStartsSchema,
  })
  .strict()
  .readonly()

export const ReviewedOfflineAssessmentCommandOutputSchema = z
  .object({
    schema: z.literal("goppi.reviewed_answer_assessment_command.v1"),
    invocation: ReviewedInvocationSchema,
    assessment: ReviewedOfflineAssessmentPublicViewSchema,
  })
  .strict()
  .readonly()
  .superRefine((output, context) => {
    const { mode, verifier_process_starts: starts } = output.invocation
    const inspection = mode === "read_only_inspection"
    if (
      (inspection && output.assessment.action !== "show") ||
      (!inspection &&
        (output.assessment.action !== "execute" || output.assessment.view_state !== "terminal"))
    )
      context.addIssue({
        code: "custom",
        path: ["invocation", "mode"],
        message: "invocation and assessment disagree",
      })

    const counted = starts.observed + starts.observed_not_started + starts.unresolved
    if (inspection || mode === "completed_replay") {
      if (counted !== 0 || starts.completeness !== "complete")
        context.addIssue({ code: "custom", message: "read-only invocation started verifier work" })
      return
    }
    const controlsDispatched =
      output.assessment.controls.controls_planned - output.assessment.controls.controls_unstarted
    const subjectsDispatched =
      output.assessment.counts.submissions_provided - output.assessment.counts.not_started
    if (counted === 0 || counted !== controlsDispatched + subjectsDispatched)
      context.addIssue({
        code: "custom",
        message: "start account differs from dispatched assessment rows",
      })
  })

export type ReviewedOfflineAssessmentCommandOutput = z.infer<
  typeof ReviewedOfflineAssessmentCommandOutputSchema
>
export type AnyOfflineAssessmentCommandOutput =
  | OfflineAssessmentCommandOutput
  | ReviewedOfflineAssessmentCommandOutput
export type ReviewedOfflineAssessmentInvocation = z.infer<typeof ReviewedInvocationSchema>
export type ReviewedOfflineAssessmentOperationOutcome = Readonly<{
  assessment: ReviewedOfflineAssessmentPublicView
  invocation: ReviewedOfflineAssessmentInvocation
}>

export function createReviewedOfflineAssessmentCommandOutput(
  outcome: ReviewedOfflineAssessmentOperationOutcome,
): ReviewedOfflineAssessmentCommandOutput {
  return ReviewedOfflineAssessmentCommandOutputSchema.parse({
    schema: "goppi.reviewed_answer_assessment_command.v1",
    ...outcome,
  })
}

export function parseOfflineAssessmentCommandOutput(
  input: unknown,
): AnyOfflineAssessmentCommandOutput {
  const schema = readSchema(input)
  switch (schema) {
    case "goppi.offline_answer_assessment_command.v1":
      return OfflineAssessmentCommandOutputSchema.parse(input)
    case "goppi.reviewed_answer_assessment_command.v1":
      return ReviewedOfflineAssessmentCommandOutputSchema.parse(input)
    default:
      throw new z.ZodError([
        {
          code: "custom",
          path: ["schema"],
          message: "unknown offline assessment command schema",
          input,
        },
      ])
  }
}

function readSchema(input: unknown): unknown {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined
  return Reflect.get(input, "schema")
}
