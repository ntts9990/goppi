import { createHash, randomUUID } from "node:crypto"
import {
  chmodSync,
  chownSync,
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path"

import {
  TASK_WORLD_ATTEMPT_ACCEPTANCE_ID_PATTERN,
  TASK_WORLD_CALIBRATION_ATTEMPT_ID_PATTERN,
  TASK_WORLD_PI_ATTEMPT_ID_PATTERN,
} from "../contracts/task-world-id.js"
import { isSupportedTaskWorldPath } from "../contracts/task-world-path.js"
import type { TaskWorldGitMetadata } from "./task-world-workspace-reader.js"

/** Creates a task-world directory with private owner access. */
export function createTaskWorldDirectory(output: string): void {
  mkdirSync(output, { mode: 0o700 })
}

/** Grants the model-free Docker user access to the materialized workspace root. */
export function setTaskWorldWorkspaceOwner(workspace: string, uid: number, gid: number): void {
  chownSync(workspace, uid, gid)
}

// A directory Goppi writes beside a workspace is named `.<16 hex>.<pid>.<uuid>.<kind>.tmp`, the
// hex starting the SHA-256 of the workspace's name: beside it, so a rename into the workspace never
// crosses a file system (POSIX `rename` EXDEV), named by no public path, unlike the workspace, and
// within NAME_MAX (255 bytes) whatever the workspace is called.
const BESIDE_WORKSPACE_NAME =
  /^\.([0-9a-f]{16})\.[1-9][0-9]*\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.([a-z-]+)\.tmp$/u

function workspaceNameDigest(workspace: string): string {
  return createHash("sha256").update(basename(workspace)).digest("hex").slice(0, 16)
}

/** Creates an owner-only directory of this kind beside the workspace and returns its path. */
function createBesideWorkspace(workspace: string, kind: string): string {
  const path = join(
    dirname(workspace),
    `.${workspaceNameDigest(workspace)}.${process.pid}.${randomUUID()}.${kind}.tmp`,
  )
  mkdirSync(path, { mode: 0o700 })
  chmodSync(path, 0o700)
  return path
}

/** Whether a path names a directory of this kind that Goppi created beside the workspace. */
function isBesideWorkspace(workspace: string, path: string, kind: string): boolean {
  const match = BESIDE_WORKSPACE_NAME.exec(basename(path))
  return (
    dirname(path) === dirname(workspace) &&
    match?.[1] === workspaceNameDigest(workspace) &&
    match[2] === kind
  )
}

/**
 * Renames `source` to `target` unless `target` names an entry of any kind, which is then left as it
 * is, and answers whether it renamed. Node has no no-replace rename (Linux `renameat2`
 * RENAME_NOREPLACE, macOS `renamex_np` RENAME_EXCL), so the absence is checked first. POSIX
 * `rename(2)` refuses a non-empty directory (EEXIST, ENOTEMPTY) or a non-directory (ENOTDIR) at the
 * target without changing either path, but replaces an empty directory: between the check and the
 * rename only a same-user writer could place one.
 */
function renameUnlessPresent(source: string, target: string): Readonly<{ published: boolean }> {
  if (lstatSync(target, { throwIfNoEntry: false }) !== undefined) return { published: false }
  try {
    renameSync(source, target)
  } catch (cause) {
    const code = typeof cause === "object" && cause !== null ? Reflect.get(cause, "code") : null
    if (code === "EEXIST" || code === "ENOTEMPTY" || code === "ENOTDIR") return { published: false }
    throw cause
  }
  return { published: true }
}

/**
 * Creates the owner-only staging directory beside a workspace in which Goppi builds the
 * workspace's Git directory as `.git` before one rename publishes it.
 */
export function createTaskWorldGitStaging(workspace: string): string {
  return createBesideWorkspace(workspace, "git")
}

/**
 * Renames a staging `.git` into the workspace, or answers `published: false` when the workspace
 * already holds a `.git` entry of any kind, which is then left as it is.
 */
export function publishTaskWorldGitStaging(
  workspace: string,
  staging: string,
): Readonly<{ published: boolean }> {
  if (!isBesideWorkspace(workspace, staging, "git"))
    throw new TypeError("TASK_WORLD_GIT_STAGING_PATH_INVALID")
  return renameUnlessPresent(join(staging, ".git"), join(workspace, ".git"))
}

/** Removes a staging directory created beside this workspace, with whatever it still holds. */
export function discardTaskWorldGitStaging(workspace: string, staging: string): void {
  if (!isBesideWorkspace(workspace, staging, "git"))
    throw new TypeError("TASK_WORLD_GIT_STAGING_PATH_INVALID")
  rmSync(staging, { recursive: true, force: true })
}

// The whole config of an inspection directory, per object format: a bare repository of that format.
const INSPECTION_CONFIG = {
  sha1: "[core]\n\trepositoryformatversion = 0\n\tbare = true\n",
  sha256:
    "[core]\n\trepositoryformatversion = 1\n\tbare = true\n[extensions]\n\tobjectformat = sha256\n",
} as const

/**
 * Writes the bare Git directory one inspection reads, owner-only beside the workspace like the
 * staging directory, so a process confined to the workspace cannot read what is copied into it:
 * Goppi's own config for the recorded object format, the workspace's HEAD, refs and index copied
 * as bytes, its config copied as `workspace-config` (a name Git never reads), and
 * `objects/info/alternates` naming the workspace's object store as one C-quoted line, the form Git
 * reads for any path (`odb.c` `parse_alternates`). It holds no hooks, info, worktrees, commondir or
 * config.worktree, so Git finds no command, attribute or further config the workspace wrote.
 */
export function createTaskWorldInspectionGitDirectory(
  metadata: TaskWorldGitMetadata,
  objectFormat: keyof typeof INSPECTION_CONFIG,
): Readonly<{ gitDirectory: string; workspaceConfig: string }> {
  const gitDirectory = createBesideWorkspace(metadata.workspace, "git-inspect")
  const write = (path: string, bytes: string | Uint8Array) =>
    writeFileSync(join(gitDirectory, path), bytes, { flag: "wx", mode: 0o600 })
  try {
    write("config", INSPECTION_CONFIG[objectFormat])
    mkdirSync(join(gitDirectory, "objects/info"), { recursive: true, mode: 0o700 })
    write("objects/info/alternates", `${quoteGitPath(metadata.objects)}\n`)
    write("HEAD", metadata.head)
    if (metadata.packedRefs !== null) write("packed-refs", metadata.packedRefs)
    mkdirSync(join(gitDirectory, "refs"), { mode: 0o700 })
    for (const ref of metadata.refs) {
      const segments = ref.path.split("/")
      if (
        segments.length < 2 ||
        segments[0] !== "refs" ||
        segments.some((part) => ["", ".", ".."].includes(part))
      )
        throw new TypeError("TASK_WORLD_GIT_REF_PATH_INVALID")
      mkdirSync(join(gitDirectory, dirname(ref.path)), { recursive: true, mode: 0o700 })
      write(ref.path, ref.bytes)
    }
    if (metadata.index !== null) write("index", metadata.index)
    write("workspace-config", metadata.config ?? "")
    return { gitDirectory, workspaceConfig: join(gitDirectory, "workspace-config") }
  } catch (cause) {
    removeTaskWorldInspectionGitDirectory(metadata.workspace, gitDirectory)
    throw cause
  }
}

/** Removes an inspection Git directory created beside this workspace once its inspection ends. */
export function removeTaskWorldInspectionGitDirectory(
  workspace: string,
  gitDirectory: string,
): void {
  if (!isBesideWorkspace(workspace, gitDirectory, "git-inspect"))
    throw new TypeError("TASK_WORLD_GIT_INSPECTION_PATH_INVALID")
  rmSync(gitDirectory, { recursive: true, force: true })
}

/** A path in Git's C-style quotes (`quote.c`): quote and backslash escaped, controls in octal. */
function quoteGitPath(path: string): string {
  const quoted = [...path]
    .map((character) =>
      character === '"' || character === "\\"
        ? `\\${character}`
        : character < " " || character === "\x7f"
          ? `\\${character.charCodeAt(0).toString(8).padStart(3, "0")}`
          : character,
    )
    .join("")
  return `"${quoted}"`
}

/** Writes one validated base blob with the same mode and exclusive flag as the original path. */
export function writeTaskWorldBaseFile(
  output: string,
  path: string,
  bytes: Buffer,
  mode: "100644" | "100755",
): void {
  if (!isSupportedTaskWorldPath(path)) throw new Error("Unsupported task-world file path")
  const target = join(output, path)
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  const permissions = mode === "100755" ? 0o755 : 0o644
  writeFileSync(target, bytes, { flag: "wx", mode: permissions })
  chmodSync(target, permissions)
}

/**
 * `test` holds the evaluator-only test script beside a calibration control (`cal-`) or a sealed
 * attempt patch (`acc-`); `controls` holds the Pi control files.
 */
export type TaskWorldAttemptSidecar = "test" | "controls"

// A sidecar admits an attempt ID that one of its owners' patterns matches.
const ATTEMPT_ID_PATTERNS: Readonly<Record<TaskWorldAttemptSidecar, readonly RegExp[]>> = {
  test: [TASK_WORLD_CALIBRATION_ATTEMPT_ID_PATTERN, TASK_WORLD_ATTEMPT_ACCEPTANCE_ID_PATTERN],
  controls: [TASK_WORLD_PI_ATTEMPT_ID_PATTERN],
}

/** Stages a private attempt: a readable source tree beside one sidecar directory. */
export function createTaskWorldAttemptDirectories(
  root: string,
  attemptId: string,
  sidecar: TaskWorldAttemptSidecar,
): Readonly<{
  workspace: string
  sidecar: string
  stagingParent: string
}> {
  if (!ATTEMPT_ID_PATTERNS[sidecar].some((pattern) => pattern.test(attemptId)))
    throw new TypeError("TASK_WORLD_ATTEMPT_ID_INVALID")
  const parent = join(root, `.${attemptId}.${randomUUID()}.tmp`)
  const workspace = join(parent, "workspace")
  const sidecarDirectory = join(parent, sidecar)
  // The evaluator test stays owner-only; the candidate reads its controls through a read-only bind.
  const sidecarMode = sidecar === "test" ? 0o700 : 0o755
  mkdirSync(parent, { mode: 0o700 })
  chmodSync(parent, 0o700)
  mkdirSync(workspace, { mode: 0o755 })
  chmodSync(workspace, 0o755)
  mkdirSync(join(workspace, ".git"), { mode: 0o700 })
  mkdirSync(sidecarDirectory, { mode: sidecarMode })
  chmodSync(sidecarDirectory, sidecarMode)
  return { workspace, sidecar: sidecarDirectory, stagingParent: parent }
}

/**
 * Makes a complete attempt copy visible at its immutable attempt path, or answers
 * `published: false` when the path is already taken, as by another publisher's copy; the staging
 * copy then stays with the caller.
 */
export function publishTaskWorldAttemptDirectories(
  root: string,
  attemptId: string,
  stagingParent: string,
): Readonly<{ published: boolean }> {
  if (
    !Object.values(ATTEMPT_ID_PATTERNS)
      .flat()
      .some((pattern) => pattern.test(attemptId))
  )
    throw new TypeError("TASK_WORLD_ATTEMPT_ID_INVALID")
  if (
    !stagingParent.startsWith(`${join(root, `.${attemptId}.`)}`) ||
    !stagingParent.endsWith(".tmp")
  )
    throw new TypeError("TASK_WORLD_ATTEMPT_STAGING_PATH_INVALID")
  return renameUnlessPresent(stagingParent, join(root, attemptId))
}

/** Removes only a staging directory created by this process that was not published. */
export function discardTaskWorldAttemptDirectories(stagingParent: string): void {
  rmSync(stagingParent, { recursive: true, force: true })
}

/** Writes one selected Git blob into an attempt copy, preserving its executable bit. */
export function writeTaskWorldAttemptFile(
  workspace: string,
  path: string,
  bytes: Buffer,
  mode: "100644" | "100755",
): void {
  if (!isSupportedTaskWorldPath(path)) throw new TypeError("TASK_WORLD_ATTEMPT_PATH_INVALID")
  const target = join(workspace, path)
  const relativeParent = dirname(path)
  if (relativeParent !== ".") {
    let current = workspace
    for (const part of relativeParent.split(sep)) {
      current = join(current, part)
      try {
        mkdirSync(current, { mode: 0o755 })
      } catch (cause) {
        if (typeof cause !== "object" || cause === null || Reflect.get(cause, "code") !== "EEXIST")
          throw cause
        const stats = lstatSync(current)
        if (!stats.isDirectory() || stats.isSymbolicLink())
          throw new TypeError("TASK_WORLD_ATTEMPT_PARENT_INVALID")
      }
      chmodSync(current, 0o755)
    }
  }
  const permissions = mode === "100755" ? 0o755 : 0o644
  writeFileSync(target, bytes, { flag: "wx", mode: permissions })
  chmodSync(target, permissions)
}

/** Writes one deterministic Pi control file as a non-writable bind entry. */
export function writeTaskWorldPiControlFile(
  controls: string,
  name: "models.json" | "settings.json",
  content: string,
): void {
  const target = join(controls, name)
  writeFileSync(target, content, { flag: "wx", mode: 0o444 })
  chmodSync(target, 0o444)
}

/** Captures the sealed private source as a non-writable bind leaf. */
export function writeTaskWorldCalibrationTest(testFile: string, source: string): void {
  writeFileSync(testFile, source, { flag: "wx", mode: 0o444 })
  chmodSync(testFile, 0o444)
}

/**
 * A fresh owner-only directory that receives a collected workspace volume. Each directory it holds
 * is recorded by device and inode when created, and each later entry is created only after its
 * parent path, read with `lstat`, still names that same real directory.
 */
export type TaskWorldCollectionTarget = Readonly<{
  root: string
  directories: Map<string, Readonly<{ dev: bigint; ino: bigint }>>
}>

/** One collected regular file, created exclusively at mode 0600 and written in stream order. */
export type TaskWorldCollectedFile = Readonly<{
  write: (bytes: Uint8Array) => void
  close: () => void
}>

/**
 * Creates the collection directory at mode 0700. The path must be absolute and normalized, its
 * parent a real directory, and the path itself absent: an existing entry of any kind fails.
 */
export function createTaskWorldCollectionDirectory(destination: string): TaskWorldCollectionTarget {
  if (!isAbsolute(destination) || resolve(destination) !== destination)
    throw new TypeError("TASK_WORLD_COLLECTION_PATH_INVALID")
  const parent = lstatSync(dirname(destination))
  if (!parent.isDirectory() || parent.isSymbolicLink())
    throw new TypeError("TASK_WORLD_COLLECTION_PARENT_INVALID")
  mkdirSync(destination, { mode: 0o700 })
  chmodSync(destination, 0o700)
  const target: TaskWorldCollectionTarget = { root: destination, directories: new Map() }
  recordCollectedDirectory(target, "")
  return target
}

export function createTaskWorldCollectedDirectory(
  target: TaskWorldCollectionTarget,
  path: string,
): void {
  const absolute = collectedEntryPath(target, path)
  mkdirSync(absolute, { mode: 0o700 })
  chmodSync(absolute, 0o700)
  recordCollectedDirectory(target, path)
}

export function openTaskWorldCollectedFile(
  target: TaskWorldCollectionTarget,
  path: string,
): TaskWorldCollectedFile {
  const descriptor = openSync(
    collectedEntryPath(target, path),
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  )
  return {
    write: (bytes) => {
      let written = 0
      while (written < bytes.byteLength)
        written += writeSync(descriptor, bytes, written, bytes.byteLength - written)
    },
    close: () => closeSync(descriptor),
  }
}

/** Removes a collection directory this process created, with whatever it holds. */
export function discardTaskWorldCollectionDirectory(target: TaskWorldCollectionTarget): void {
  rmSync(target.root, { recursive: true, force: true })
}

/** The entry's absolute path once its parent is checked to be the directory recorded for it. */
function collectedEntryPath(target: TaskWorldCollectionTarget, path: string): string {
  if (!isSupportedTaskWorldPath(path)) throw new TypeError("TASK_WORLD_COLLECTION_PATH_INVALID")
  const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ""
  const expected = target.directories.get(parent)
  if (expected === undefined) throw new TypeError("TASK_WORLD_COLLECTION_PARENT_INVALID")
  const stats = lstatSync(parent === "" ? target.root : join(target.root, parent), { bigint: true })
  if (
    !stats.isDirectory() ||
    stats.isSymbolicLink() ||
    stats.dev !== expected.dev ||
    stats.ino !== expected.ino
  )
    throw new TypeError("TASK_WORLD_COLLECTION_PARENT_INVALID")
  return join(target.root, path)
}

function recordCollectedDirectory(target: TaskWorldCollectionTarget, path: string): void {
  const stats = lstatSync(path === "" ? target.root : join(target.root, path), { bigint: true })
  if (!stats.isDirectory() || stats.isSymbolicLink())
    throw new TypeError("TASK_WORLD_COLLECTION_PARENT_INVALID")
  target.directories.set(path, { dev: stats.dev, ino: stats.ino })
}
