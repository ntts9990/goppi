import { z } from "zod"

/** The conclusion produced by evaluating one body of development evidence. */
export const EvaluationClassificationSchema = z.enum([
  "screened",
  "confirmed",
  "indeterminate",
  "rejected",
])

export type EvaluationClassification = z.infer<typeof EvaluationClassificationSchema>
