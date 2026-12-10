import { z } from "zod"

import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../contracts/common.js"
import { GitCandidateInventorySchema } from "./draft-inventory.js"
import { LeakageReviewSchema, leakageReviewDigestParts } from "./draft-leakage-review.js"
import { SourceCommitSchema, sourceCommitDigestParts } from "./draft-source-commit.js"

export const TaskDraftSchema = z
  .object({
    schema: z.literal("goppi.task_draft.v1"),
    draft_id: z.string().regex(/^candidate-(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
    source_commit: SourceCommitSchema,
    authoring: z
      .object({
        view: z.literal("metadata_only"),
        candidate_digest: DigestSchema,
      })
      .strict()
      .readonly(),
    leakage_review: LeakageReviewSchema,
    content_digest: DigestSchema,
  })
  .strict()
  .readonly()
  .superRefine((draft, context) => {
    if (draft.content_digest !== calculateTaskDraftDigest(draft)) {
      context.addIssue({ code: "custom", message: "task draft digest does not match" })
    }
  })
export type TaskDraft = z.infer<typeof TaskDraftSchema>

export function calculateTaskDraftDigest(
  draft: Omit<TaskDraft, "content_digest"> | TaskDraft,
): string {
  return calculateLengthPrefixedSha256([
    "goppi:task-draft-digest:v1",
    draft.schema,
    draft.draft_id,
    ...sourceCommitDigestParts(draft.source_commit),
    draft.authoring.view,
    draft.authoring.candidate_digest,
    ...leakageReviewDigestParts(draft.leakage_review),
  ])
}

export function createAuthoringTaskDrafts(inventoryInput: unknown): readonly TaskDraft[] {
  const inventory = GitCandidateInventorySchema.parse(inventoryInput)
  return inventory.candidates.map((sourceCommit) => {
    const withoutDigest = {
      schema: "goppi.task_draft.v1" as const,
      draft_id: `candidate-${sourceCommit.commit_id}`,
      source_commit: sourceCommit,
      authoring: {
        view: "metadata_only" as const,
        candidate_digest: sourceCommit.diff_digest,
      },
      leakage_review: {
        schema: "goppi.leakage_review.v1" as const,
        subject_digest: sourceCommit.diff_digest,
        status: "pending" as const,
        evidence_digest: calculateLengthPrefixedSha256([
          "goppi:leakage-review-pending:v1",
          sourceCommit.diff_digest,
        ]),
      },
    }
    return TaskDraftSchema.parse({
      ...withoutDigest,
      content_digest: calculateTaskDraftDigest(withoutDigest),
    })
  })
}
