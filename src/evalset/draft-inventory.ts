import { z } from "zod"

import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../contracts/common.js"
import { SourceCommitSchema, sourceCommitDigestParts } from "./draft-source-commit.js"

export function calculateGitCandidateInventoryDigest(
  inventory: Omit<GitCandidateInventory, "content_digest"> | GitCandidateInventory,
): string {
  return calculateLengthPrefixedSha256([
    "goppi:git-candidate-inventory-digest:v1",
    inventory.schema,
    inventory.repository_digest,
    ...inventory.candidates.flatMap(sourceCommitDigestParts),
  ])
}

export const GitCandidateInventorySchema = z
  .object({
    schema: z.literal("goppi.git_candidate_inventory.v1"),
    repository_digest: DigestSchema,
    candidates: z.array(SourceCommitSchema).min(1).max(40).readonly(),
    content_digest: DigestSchema,
  })
  .strict()
  .readonly()
  .superRefine((inventory, context) => {
    const commitIds = inventory.candidates.map((candidate) => candidate.commit_id)
    if (new Set(commitIds).size !== commitIds.length) {
      context.addIssue({ code: "custom", message: "candidate commit IDs must be unique" })
    }
    if (inventory.content_digest !== calculateGitCandidateInventoryDigest(inventory)) {
      context.addIssue({ code: "custom", message: "candidate inventory digest does not match" })
    }
  })
export type GitCandidateInventory = z.infer<typeof GitCandidateInventorySchema>
