import { createHash } from "node:crypto"
import {
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  opendirSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs"
import { isAbsolute, join, resolve } from "node:path"
import { performance } from "node:perf_hooks"

import { isSupportedTaskWorldPath } from "../contracts/task-world-path.js"

export const TASK_WORLD_MAX_FILES = 5_000
// A supported 512-character file path can contain at most 256 segments.
const MAX_ENTRIES = TASK_WORLD_MAX_FILES * 257
export const TASK_WORLD_MAX_FILE_BYTES = 8 * 1024 * 1024
export const TASK_WORLD_MAX_TOTAL_BYTES = 64 * 1024 * 1024
const MAX_SCAN_MS = 60_000
const MAX_GIT_FILE_BYTES = 1024 * 1024
const MAX_GIT_INDEX_BYTES = 32 * 1024 * 1024
const MAX_GIT_REF_ENTRIES = 4_096

export type TaskWorldObservedFile = Readonly<{
  path: string
  mode: "100644" | "100755"
  sha256: string
  size_bytes: number
}>

export type TaskWorldWorkspaceReadErrorCode =
  | "workspace_invalid"
  | "unsupported_tree_entry"
  | "resource_limit"
  | "workspace_read_failed"

/**
 * What stopped a read, beside its code, for a caller that must tell a changed workspace from a
 * read that may succeed when repeated: `refused` (an entry, a size or a count the reader does not
 * admit), `time_limit` (the scan ran past its time cap), `unstable` (an entry changed between two
 * stats of one read), or `system` (a call failed; `errno` names its system code when it had one).
 */
export type TaskWorldWorkspaceReadFailure = "refused" | "time_limit" | "unstable" | "system"

export class TaskWorldWorkspaceReadError extends Error {
  readonly code: TaskWorldWorkspaceReadErrorCode
  readonly failure: TaskWorldWorkspaceReadFailure
  /** The failed call's system error code, such as `EACCES` or `ENOENT`, or null. */
  readonly errno: string | null

  constructor(
    code: TaskWorldWorkspaceReadErrorCode,
    cause?: unknown,
    failure?: "time_limit" | "unstable",
  ) {
    super(code, cause === undefined ? undefined : { cause })
    this.name = "TaskWorldWorkspaceReadError"
    this.code = code
    this.failure = failure ?? (cause === undefined ? "refused" : "system")
    const errno =
      typeof cause === "object" && cause !== null && typeof Reflect.get(cause, "errno") === "number"
        ? Reflect.get(cause, "code")
        : null
    this.errno = typeof errno === "string" ? errno : null
  }
}

export function canonicalizeTaskWorldWorkspacePath(input: string): string {
  if (!isAbsolute(input) || resolve(input) !== input) {
    throw new TaskWorldWorkspaceReadError("workspace_invalid")
  }
  try {
    const stats = lstatSync(input, { bigint: true })
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
      throw new TaskWorldWorkspaceReadError("workspace_invalid")
    }
    return realpathSync(input)
  } catch (cause) {
    if (cause instanceof TaskWorldWorkspaceReadError) throw cause
    throw new TaskWorldWorkspaceReadError("workspace_invalid", cause)
  }
}

/** True when the directory exists and holds no entry; it never follows a symbolic link. */
export function isEmptyTaskWorldDirectory(path: string): boolean {
  const stats = lstatSync(path, { bigint: true })
  if (!stats.isDirectory() || stats.isSymbolicLink()) return false
  const entries = opendirSync(path, { bufferSize: 1 })
  try {
    return entries.readSync() === null
  } finally {
    entries.closeSync()
  }
}

/** Reads an already stopped candidate workspace without consulting its writable Git metadata. */
export function scanTaskWorldWorkspace(root: string): Readonly<{
  files: readonly TaskWorldObservedFile[]
  byte_count: number
}> {
  return scanTaskWorldTree(root, "placeholder")
}

/**
 * Reads a live attempt's collected workspace, a fresh directory the collection wrote: it has no
 * `.git` placeholder, and any root `.git` entry (which the collection refuses) is invalid.
 */
