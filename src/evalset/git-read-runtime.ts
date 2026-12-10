import { realpathSync } from "node:fs"
import { devNull } from "node:os"

import {
  createInventoryGitReadSession as createBudgetedInventoryGitReadSession,
  executeReadOnlyGitProcess,
  GitHistoryImportError,
  GitHistoryImportErrorCode,
  type GitReadContext,
  type InventoryGitReadSession,
  isInventoryGitReadSession,
  type ReadOnlyGitOptions,
} from "./git-read-process.js"

const GIT_COMMIT_ID_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/

export {
  GitHistoryImportError,
  GitHistoryImportErrorCode,
  type GitReadContext,
  type InventoryGitReadSession,
  isInventoryGitReadSession,
  type ReadOnlyGitOptions,
}

export function createInventoryGitReadSession(
  options: ReadOnlyGitOptions = {},
): InventoryGitReadSession {
  return createBudgetedInventoryGitReadSession(options)
}

export function canonicalizeGitRepositoryPath(repositoryPath: string): string {
  try {
    return realpathSync(repositoryPath)
  } catch {
    throwObjectReadFailure(["realpath"])
  }
}

export function readGitTopLevel(repositoryPath: string, context: GitReadContext = {}): string {
  return removeRequiredGitTerminatingLineFeed(
    executeReadOnlyGit(repositoryPath, ["rev-parse", "--show-toplevel"], context),
  )
}

export function listGitCommitIds(
  repositoryPath: string,
  limit: number,
  context: GitReadContext = {},
): readonly string[] {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 40) {
    throwObjectReadFailure(["rev-list-limit"])
  }
  const output = executeReadOnlyGit(
    repositoryPath,
    ["rev-list", `--max-count=${limit}`, "HEAD"],
    context,
  )
  const commitIds =
    output.length === 0 ? [] : removeRequiredGitTerminatingLineFeed(output).split("\n")
  if (
    commitIds.some((commitId) => !GIT_COMMIT_ID_PATTERN.test(commitId)) ||
    new Set(commitIds).size !== commitIds.length
  ) {
    throwObjectReadFailure(["parse-rev-list"])
  }
  return commitIds
}

export function readGitCommitHeader(
  repositoryPath: string,
  commitId: string,
  context: GitReadContext = {},
): string {
  assertGitCommitId(commitId)
  return executeReadOnlyGit(
    repositoryPath,
    // `--no-show-signature` with the env's `log.showSignature=false` keeps a signed commit from
    // verifying through the repository's `gpg.program` while this reads the header.
    [
      "show",
      "-s",
      "--no-show-signature",
      "--no-ext-diff",
      "--no-textconv",
      "--format=%H%x00%P%x00%ct%x00%s",
      commitId,
    ],
    context,
  )
}

export function readGitChangedPaths(
  repositoryPath: string,
  commitId: string,
  context: GitReadContext = {},
): readonly string[] {
  assertGitCommitId(commitId)
  const output = executeReadOnlyGit(
    repositoryPath,
    [
      "diff-tree",
      "--root",
      "--no-commit-id",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "--no-relative",
      "--name-only",
      "-z",
      `-O${devNull}`,
      "-r",
      commitId,
    ],
    context,
  )
  if (output.length === 0) return []
  if (!output.endsWith("\0")) throwObjectReadFailure(["parse-changed-paths"])
  const paths = output.slice(0, -1).split("\0")
  if (paths.some((path) => path.length === 0)) {
    throwObjectReadFailure(["parse-changed-paths"])
  }
  return paths
}

export function readGitRawDiff(
  repositoryPath: string,
  commitId: string,
  context: GitReadContext = {},
): string {
  assertGitCommitId(commitId)
  return executeReadOnlyGit(
    repositoryPath,
    [
      "diff-tree",
      "--root",
      "--no-commit-id",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "--no-relative",
      "--raw",
      "--full-index",
      "--abbrev=64",
      "-z",
      `-O${devNull}`,
      "-r",
      commitId,
    ],
    context,
  )
}

function executeReadOnlyGit(
  repositoryPath: string,
  arguments_: readonly string[],
  context: GitReadContext,
): string {
  return executeReadOnlyGitProcess(
    canonicalizeGitRepositoryPath(repositoryPath),
    arguments_,
    context,
  )
}

function removeRequiredGitTerminatingLineFeed(output: string): string {
  if (!output.endsWith("\n")) throwObjectReadFailure(["parse-line-terminated-output"])
  return output.slice(0, -1)
}

function assertGitCommitId(commitId: string): void {
  if (!GIT_COMMIT_ID_PATTERN.test(commitId)) throwObjectReadFailure(["validate-commit-id"])
}

function throwObjectReadFailure(command: readonly string[]): never {
  throw new GitHistoryImportError(GitHistoryImportErrorCode.object_read_failed, command)
}
