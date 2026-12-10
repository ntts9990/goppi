import { z } from "zod"

import { DigestSchema } from "../contracts/common.js"

const GitCommitIdSchema = z
  .string()
  .regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
  .readonly()

export const SourceCommitSchema = z
  .object({
    schema: z.literal("goppi.source_commit.v1"),
    repository_digest: DigestSchema,
    commit_id: GitCommitIdSchema,
    parent_commit_ids: z.array(GitCommitIdSchema).readonly(),
    committed_at: z.string().datetime(),
    subject_digest: DigestSchema,
    diff_digest: DigestSchema,
    changed_paths_digest: DigestSchema,
    changed_path_count: z.number().int().nonnegative(),
  })
  .strict()
  .readonly()
  .superRefine((sourceCommit, context) => {
    if (new Set(sourceCommit.parent_commit_ids).size !== sourceCommit.parent_commit_ids.length) {
      context.addIssue({ code: "custom", message: "source commit parents must be unique" })
    }
  })
export type SourceCommit = z.infer<typeof SourceCommitSchema>

export function sourceCommitDigestParts(sourceCommit: SourceCommit): readonly string[] {
  return [
    sourceCommit.schema,
    sourceCommit.repository_digest,
    sourceCommit.commit_id,
    ...sourceCommit.parent_commit_ids,
    sourceCommit.committed_at,
    sourceCommit.subject_digest,
    sourceCommit.diff_digest,
    sourceCommit.changed_paths_digest,
    String(sourceCommit.changed_path_count),
  ]
}
