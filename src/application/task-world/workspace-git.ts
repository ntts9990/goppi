import { lstatSync } from "node:fs"
import { join } from "node:path"

import {
  hasWorkspaceGitObject,
  runWorkspaceGit,
  type TaskWorldGitDirectory,
} from "../../runtime/task-world-git-process.js"
import { readTaskWorldGitMetadata } from "../../runtime/task-world-workspace-reader.js"
import {
  createTaskWorldInspectionGitDirectory,
  removeTaskWorldInspectionGitDirectory,
} from "../../runtime/task-world-workspace-writer.js"

type TaskWorldObjectFormat = "sha1" | "sha256"

/** The object format a recorded tree or commit ID's length names. */
export function taskWorldObjectFormat(oid: string): TaskWorldObjectFormat {
  return oid.length === 64 ? "sha256" : "sha1"
}

/**
 * What Goppi reads from a task workspace's Git, each fact one way, always through a Git directory
 * Goppi wrote: the staging directory it builds a workspace in, or the inspection directory it
 * copies a workspace's Git data into. The workspace's own config is a fact read as data, never a
 * config Git follows.
 */
export type TaskWorldWorkspaceGit = Readonly<{
  /** The tree HEAD names. */
  headTree(): string
  /** How many commits HEAD and every ref reach. */
  commitCount(): string
  /** The objects no ref, HEAD or index entry reaches, as `git fsck --unreachable` lists them. */
  unreachableObjects(): string
  hasCommit(oid: string): boolean
  /** Each index entry's mode, blob and path, as `git ls-files -s -z` lists them. */
  indexEntries(): string
  /** The paths whose index entry differs from HEAD's tree. */
  indexChanges(): string
  /** Whether the workspace's own object store lists alternates; answered without Git. */
  borrowsObjects(): boolean
  /** Whether the workspace's config names a remote or holds what one file cannot settle. */
  configReferencesSource(): boolean
}>

/**
 * The facts of a Git directory Goppi wrote. `workspace` names the workspace's own config and object
 * store: the staging directory's for one Goppi builds, the copied config and the borrowed store for
 * one it inspects.
 */
export function taskWorldWorkspaceGit(
  git: string,
  repository: TaskWorldGitDirectory,
  workspace: Readonly<{ config: string; objects: string; objectFormat: TaskWorldObjectFormat }>,
): TaskWorldWorkspaceGit {
  const read = (args: readonly string[]) => runWorkspaceGit(git, repository, args)
  return {
    headTree: () => read(["rev-parse", "HEAD^{tree}"]).trim(),
    commitCount: () => read(["rev-list", "--all", "--count"]).trim(),
    unreachableObjects: () => read(["fsck", "--full", "--no-reflogs", "--unreachable"]).trim(),
    hasCommit: (oid) => hasWorkspaceGitObject(git, repository, oid),
    indexEntries: () => read(["ls-files", "-s", "-z"]),
    // Git compares only HEAD with the index here; the scan owns the worktree bytes.
    // `--ita-invisible-in-index` keeps an intent-to-add entry, which the scan already reports as a
    // real path, from hiding here as an empty blob that matched HEAD.
    indexChanges: () =>
      read(["diff-index", "--cached", "--ita-invisible-in-index", "--name-only", "HEAD", "--"]),
    borrowsObjects: () => listsAlternates(workspace.objects),
    // `--list` is the form every supported Git knows; `git config list` arrived in 2.46.
    configReferencesSource: () =>
      configReferencesSource(
        read(["config", "--file", workspace.config, "--no-includes", "-z", "--list"]),
        workspace.objectFormat,
      ),
  }
}

/** One inspection's outcome: the workspace borrows objects, so Git never read it, or `inspect`'s. */
export type TaskWorldGitInspection<T> =
  | Readonly<{ borrowsObjects: true }>
  | Readonly<{ borrowsObjects: false; value: T }>