export function scanTaskWorldCollectedWorkspace(root: string): Readonly<{
  files: readonly TaskWorldObservedFile[]
  byte_count: number
}> {
  return scanTaskWorldTree(root, "absent")
}

/** The one tree scan; `git` is whether the root holds the attempt copy's `.git` placeholder. */
function scanTaskWorldTree(
  root: string,
  git: "placeholder" | "absent",
): Readonly<{
  files: readonly TaskWorldObservedFile[]
  byte_count: number
}> {
  try {
    const workspace = canonicalizeTaskWorldWorkspacePath(root)
    const rootStat = lstatSync(workspace, { bigint: true })
    let gitStat: BigIntStats | null
    try {
      gitStat = lstatSync(join(workspace, ".git"), { bigint: true })
    } catch (cause) {
      if (
        typeof cause === "object" &&
        cause !== null &&
        (Reflect.get(cause, "code") === "ENOENT" || Reflect.get(cause, "code") === "ENOTDIR")
      ) {
        if (git === "placeholder") throw new TaskWorldWorkspaceReadError("workspace_invalid", cause)
        gitStat = null
      } else throw cause
    }
    if (
      !rootStat.isDirectory() ||
      (git === "placeholder"
        ? gitStat === null || !gitStat.isDirectory() || gitStat.isSymbolicLink()
        : gitStat !== null)
    ) {
      throw new TaskWorldWorkspaceReadError("workspace_invalid")
    }
    const deadline = performance.now() + MAX_SCAN_MS
    const files: TaskWorldObservedFile[] = []
    let entryCount = 0
    let byteCount = 0

    const walk = (path: string, prefix: string): void => {
      if (performance.now() > deadline) {
        throw new TaskWorldWorkspaceReadError("resource_limit", undefined, "time_limit")
      }
      const directory = realDirectory(path)
      forEachEntry(directory, (name) => {
        entryCount += 1
        if (entryCount > MAX_ENTRIES) throw new TaskWorldWorkspaceReadError("resource_limit")
        if (performance.now() > deadline) {
          throw new TaskWorldWorkspaceReadError("resource_limit", undefined, "time_limit")
        }
        if (git === "placeholder" && prefix === "" && name === ".git") return
        const relativePath = prefix === "" ? name : `${prefix}/${name}`
        if (!isSupportedTaskWorldPath(relativePath)) {
          throw new TaskWorldWorkspaceReadError("unsupported_tree_entry")
        }
        const child = join(path, name)
        const stats = lstatSync(child, { bigint: true })
        if (stats.isSymbolicLink()) {
          throw new TaskWorldWorkspaceReadError("unsupported_tree_entry")
        }
        if (stats.isDirectory()) {
          walk(child, relativePath)
          return
        }
        if (!stats.isFile()) throw new TaskWorldWorkspaceReadError("unsupported_tree_entry")
        if (
          files.length >= TASK_WORLD_MAX_FILES ||
          stats.size > BigInt(TASK_WORLD_MAX_FILE_BYTES)
        ) {
          throw new TaskWorldWorkspaceReadError("resource_limit")
        }
        const bytes = readStableFile(child, stats)
        byteCount += bytes.byteLength
        if (byteCount > TASK_WORLD_MAX_TOTAL_BYTES)
          throw new TaskWorldWorkspaceReadError("resource_limit")
        files.push({
          path: relativePath,
          mode: (stats.mode & 0o111n) === 0n ? "100644" : "100755",
          sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
          size_bytes: bytes.byteLength,
        })
      })
    }

    walk(workspace, "")
    files.sort((left, right) => compareText(left.path, right.path))
    return { files, byte_count: byteCount }
  } catch (cause) {
    if (cause instanceof TaskWorldWorkspaceReadError) throw cause
    throw new TaskWorldWorkspaceReadError("workspace_read_failed", cause)
  }
}

/**
 * Reads one regular file of an already stopped workspace with the scan's stable descriptor read:
 * each parent is a real directory, the file is neither linked nor hard-linked, and it does not
 * change while it is read. The caller compares the bytes with the digest it expects.
 */
