import { describe, expect, it } from "vitest"

import {
  calculateGitCandidateInventoryDigest,
  createAuthoringTaskDrafts,
  createReplayReceipts,
  TaskDraftSchema,
} from "../../src/evalset/draft-contracts.js"
import { inventoryGitCandidates } from "../../src/evalset/git-candidate-inventory.js"
import { partitionEvalset } from "../../src/evalset/split.js"
import {
  createSyntheticPrivateConfirmArtifact,
  PRIVATE_CONFIRM_MARKER,
} from "./pilot/private-confirm.js"
import { createSyntheticPilotEvalset } from "./pilot/synthetic-evalset.js"

describe("synthetic Phase-0 replay corpus", () => {
  it("produces a deterministic paired replay with two receipts per case", () => {
    // Given
    const evalset = createSyntheticPilotEvalset()

    // When
    const firstPartition = partitionEvalset(evalset)
    const secondPartition = partitionEvalset(evalset)
    const firstReceipts = createReplayReceipts(evalset, 2)
    const secondReceipts = createReplayReceipts(evalset, 2)

    // Then
    expect(firstPartition.receipt).toEqual(secondPartition.receipt)
    expect(firstPartition.explore).not.toHaveLength(0)
    expect(firstPartition.confirm).not.toHaveLength(0)
    expect(
      firstPartition.receipt.explore_case_ids.filter((caseId) =>
        firstPartition.receipt.confirm_case_ids.includes(caseId),
      ),
    ).toEqual([])
    expect(firstReceipts).toEqual(secondReceipts)
    expect(firstReceipts).toHaveLength(evalset.cases.length * 2)
    for (const evalCase of evalset.cases) {
      expect(
        firstReceipts
          .filter((receipt) => receipt.case_id === evalCase.case_id)
          .map((receipt) => receipt.repeat_index),
      ).toEqual([0, 1])
    }
    expect(evalset.reporting.benchmark_claims).toBe("prohibited")
  })

  it("keeps confirm instructions and verifier bodies outside authoring contracts", () => {
    // Given
    const privateConfirm = createSyntheticPrivateConfirmArtifact()
    const inventoryWithoutDigest = {
      schema: "goppi.git_candidate_inventory.v1" as const,
      repository_digest: `sha256:${"a".repeat(64)}`,
      candidates: [
        {
          schema: "goppi.source_commit.v1" as const,
          repository_digest: `sha256:${"a".repeat(64)}`,
          commit_id: "b".repeat(40),
          parent_commit_ids: [],
          committed_at: "2026-08-27T00:00:00.000Z",
          subject_digest: `sha256:${"c".repeat(64)}`,
          diff_digest: `sha256:${"d".repeat(64)}`,
          changed_paths_digest: `sha256:${"e".repeat(64)}`,
          changed_path_count: 1,
        },
      ],
    }
    const authoringDrafts = createAuthoringTaskDrafts({
      ...inventoryWithoutDigest,
      content_digest: calculateGitCandidateInventoryDigest(inventoryWithoutDigest),
    })

    // When
    const privateParse = TaskDraftSchema.safeParse(privateConfirm)
    const authoringParse = () => createAuthoringTaskDrafts(privateConfirm)

    // Then
    expect(privateParse.success).toBe(false)
    expect(authoringParse).toThrow()
    expect(JSON.stringify(privateConfirm)).toContain(PRIVATE_CONFIRM_MARKER)
    expect(JSON.stringify(authoringDrafts)).not.toContain(PRIVATE_CONFIRM_MARKER)
  })

  it("requires an inventory before a metadata-only authoring draft can be created", () => {
    // Given
    const privateConfirm = createSyntheticPrivateConfirmArtifact()

    // When
    const invoke = () => inventoryGitCandidates(privateConfirm)

    // Then
    expect(invoke).toThrow()
  })
})
