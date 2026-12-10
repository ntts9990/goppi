import { describe, expect, it } from "vitest"

import {
  ApprovalReceiptSchema,
  calculateTaskDraftDigest,
  createReplayReceipts,
  LeakageReviewSchema,
  RejectionReasonSchema,
  TaskDraftSchema,
} from "../../src/evalset/draft-contracts.js"
import { createSyntheticPilotEvalset } from "../fixtures/pilot/synthetic-evalset.js"

const DIGEST = `sha256:${"a".repeat(64)}`

describe("draft contracts", () => {
  it("rejects an automatic approval embedded in a task draft", () => {
    // Given
    const draftWithoutDigest = {
      schema: "goppi.task_draft.v1" as const,
      draft_id: `candidate-${"1".repeat(40)}`,
      source_commit: {
        schema: "goppi.source_commit.v1" as const,
        repository_digest: DIGEST,
        commit_id: "a".repeat(40),
        parent_commit_ids: [],
        committed_at: "2026-08-27T00:00:00.000Z",
        subject_digest: DIGEST,
        diff_digest: DIGEST,
        changed_paths_digest: DIGEST,
        changed_path_count: 1,
      },
      authoring: { view: "metadata_only" as const, candidate_digest: DIGEST },
      leakage_review: {
        schema: "goppi.leakage_review.v1" as const,
        subject_digest: DIGEST,
        status: "pending" as const,
        evidence_digest: DIGEST,
      },
    }
    const draft = {
      ...draftWithoutDigest,
      content_digest: calculateTaskDraftDigest(draftWithoutDigest),
      approval: { decision: "approved" },
    }

    // When
    const result = TaskDraftSchema.safeParse(draft)

    // Then
    expect(result.success).toBe(false)
  })

  it("accepts typed approval and rejection receipt boundaries", () => {
    // Given
    const rejection = {
      schema: "goppi.rejection_reason.v1",
      code: "leakage_detected",
      evidence_digest: DIGEST,
    }
    const review = {
      schema: "goppi.leakage_review.v1",
      subject_digest: DIGEST,
      status: "rejected",
      evidence_digest: DIGEST,
      rejection,
    }
    const receipt = {
      schema: "goppi.approval_receipt.v1",
      draft_digest: DIGEST,
      decision: "rejected",
      decided_at: "2026-08-27T00:00:00.000Z",
      rejection,
    }

    // When
    const parsedRejection = RejectionReasonSchema.safeParse(rejection)
    const parsedReview = LeakageReviewSchema.safeParse(review)
    const parsedReceipt = ApprovalReceiptSchema.safeParse(receipt)

    // Then
    expect(parsedRejection.success).toBe(true)
    expect(parsedReview.success).toBe(true)
    expect(parsedReceipt.success).toBe(true)
  })

  it("rejects fewer than two deterministic replay receipts per case", () => {
    // Given
    const evalset = createSyntheticPilotEvalset()

    // When
    const invoke = () => createReplayReceipts(evalset, 1)

    // Then
    expect(invoke).toThrow()
  })
})