export function readTaskWorldWorkspaceFile(root: string, path: string): Buffer {
  try {
    const workspace = canonicalizeTaskWorldWorkspacePath(root)
    if (!isSupportedTaskWorldPath(path))
      throw new TaskWorldWorkspaceReadError("unsupported_tree_entry")
    let directory = workspace
    for (const segment of path.split("/").slice(0, -1)) {
      directory = join(directory, segment)
      const stats = lstatSync(directory, { bigint: true })
      if (!stats.isDirectory() || stats.isSymbolicLink() || realpathSync(directory) !== directory)
        throw new TaskWorldWorkspaceReadError("unsupported_tree_entry")
    }
    const file = join(workspace, path)
    const stats = lstatSync(file, { bigint: true })
    if (!stats.isFile() || stats.isSymbolicLink())
      throw new TaskWorldWorkspaceReadError("unsupported_tree_entry")
    if (stats.size > BigInt(TASK_WORLD_MAX_FILE_BYTES))
      throw new TaskWorldWorkspaceReadError("resource_limit")
    return readStableFile(file, stats)
  } catch (cause) {
    if (cause instanceof TaskWorldWorkspaceReadError) throw cause
    throw new TaskWorldWorkspaceReadError("workspace_read_failed", cause)
  }
}

/**
 * The Git data an inspection copies from a workspace's `.git`, as the bytes Git wrote; nothing here
 * is parsed. `objects` is the workspace's object store, which an inspection borrows by path.
 */
export type TaskWorldGitMetadata = Readonly<{
  /** The workspace's canonical path; `objects` is its `.git/objects`. */
  workspace: string
  objects: string
  head: Buffer
  packedRefs: Buffer | null
  /** Each loose ref by its path in the Git directory, such as `refs/heads/main`. */
  refs: readonly Readonly<{ path: string; bytes: Buffer }>[]
  index: Buffer | null
  config: Buffer | null
}>

/**
 * Reads a workspace's HEAD, loose and packed refs, index and config as data, each with the scan's
 * stable read (a regular file, neither linked nor hard-linked, unchanged while it is read) within
 * a size limit: 32 MiB for the index, 1 MiB otherwise, and 4,096 entries under `refs`. Nothing else
 * is read, so nothing that names further Git data (`commondir`, `worktrees`, `config.worktree`)
 * reaches an inspection; a missing packed-refs, index or config reads as absent.
 *
 * Node has no `openat`, so every read resolves its path again from the workspace. The `.git`, its
 * `objects` and each directory under `refs` must be real directories named by their own canonical
 * path, checked before and after each listing as the scan checks its directories, and after every
 * file the `.git` and each directory that names it are checked again; a change is `unstable`. A
 * same-user process that swaps one of them for a link and back between two checks can still make a
 * read follow the link: its bytes then reach only the inspection directory, which is owner-only
 * beside the workspace, so a process confined to the workspace cannot read them there.
 */
export function readTaskWorldGitMetadata(root: string): TaskWorldGitMetadata {
  try {
    const workspace = canonicalizeTaskWorldWorkspacePath(root)
    const gitPath = join(workspace, ".git")
    const git = realDirectory(gitPath)
    const objects = realDirectory(join(gitPath, "objects"))
    const refs: { path: string; bytes: Buffer }[] = []
    let entryCount = 0
    /** Reads one file under `directories`, the last its parent, and checks them again after it. */
    const read = (
      path: string,
      stats: BigIntStats,
      limit: number,
      directories: readonly RealDirectory[],
    ): Buffer => {
      const bytes = readGitFile(path, stats, limit)
      for (const directory of directories) assertUnchanged(directory)
      return bytes
    }
    const walk = (relative: string, parents: readonly RealDirectory[]): void => {
      const directory = realDirectory(join(gitPath, relative))
      const directories = [...parents, directory]
      forEachEntry(directory, (name) => {
        entryCount += 1
        if (entryCount > MAX_GIT_REF_ENTRIES)
          throw new TaskWorldWorkspaceReadError("resource_limit")
        const child = `${relative}/${name}`
        const path = join(gitPath, child)
        const stats = lstatSync(path, { bigint: true })
        if (stats.isDirectory()) walk(child, directories)
        else refs.push({ path: child, bytes: read(path, stats, MAX_GIT_FILE_BYTES, directories) })
      })
    }
    walk("refs", [git])
    const optional = (name: string, limit: number): Buffer | null => {
      const path = join(gitPath, name)
      const stats = lstatSync(path, { bigint: true, throwIfNoEntry: false })
      return stats === undefined ? null : read(path, stats, limit, [git])
    }
    const head = join(gitPath, "HEAD")
    const metadata = {
      workspace,
      objects: objects.path,
      head: read(head, lstatSync(head, { bigint: true }), MAX_GIT_FILE_BYTES, [git]),
      packedRefs: optional("packed-refs", MAX_GIT_FILE_BYTES),
      refs,
      index: optional("index", MAX_GIT_INDEX_BYTES),
      config: optional("config", MAX_GIT_FILE_BYTES),
    }
    // An inspection borrows the object store by this path, so it too must still be the one seen.
    assertUnchanged(objects)
    return metadata
  } catch (cause) {
    if (cause instanceof TaskWorldWorkspaceReadError) throw cause
    throw new TaskWorldWorkspaceReadError("workspace_read_failed", cause)
  }
}

