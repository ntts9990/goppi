import { z } from "zod"

import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import {
  calculateGitCandidateInventoryDigest,
  type GitCandidateInventory,
  GitCandidateInventorySchema,
  SourceCommitSchema,
} from "./draft-contracts.js"
import {
  canonicalizeGitRepositoryPath,
  createInventoryGitReadSession,
  GitHistoryImportError,
  GitHistoryImportErrorCode,
  type GitReadContext,
  type InventoryGitReadSession,
  isInventoryGitReadSession,
  listGitCommitIds,
  readGitChangedPaths,
  readGitCommitMetadata,
  readGitRawDiff,
  readGitTopLevel,
} from "./git-object-reader.js"

export const GitCandidateInventoryRequestSchema = z
  .object({
    schema: z.literal("goppi.git_candidate_inventory_request.v1"),
    repository_path: z.string().min(1),
    limit: z.number().int().positive().max(40),
  })
  .strict()
  .readonly()
export type GitCandidateInventoryRequest = z.infer<typeof GitCandidateInventoryRequestSchema>

export const GitCandidateInventoryErrorCode = {
  invalid_repository: "invalid_repository",
  git_command_failed: "git_command_failed",
  malformed_git_metadata: "malformed_git_metadata",
  resource_limit: "resource_limit",
} as const
export type GitCandidateInventoryErrorCode =
  (typeof GitCandidateInventoryErrorCode)[keyof typeof GitCandidateInventoryErrorCode]

export class GitCandidateInventoryError extends Error {
  readonly code: GitCandidateInventoryErrorCode
  readonly command: readonly string[]

  constructor(code: GitCandidateInventoryErrorCode, command: readonly string[], cause?: unknown) {
    super(`Git candidate inventory failed: ${code}`, cause === undefined ? undefined : { cause })
    this.name = "GitCandidateInventoryError"
    this.code = code
    this.command = command
  }
}

type CandidateReadContext = Readonly<{
  repositoryPath: string
  repositoryDigest: string
  session: InventoryGitReadSession
}>

export function inventoryGitCandidates(
  input: unknown,
  gitContext: GitReadContext = {},
): GitCandidateInventory {
  const request = GitCandidateInventoryRequestSchema.parse(input)
  const readSession = isInventoryGitReadSession(gitContext)
    ? gitContext
    : createInventoryGitReadSession(gitContext)
  const repositoryPath = resolveRepositoryPath(request.repository_path)
  const topLevel = resolveRepositoryPath(
    withGitError(() => readGitTopLevel(repositoryPath, readSession)),
  )
  const commitIds = withGitError(() => listGitCommitIds(repositoryPath, request.limit, readSession))
  if (commitIds.length === 0) {
    throw new GitCandidateInventoryError(GitCandidateInventoryErrorCode.malformed_git_metadata, [
      "rev-list",
      "HEAD",
    ])
  }
  const repositoryDigest = calculateLengthPrefixedSha256([
    "goppi:git-candidate-repository:v1",
    topLevel,
  ])
  const readContext = { repositoryPath, repositoryDigest, session: readSession }
  const candidates = commitIds.map((commitId) => readCandidate(readContext, commitId))
  const withoutDigest = {
    schema: "goppi.git_candidate_inventory.v1" as const,
    repository_digest: repositoryDigest,
    candidates,
  }
  return GitCandidateInventorySchema.parse({
    ...withoutDigest,
    content_digest: calculateGitCandidateInventoryDigest(withoutDigest),
  })
}

function resolveRepositoryPath(repositoryPath: string): string {
  try {
    return canonicalizeGitRepositoryPath(repositoryPath)
  } catch (cause) {
    throw new GitCandidateInventoryError(
      GitCandidateInventoryErrorCode.invalid_repository,
      ["realpath"],
      cause,
    )
  }
}

function readCandidate(context: CandidateReadContext, commitId: string) {
  const metadata = withGitError(() =>
    readGitCommitMetadata(context.repositoryPath, commitId, context.session),
  )
  const changedPaths = withGitError(() =>
    readGitChangedPaths(context.repositoryPath, metadata.commitId, context.session),
  )
  const diff = withGitError(() =>
    readGitRawDiff(context.repositoryPath, metadata.commitId, context.session),
  )
  const changedPathsText = changedPaths.length === 0 ? "" : `${changedPaths.join("\0")}\0`
  return SourceCommitSchema.parse({
    schema: "goppi.source_commit.v1",
    repository_digest: context.repositoryDigest,
    commit_id: metadata.commitId,
    parent_commit_ids: metadata.parentCommitIds,
    committed_at: metadata.committedAt,
    subject_digest: calculateLengthPrefixedSha256(["goppi:git-subject:v1", metadata.subject]),
    diff_digest: calculateLengthPrefixedSha256(["goppi:git-diff:v1", diff]),
    changed_paths_digest: calculateLengthPrefixedSha256([
      "goppi:git-changed-paths:v1",
      changedPathsText,
    ]),
    changed_path_count: changedPaths.length,
  })
}

function withGitError<T>(operation: () => T): T {
  try {
    return operation()
  } catch (cause) {
    const code =
      cause instanceof GitHistoryImportError &&
      cause.code === GitHistoryImportErrorCode.resource_limit
        ? GitCandidateInventoryErrorCode.resource_limit
        : GitCandidateInventoryErrorCode.git_command_failed
    throw new GitCandidateInventoryError(
      code,
      cause instanceof GitHistoryImportError ? cause.command : [],
    )
  }
}
