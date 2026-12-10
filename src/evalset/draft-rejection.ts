import { z } from "zod"

import { DigestSchema } from "../contracts/common.js"

export const RejectionReasonCodeSchema = z.enum([
  "ambiguous_change",
  "leakage_detected",
  "source_unavailable",
  "source_not_read_only",
  "invalid_metadata",
])
export type RejectionReasonCode = z.infer<typeof RejectionReasonCodeSchema>

export const RejectionReasonSchema = z
  .object({
    schema: z.literal("goppi.rejection_reason.v1"),
    code: RejectionReasonCodeSchema,
    evidence_digest: DigestSchema,
  })
  .strict()
  .readonly()
export type RejectionReason = z.infer<typeof RejectionReasonSchema>
