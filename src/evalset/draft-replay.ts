import { z } from "zod"

import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../contracts/common.js"
import { partitionEvalset } from "./split.js"
import { EvalsetSchema } from "./types.js"

const ReplayCountSchema = z.number().int().min(2).max(100)

export const ReplayReceiptSchema = z
  .object({
    schema: z.literal("goppi.evalset_replay_receipt.v1"),
    evalset_digest: DigestSchema,
    assignment_digest: DigestSchema,
    case_id: z.string().min(1),
    repeat_index: z.number().int().nonnegative(),
    content_digest: DigestSchema,
  })
  .strict()
  .readonly()
  .superRefine((receipt, context) => {
    if (receipt.content_digest !== calculateReplayReceiptDigest(receipt)) {
      context.addIssue({ code: "custom", message: "replay receipt digest does not match" })
    }
  })
export type ReplayReceipt = z.infer<typeof ReplayReceiptSchema>

export function calculateReplayReceiptDigest(
  receipt: Omit<ReplayReceipt, "content_digest"> | ReplayReceipt,
): string {
  return calculateLengthPrefixedSha256([
    "goppi:evalset-replay-receipt-digest:v1",
    receipt.schema,
    receipt.evalset_digest,
    receipt.assignment_digest,
    receipt.case_id,
    String(receipt.repeat_index),
  ])
}

export function createReplayReceipts(
  evalsetInput: unknown,
  repeatCountInput: unknown,
): readonly ReplayReceipt[] {
  const evalset = EvalsetSchema.parse(evalsetInput)
  const repeatCount = ReplayCountSchema.parse(repeatCountInput)
  const partition = partitionEvalset(evalset)

  return evalset.cases.flatMap((evalCase) =>
    Array.from({ length: repeatCount }, (_, repeatIndex) => {
      const withoutDigest = {
        schema: "goppi.evalset_replay_receipt.v1" as const,
        evalset_digest: evalset.content_digest,
        assignment_digest: partition.receipt.assignment_digest,
        case_id: evalCase.case_id,
        repeat_index: repeatIndex,
      }
      return ReplayReceiptSchema.parse({
        ...withoutDigest,
        content_digest: calculateReplayReceiptDigest(withoutDigest),
      })
    }),
  )
}
