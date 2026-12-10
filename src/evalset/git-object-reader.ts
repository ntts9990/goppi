import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { type SourceCommit, SourceCommitSchema } from "./draft-contracts.js"
import {
  GitHistoryImportError,
  type GitReadContext,
  readGitChangedPaths,
  readGitCommitHeader,
  readGitRawDiff,
} from "./git-read-runtime.js"

export {
  canonicalizeGitRepositoryPath,
  createInventoryGitReadSession,
  GitHistoryImportError,
  GitHistoryImportErrorCode,
  type GitReadContext,
  type InventoryGitReadSession,
  isInventoryGitReadSession,
  listGitCommitIds,
  type ReadOnlyGitOptions,
  readGitChangedPaths,
  readGitRawDiff,
  readGitTopLevel,
} from "./git-read-runtime.js"

export type GitCommitMetadata = Readonly<{
  readonly commitId: string
  readonly parentCommitIds: readonly string[]
  readonly committedAt: string
  readonly subject: string
}>

export function readGitCommitMetadata(
  repositoryPath: string,
  commitId: string,
  context: GitReadContext = {},
): GitCommitMetadata {
  const metadata = readGitCommitHeader(repositoryPath, commitId, context)
  const fields = metadata.split("\0")
  const [resolvedCommitId, parents, timestamp, subject] = fields
  if (
    fields.length !== 4 ||
    resolvedCommitId === undefined ||
    parents === undefined ||
    timestamp === undefined ||
    subject === undefined
  ) {
    throwMalformedMetadata(commitId)
  }
  const parentCommitIds = parents.split(" ").filter((parent) => parent.length > 0)
  const seconds = Number.parseInt(timestamp, 10)
  const committedAt = new Date(seconds * 1_000)
  if (!Number.isSafeInteger(seconds) || Number.isNaN(committedAt.getTime())) {
    throwMalformedMetadata(commitId)
  }
  assertValidTopology(commitId, resolvedCommitId, parentCommitIds)
  return {
    commitId: resolvedCommitId,
    parentCommitIds,
    committedAt: committedAt.toISOString(),
    subject,
  }
}

export function readGitCommit(
  repositoryPath: string,
  repositoryDigest: string,
  commitId: string,
  context: GitReadContext = {},
): Readonly<{
  readonly sourceCommit: SourceCommit
  readonly subject: string
  readonly paths: readonly string[]
}> {
  const metadata = readGitCommitMetadata(repositoryPath, commitId, context)
  const paths = readGitChangedPaths(repositoryPath, commitId, context)
  const objectDiff = readGitRawDiff(repositoryPath, commitId, context)
  const pathsText = paths.length === 0 ? "" : `${paths.join("\0")}\0`
  const sourceCommit = SourceCommitSchema.parse({
    schema: "goppi.source_commit.v1",
    repository_digest: repositoryDigest,
    commit_id: metadata.commitId,
    parent_commit_ids: metadata.parentCommitIds,
    committed_at: metadata.committedAt,
    subject_digest: calculateLengthPrefixedSha256(["goppi:git-subject:v1", metadata.subject]),
    diff_digest: calculateLengthPrefixedSha256(["goppi:git-object-diff:v1", objectDiff]),
    changed_paths_digest: calculateLengthPrefixedSha256(["goppi:git-changed-paths:v1", pathsText]),
    changed_path_count: paths.length,
  })
  return { sourceCommit, subject: metadata.subject, paths }
}

function throwMalformedMetadata(commitId: string): never {
  throw new GitHistoryImportError("GIT_OBJECT_READ_FAILED", ["parse-commit-metadata", commitId])
}

function assertValidTopology(
  requestedCommitId: string,
  resolvedCommitId: string,
  parentCommitIds: readonly string[],
): void {
  if (
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(resolvedCommitId) ||
    parentCommitIds.some(
      (parentCommitId) => !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(parentCommitId),
    ) ||
    resolvedCommitId !== requestedCommitId ||
    parentCommitIds.includes(resolvedCommitId) ||
    new Set(parentCommitIds).size !== parentCommitIds.length
  ) {
    throwMalformedMetadata(requestedCommitId)
  }
}