/** A directory as first seen: real, not a link, and named by its own canonical path. */
type RealDirectory = Readonly<{ path: string; stats: BigIntStats }>

/** Refuses a path that is not, at this moment, a real directory named by its canonical path. */
function realDirectory(path: string): RealDirectory {
  const stats = lstatSync(path, { bigint: true })
  if (!stats.isDirectory() || stats.isSymbolicLink() || realpathSync(path) !== path)
    throw new TaskWorldWorkspaceReadError("unsupported_tree_entry")
  return { path, stats }
}

/** Refuses, as `unstable`, a directory that is no longer the one first seen or has changed. */
function assertUnchanged(directory: RealDirectory): void {
  const now = lstatSync(directory.path, { bigint: true })
  if (!sameDirectory(directory.stats, now) || realpathSync(directory.path) !== directory.path)
    throw new TaskWorldWorkspaceReadError("workspace_read_failed", undefined, "unstable")
}

/** Calls `visit` with each entry's name, then refuses the directory if it changed meanwhile. */
function forEachEntry(directory: RealDirectory, visit: (name: string) => void): void {
  const entries = opendirSync(directory.path, { bufferSize: 32 })
  try {
    for (let entry = entries.readSync(); entry !== null; entry = entries.readSync())
      visit(entry.name)
  } finally {
    entries.closeSync()
  }
  assertUnchanged(directory)
}

function readGitFile(path: string, stats: BigIntStats, limit: number): Buffer {
  if (!stats.isFile()) throw new TaskWorldWorkspaceReadError("unsupported_tree_entry")
  if (stats.size > BigInt(limit)) throw new TaskWorldWorkspaceReadError("resource_limit")
  return readStableFile(path, stats)
}

function readStableFile(path: string, before: BigIntStats): Buffer {
  const descriptor = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  try {
    const opened = fstatSync(descriptor, { bigint: true })
    // Both keep one code; only the cause tells a file that changed after its stat from a hard link.
    if (!sameFile(before, opened)) {
      throw new TaskWorldWorkspaceReadError("unsupported_tree_entry", undefined, "unstable")
    }
    if (!opened.isFile() || opened.nlink !== 1n) {
      throw new TaskWorldWorkspaceReadError("unsupported_tree_entry")
    }
    const bytes = Buffer.alloc(Number(opened.size) + 1)
    let length = 0
    while (length < bytes.byteLength) {
      const count = readSync(descriptor, bytes, length, bytes.byteLength - length, length)
      if (count === 0) break
      length += count
    }
    const after = fstatSync(descriptor, { bigint: true })
    const pathAfter = lstatSync(path, { bigint: true })
    if (
      length !== Number(opened.size) ||
      !sameFile(opened, after) ||
      !sameFile(opened, pathAfter)
    ) {
      throw new TaskWorldWorkspaceReadError("workspace_read_failed", undefined, "unstable")
    }
    return bytes.subarray(0, length)
  } finally {
    closeSync(descriptor)
  }
}

function sameFile(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.nlink === right.nlink &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  )
}

function sameDirectory(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.mtimeNs === right.mtimeNs
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
