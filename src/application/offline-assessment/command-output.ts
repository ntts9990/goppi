import { z } from "zod"

import { OFFLINE_ASSESSMENT_LIMITS, OfflineAssessmentPublicViewSchema } from "./contracts.js"

const VerifierProcessStartsSchema = z
  .object({
    observed: z.number().int().nonnegative().max(OFFLINE_ASSESSMENT_LIMITS.maxAttempts),
    observed_not_started: z.number().int().nonnegative().max(OFFLINE_ASSESSMENT_LIMITS.maxAttempts),
    unresolved: z.number().int().nonnegative().max(OFFLINE_ASSESSMENT_LIMITS.maxAttempts),
    completeness: z.enum(["complete", "incomplete"]),
  })
  .strict()
  .readonly()
  .superRefine((starts, context) => {
    if ((starts.unresolved === 0) !== (starts.completeness === "complete")) {
      context.addIssue({
        code: "custom",
        path: ["completeness"],
        message: "start coverage differs",
      })
    }
    if (
      starts.observed + starts.observed_not_started + starts.unresolved >
      OFFLINE_ASSESSMENT_LIMITS.maxAttempts
    ) {
      context.addIssue({ code: "custom", message: "more starts than assessment slots" })
    }
  })

const InvocationSchema = z
  .object({
    mode: z.enum(["new_assessment", "completed_replay", "read_only_inspection"]),
    verifier_process_starts: VerifierProcessStartsSchema,
  })
  .strict()
  .readonly()

export const OfflineAssessmentCommandOutputSchema = z
  .object({
    schema: z.literal("goppi.offline_answer_assessment_command.v1"),
    invocation: InvocationSchema,
    assessment: OfflineAssessmentPublicViewSchema,
  })
  .strict()
  .readonly()
  .superRefine((output, context) => {
    const { mode, verifier_process_starts: starts } = output.invocation
    const inspection = mode === "read_only_inspection"
    if (
      (inspection && output.assessment.action !== "inspect_assessment") ||
      (!inspection &&
        (output.assessment.action !== "assess_answers" ||
          output.assessment.view_state !== "terminal"))
    ) {
      context.addIssue({
        code: "custom",
        path: ["invocation", "mode"],
        message: "invocation and assessment disagree",
      })
    }
    const counted = starts.observed + starts.observed_not_started + starts.unresolved
    if (inspection || mode === "completed_replay") {
      if (counted !== 0 || starts.completeness !== "complete") {
        context.addIssue({
          code: "custom",
          path: ["invocation", "verifier_process_starts"],
          message: "read-only invocation started verifier work",
        })
      }
    } else {
      const controlsDispatched =
        output.assessment.controls.controls_planned - output.assessment.controls.controls_unstarted
      const subjectsDispatched =
        output.assessment.counts.submissions_provided - output.assessment.counts.not_started
      if (counted === 0 || counted !== controlsDispatched + subjectsDispatched) {
        context.addIssue({
          code: "custom",
          path: ["invocation", "verifier_process_starts"],
          message: "start account differs from dispatched assessment rows",
        })
      }
    }
  })

export type OfflineAssessmentCommandOutput = z.infer<typeof OfflineAssessmentCommandOutputSchema>
export type OfflineAssessmentInvocation = z.infer<typeof InvocationSchema>
export type OfflineAssessmentOperationOutcome = Readonly<
  Pick<OfflineAssessmentCommandOutput, "assessment" | "invocation">
>

export function createOfflineAssessmentCommandOutput(
  outcome: OfflineAssessmentOperationOutcome,
): OfflineAssessmentCommandOutput {
  return OfflineAssessmentCommandOutputSchema.parse({
    schema: "goppi.offline_answer_assessment_command.v1",
    ...outcome,
  })
}
