import { createHash } from "node:crypto"

import { isSupportedTaskWorldPath } from "../contracts/task-world-path.js"
import {
  executeReadOnlyGitProcess,
  GitHistoryImportError,
  GitHistoryImportErrorCode,
  type InventoryGitReadSession,
  type ResourceLimitExceeded,
  readGitBlobBatch,
} from "./git-read-process.js"

// The one owner of which entries of a commit's tree Goppi turns into files, and of the read that
// returns their bytes: regular files only, at supported task-world paths, within fixed counts, and
// each blob only after its size and recomputed object ID match the tree entry that named it. A
// task world reads its own source repository through it, and a `repo_head` submission is read
// through it from a Git directory Goppi wrote, so both admit the same tree. Nothing is checked
// out: Git lists the tree and prints blobs, and no hook, filter or attribute applies.

const MAX_FILE_COUNT = 5_000
const MAX_BLOB_BYTES = 8 * 1024 * 1024
const MAX_TREE_BYTES = 64 * 1024 * 1024

export type GitTreeEntry = Readonly<{
  mode: string
  type: "blob" | "commit"
  oid: string
  size: number
  path: string
}>

export type GitRegularTreeFile = Readonly<{
  mode: "100644" | "100755"
  oid: string
  size: number
  path: string
}>

/**
 * `malformed_tree_entry`: Git printed a line that is no `ls-tree --long` entry.
 * `unsupported_tree_entry`: a symbolic link, a submodule, an unsupported path or a repeated path.
 * `resource_limit`: more files or bytes than a tree may hold; `limit` names which.
 * `blob_read_failed`: a blob is absent, or its bytes do not match its tree entry.
 */
export type GitRegularTreeErrorCode =
  | "malformed_tree_entry"
  | "unsupported_tree_entry"
  | "resource_limit"
  | "blob_read_failed"

export class GitRegularTreeError extends Error {
  readonly code: GitRegularTreeErrorCode
  readonly limit: ResourceLimitExceeded | undefined

  constructor(code: GitRegularTreeErrorCode, cause?: unknown, limit?: ResourceLimitExceeded) {
    super(code, cause === undefined ? undefined : { cause })
    this.name = "GitRegularTreeError"
    this.code = code
    this.limit = limit
  }
}

/** One NUL-terminated entry of `git ls-tree -r -z --long`, or null when it is not one. */
export function parseGitTreeEntry(entry: string): GitTreeEntry | null {
  const match = /^(\d{6}) (blob|commit) ([a-f0-9]{40}|[a-f0-9]{64}) +(-|[0-9]+)\t(.+)$/su.exec(
    entry,
  )
  if (match === null) return null
  const [, mode, type, oid, rawSize, rawPath] = match
  const size = rawSize === "-" ? 0 : Number(rawSize)
  if (
    mode === undefined ||
    (type !== "blob" && type !== "commit") ||
    oid === undefined ||
    !Number.isSafeInteger(size) ||
    (type === "blob" && rawSize === "-") ||
    rawPath === undefined ||
    rawPath.length === 0
  )
    return null
  return { mode, type, oid, size, path: rawPath }
}

/** Lists a commit's whole tree and admits it only as regular files within the limits. */
export function readGitRegularTree(
  repository: string,
  commit: string,
  session: InventoryGitReadSession,
): Readonly<{ files: readonly GitRegularTreeFile[]; byteCount: number }> {
  return parseGitRegularTree(
    executeReadOnlyGitProcess(
      repository,
      ["ls-tree", "-r", "-z", "--full-tree", "--long", commit],
      session,
    ),
  )
}

function parseGitRegularTree(
  output: string,
): Readonly<{ files: readonly GitRegularTreeFile[]; byteCount: number }> {
  const entries = output.split("\0").filter((entry) => entry.length > 0)
  const admission = createAdmission(entries.length)
  const files = entries.map((entry): GitRegularTreeFile => {
    const parsed = parseGitTreeEntry(entry)
    if (parsed === null) throw new GitRegularTreeError("malformed_tree_entry")
    if (parsed.type !== "blob") throw new GitRegularTreeError("unsupported_tree_entry")
    const mode = admission.admit(parsed)
    return { mode, oid: parsed.oid, size: parsed.size, path: parsed.path }
  })
  return { files, byteCount: admission.byteCount() }
}

/**
 * Applies the tree rule to files that did not come from `git ls-tree`, such as the files of a
 * sealed control: the same modes, paths, repeats and limits, with the same errors.
 */
export function admitGitRegularFiles(
  files: readonly Readonly<{ mode: string; path: string; size: number }>[],
): void {
  const admission = createAdmission(files.length)
  for (const file of files) admission.admit(file)
}

/** The rule for each file of one tree, in tree order: the count first, then each entry. */
function createAdmission(count: number) {
  if (count > MAX_FILE_COUNT) throwTreeLimit("task_world_file_count", count, MAX_FILE_COUNT)
  let byteCount = 0
  const seen = new Set<string>()
  return {
    admit(file: Readonly<{ mode: string; path: string; size: number }>): "100644" | "100755" {
      if (
        (file.mode !== "100644" && file.mode !== "100755") ||
        !isSupportedTaskWorldPath(file.path) ||
        seen.has(file.path)
      )
        throw new GitRegularTreeError("unsupported_tree_entry")
      seen.add(file.path)
      if (file.size > MAX_BLOB_BYTES)
        throwTreeLimit("task_world_blob_bytes", file.size, MAX_BLOB_BYTES)
      byteCount += file.size
      if (!Number.isSafeInteger(byteCount) || byteCount > MAX_TREE_BYTES)
        throwTreeLimit("task_world_tree_bytes", byteCount, MAX_TREE_BYTES)
      return file.mode
    },
    byteCount: () => byteCount,
  }
}

function throwTreeLimit(name: string, value: number, limit: number): never {
  throw new GitRegularTreeError("resource_limit", undefined, { name, value, limit })
}

/**
 * Reads blobs through one Git process, in the order given, and returns each only after its byte
 * count and recomputed Git object ID match the tree entry that named it. A read that stops at the
 * session's own limit keeps that error.
 */
export function readVerifiedGitBlobs<File extends Readonly<{ oid: string; size: number }>>(
  repository: string,
  files: readonly File[],
  session: InventoryGitReadSession,
): { file: File; bytes: Buffer }[] {
  let blobs: Buffer[]
  try {
    blobs = readGitBlobBatch(
      repository,
      files.map((file) => file.oid),
      session,
    )
  } catch (cause) {
    if (
      cause instanceof GitHistoryImportError &&
      cause.code === GitHistoryImportErrorCode.resource_limit
    )
      throw cause
    throw new GitRegularTreeError("blob_read_failed", cause)
  }
  if (blobs.length !== files.length) throw new GitRegularTreeError("blob_read_failed")
  return files.map((file, index) => {
    const bytes = blobs[index]
    if (
      bytes === undefined ||
      bytes.byteLength !== file.size ||
      gitBlobOid(bytes, file.oid.length) !== file.oid
    )
      throw new GitRegularTreeError("blob_read_failed")
    return { file, bytes }
  })
}

function gitBlobOid(bytes: Buffer, length: number): string {
  const algorithm = length === 64 ? "sha256" : "sha1"
  return createHash(algorithm)
    .update(`blob ${bytes.byteLength}\0`, "utf8")
    .update(bytes)
    .digest("hex")
}
