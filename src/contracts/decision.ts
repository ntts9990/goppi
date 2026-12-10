import { z } from "zod"

import { DigestSchema, HardFailureSchema, MeasurementReadSchema } from "./common.js"
import { canTransition, PatchStateSchema } from "./lifecycle.js"
import { TraceReportStageSchema } from "./stage.js"

export const DecisionSchema = z
  .object({
    schema: z.literal("goppi.decision.v1"),
    decision_id: z.string().min(1),
    created_at: z.string().datetime(),
    patch_id: z.string().min(1),
    from_state: PatchStateSchema,
    state: PatchStateSchema,
    stage: TraceReportStageSchema,
    evidence: z
      .object({
        digests: z.array(DigestSchema).min(1).readonly(),
        measurement_read: MeasurementReadSchema,
        hard_failures: z.array(HardFailureSchema).readonly(),
      })
      .strict()
      .readonly(),
    reasons: z.array(z.string().min(1)).min(1).readonly(),
    human_review: z.literal("required"),
    merge_authorized: z.literal(false),
    content_digest: DigestSchema,
  })
  .strict()
  .readonly()
  .superRefine((decision, context) => {
    const hasHardFailure = decision.evidence.hard_failures.length > 0
    if (!canTransition(decision.from_state, decision.state)) {
      context.addIssue({ code: "custom", message: "invalid patch lifecycle transition" })
    }
    if (hasHardFailure && decision.state !== "rejected") {
      context.addIssue({ code: "custom", message: "hard failures require rejection" })
    }
    if (decision.state === "confirmed") {
      validateConfirmedDecision(decision, context)
    }
    if (
      !hasHardFailure &&
      decision.evidence.measurement_read === "not_measured" &&
      decision.state !== "indeterminate"
    ) {
      context.addIssue({ code: "custom", message: "not_measured decisions must be indeterminate" })
    }
  })

export type Decision = z.infer<typeof DecisionSchema>

type DecisionCandidate = z.infer<typeof DecisionSchema>

function validateConfirmedDecision(decision: DecisionCandidate, context: z.RefinementCtx): void {
  if (decision.stage !== "held_out") {
    context.addIssue({ code: "custom", message: "confirmed decisions require held_out evidence" })
  }
  if (decision.evidence.measurement_read !== "pass") {
    context.addIssue({ code: "custom", message: "confirmed decisions require passing measurement" })
  }
  if (decision.evidence.hard_failures.length > 0) {
    context.addIssue({
      code: "custom",
      message: "confirmed decisions cannot include hard failures",
    })
  }
}
