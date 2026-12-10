import { z } from "zod"

import { DigestSchema } from "../contracts/common.js"
import { RejectionReasonSchema } from "./draft-rejection.js"

export const ApprovalReceiptSchema = z.discriminatedUnion("decision", [
  z
    .object({
      schema: z.literal("goppi.approval_receipt.v1"),
      draft_digest: DigestSchema,
      decision: z.literal("approved"),
      decided_at: z.string().datetime(),
      approver_id: z.string().min(1).max(128),
    })
    .strict()
    .readonly(),
  z
    .object({
      schema: z.literal("goppi.approval_receipt.v1"),
      draft_digest: DigestSchema,
      decision: z.literal("rejected"),
      decided_at: z.string().datetime(),
      rejection: RejectionReasonSchema,
    })
    .strict()
    .readonly(),
])
export type ApprovalReceipt = z.infer<typeof ApprovalReceiptSchema>
