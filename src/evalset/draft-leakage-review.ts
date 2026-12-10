import { z } from "zod"

import { DigestSchema } from "../contracts/common.js"
import { RejectionReasonSchema } from "./draft-rejection.js"

export const LeakageReviewSchema = z.discriminatedUnion("status", [
  z
    .object({
      schema: z.literal("goppi.leakage_review.v1"),
      subject_digest: DigestSchema,
      status: z.literal("pending"),
      evidence_digest: DigestSchema,
    })
    .strict()
    .readonly(),
  z
    .object({
      schema: z.literal("goppi.leakage_review.v1"),
      subject_digest: DigestSchema,
      status: z.literal("clear"),
      evidence_digest: DigestSchema,
    })
    .strict()
    .readonly(),
  z
    .object({
      schema: z.literal("goppi.leakage_review.v1"),
      subject_digest: DigestSchema,
      status: z.literal("rejected"),
      evidence_digest: DigestSchema,
      rejection: RejectionReasonSchema,
    })
    .strict()
    .readonly(),
])
export type LeakageReview = z.infer<typeof LeakageReviewSchema>

export function leakageReviewDigestParts(review: LeakageReview): readonly string[] {
  switch (review.status) {
    case "pending":
    case "clear":
      return [review.schema, review.subject_digest, review.status, review.evidence_digest]
    case "rejected":
      return [
        review.schema,
        review.subject_digest,
        review.status,
        review.evidence_digest,
        review.rejection.schema,
        review.rejection.code,
        review.rejection.evidence_digest,
      ]
  }
}