/**
 * Runs `inspect` on a bare Git directory Goppi writes for this one inspection, owner-only beside the
 * workspace: its own config for the recorded object format, the workspace's HEAD, refs and index
 * copied as bytes, and the workspace's object store borrowed through `objects/info/alternates`,
 * which Git only reads from (gitrepository-layout(5)). Git then follows no config, hook or attribute
 * the workspace wrote and has no work tree to reread; the workspace's config is judged as data. The
 * directory is removed afterwards; a process that dies first leaves it behind.
 *
 * A workspace whose own object store lists alternates is refused here, before anything is copied
 * or Git starts, as creation refuses one: Git would follow them to any store, one holding the
 * reference fix or a FIFO included. Each caller answers that refusal in its own terms.
 */
export function inspectTaskWorldWorkspaceGit<T>(
  git: string,
  workspace: string,
  objectFormat: TaskWorldObjectFormat,
  inspect: (repository: TaskWorldWorkspaceGit) => T,
): TaskWorldGitInspection<T> {
  if (listsAlternates(join(workspace, ".git/objects"))) return { borrowsObjects: true }
  const metadata = readTaskWorldGitMetadata(workspace)
  const inspection = createTaskWorldInspectionGitDirectory(metadata, objectFormat)
  try {
    return {
      borrowsObjects: false,
      value: inspect(
        taskWorldWorkspaceGit(
          git,
          { gitDirectory: inspection.gitDirectory, workTree: null },
          { config: inspection.workspaceConfig, objects: metadata.objects, objectFormat },
        ),
      ),
    }
  } finally {
    removeTaskWorldInspectionGitDirectory(metadata.workspace, inspection.gitDirectory)
  }
}

/** Whether an object store names other stores to borrow from, as any entry at `info/alternates`. */
function listsAlternates(objects: string): boolean {
  return lstatSync(join(objects, "info/alternates"), { throwIfNoEntry: false }) !== undefined
}

/**
 * Whether a workspace config, as `git config --file <file> --no-includes -z --list` lists it, can
 * reach material outside the workspace, or holds what Goppi does not settle from this one file. Git
 * parses the syntax and runs nothing; this reads the keys Git gives as `section[.subsection].name`
 * with a lower-case section and name.
 * - `remote.<name>.<key>`, the name not starting with `/`, is a remote as `git remote` lists it
 *   (Git's remote.c `handle_config`); `remote.pushDefault` is not.
 * - `include.path` and `includeIf.<condition>.path` bring in files Goppi does not read.
 * - A `core.repositoryformatversion` other than 0 or 1, an object format other than the recorded
 *   one, a ref storage other than files, any other `extensions.*` key (`worktreeConfig` brings in
 *   `config.worktree`), or an extension in a version 0 repository: Git refuses these or reads
 *   further files (setup.c `verify_repository_format`), and Goppi's directory would not.
 */
export function configReferencesSource(
  listing: string,
  objectFormat: TaskWorldObjectFormat,
): boolean {
  let version = "0"
  let format = "sha1"
  let extension = false
  for (const entry of listing.split("\0")) {
    const newline = entry.indexOf("\n")
    const key = newline === -1 ? entry : entry.slice(0, newline)
    const value = newline === -1 ? null : entry.slice(newline + 1)
    const first = key.indexOf(".")
    if (first === -1) continue
    const last = key.lastIndexOf(".")
    const section = key.slice(0, first)
    const subsection = first === last ? null : key.slice(first + 1, last)
    const name = key.slice(last + 1)
    if (section === "remote" && subsection !== null && !subsection.startsWith("/")) return true
    if (
      key === "include.path" ||
      (section === "includeif" && subsection !== null && name === "path")
    )
      return true
    if (key === "core.repositoryformatversion") {
      if (value !== "0" && value !== "1") return true
      version = value
    }
    if (section === "extensions") {
      extension = true
      if (key === "extensions.objectformat" && value !== null) format = value
      else if (key !== "extensions.refstorage" || value !== "files") return true
    }
  }
  return format !== objectFormat || (extension && version !== "1")
}
