import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { performance } from "node:perf_hooks"

import { findTrustedGitExecutable } from "../../evalset/git-executable.js"
import {
  createInventoryGitReadSession,
  GitHistoryImportError,
  GitHistoryImportErrorCode,
} from "../../evalset/git-read-runtime.js"
import {
  admitGitRegularFiles,
  GitRegularTreeError,
  readGitRegularTree,
  readVerifiedGitBlobs,
} from "../../evalset/git-regular-tree.js"
import { type IsolatedProgramFile, isolatedProgramRoster } from "../../runtime/isolated-program.js"
import { hasWorkspaceGitObject, runWorkspaceGit } from "../../runtime/task-world-git-process.js"
import { checkTaskWorldWorkspaceRoster } from "../../runtime/task-world-workspace-volume.js"
import type { RepoHeadCase, RepoHeadStaticRefusal } from "./repo-head-contract.js"

// The static read of a submitted repository head: no submitted code runs here, on the host or
// anywhere. Git reads the bundle only as data, into a Git directory Goppi made, with the read-only
// environment that names no hook, filter or config of the submitter. Nothing is checked out: the
// tree is listed and its blobs are printed, each admitted only as a regular file whose bytes match
// the object ID that named it. The files stay in memory: none is written to the host under the
// name that a submitter gave it. The files of a sealed control pass the same rules.
//
// Limits: Git still parses a pack that a submitter wrote. Its time is bounded by the Git process
// owners, one allocation by `GIT_ALLOC_LIMIT`, and its input by the bundle size.

/**
 * One Git allocation while it reads a bundle: far above an 8 MiB file and its delta base. With one
 * pack thread and blobs above 16 MiB streamed, a pack that claims a huge object ends the read.
 */
const GIT_ALLOCATION_LIMIT_BYTES = 128 * 1024 * 1024
const UNBUNDLE = [
  "-c",
  "pack.threads=1",
  "-c",
  "core.bigFileThreshold=16m",
  "bundle",
  "unbundle",
] as const
/** The largest limit that the Git read owner takes for one process. */
const GIT_READ_TIMEOUT_MS = 30_000
/**
 * A submission's whole static read must end in this time. The read at grading gives the unpacking
 * and each listing of the tree and its blobs three times as long, so a bundle that passes here
 * fails there only on a host that is much slower.
 */
const SUBMIT_READ_BUDGET_MS = 10_000

export type RepoHeadFiles =
  | Readonly<{ kind: "accepted"; files: readonly IsolatedProgramFile[] }>
  | Readonly<{ kind: "refused"; reason: RepoHeadStaticRefusal }>

/**
 * The read could not decide: Git is absent, a Git process ran out of time, or the host failed.
 * This is never a property of the bundle that a record may state, so nothing is recorded.
 */
export class RepoHeadReadUnavailable extends Error {
  readonly name = "RepoHeadReadUnavailable"
  constructor(readonly code: "git_unavailable" | "read_time_limit" | "host_failed") {
    super(code)
  }
}

const refused = (reason: RepoHeadStaticRefusal): RepoHeadFiles => ({ kind: "refused", reason })

/** A new private directory for one read, removed with everything in it when `use` ends. */
export async function withRepoHeadScratch<Result>(
  use: (scratch: string) => Promise<Result>,
): Promise<Result> {
  let scratch: string
  try {
    scratch = mkdtempSync(join(realpathSync(tmpdir()), "goppi-repo-head-"))
  } catch {
    throw new RepoHeadReadUnavailable("host_failed")
  }
  try {
    return await use(scratch)
  } finally {
    // Goppi wrote every entry with its own modes, so no submitted permission can stop this.
    rmSync(scratch, { recursive: true, force: true })
  }
}

/**
 * The rule for the files of one repository head or control: the tree rule (regular files, supported
 * paths, no repeat, at most 5,000 files, 8 MiB each and 64 MiB in all), the workspace roster rule
 * (no `.git` alias, no path a host could merge, at most 5,000 entries with directories) and a build
 * script that is one of the files and executable.
 */
export function checkRepoHeadFiles(
  files: readonly IsolatedProgramFile[],
  buildScript: string,
): RepoHeadStaticRefusal | null {
  try {
    admitGitRegularFiles(files.map((file) => ({ ...file, size: file.bytes.byteLength })))
  } catch (cause) {
    if (!(cause instanceof GitRegularTreeError)) throw cause
    return cause.code === "resource_limit" ? "tree_limit_exceeded" : "tree_entry_unsupported"
  }
  const roster = checkTaskWorldWorkspaceRoster(isolatedProgramRoster(files))
  if (roster.kind === "refused")
    return roster.reason === "initial_quota_exceeded"
      ? "workspace_limit_exceeded"
      : roster.reason === "size_invalid"
        ? "tree_unreadable"
        : roster.reason
  const script = files.find((file) => file.path === buildScript)
  if (script === undefined) return "build_script_missing"
  return script.mode === "100755" ? null : "build_script_not_executable"
}

/**
 * Reads the regular files of `commit` from a bundle. The caller has already compared the bundle's
 * SHA-256 with the declared digest. A bundle is accepted only in the form that
 * `git bundle create <file> HEAD` writes for that commit: version 2, no prerequisite, one reference.
 */
export function readRepoHeadBundle(
  input: Readonly<{ bundle: Buffer; commit: string; buildScript: string; scratch: string }>,
): RepoHeadFiles {
  // The whole header, byte for byte: 16 bytes of signature, the commit, ` HEAD`, an empty line.
  const header = /^# v2 git bundle\n([0-9a-f]{40}) HEAD\n\nPACK$/u.exec(
    input.bundle.subarray(0, 67).toString("latin1"),
  )
  if (header === null) return refused("bundle_header_unsupported")
  if (header[1] !== input.commit) return refused("commit_missing")
  const git = findTrustedGitExecutable()
  if (git === undefined) throw new RepoHeadReadUnavailable("git_unavailable")
  const bundlePath = join(input.scratch, "submission.bundle")
  const repository = join(input.scratch, "repository")
  const directory = { gitDirectory: join(repository, ".git"), workTree: null }
  try {
    writeFileSync(bundlePath, input.bundle, { flag: "wx", mode: 0o600 })
    mkdirSync(repository, { mode: 0o700 })
    runWorkspaceGit(git, directory, [
      "-c",
      "init.templateDir=",
      "init",
      "-q",
      "--object-format=sha1",
      "--ref-format=files",
    ])
  } catch {
    throw new RepoHeadReadUnavailable("host_failed")
  }
  try {
    runWorkspaceGit(git, directory, [...UNBUNDLE, bundlePath], {
      allocationLimitBytes: GIT_ALLOCATION_LIMIT_BYTES,
    })
  } catch (cause) {
    if (processTimedOut(cause)) throw new RepoHeadReadUnavailable("read_time_limit")
    return refused("bundle_unreadable")
  }
  let present: boolean
  try {
    present = hasWorkspaceGitObject(git, directory, input.commit)
  } catch {
    throw new RepoHeadReadUnavailable("read_time_limit")
  }
  if (!present) return refused("commit_missing")
  const session = createInventoryGitReadSession({
    gitExecutable: git,
    timeoutMilliseconds: GIT_READ_TIMEOUT_MS,
  })
  let files: IsolatedProgramFile[]
  try {
    const tree = readGitRegularTree(repository, input.commit, session)
    files = readVerifiedGitBlobs(repository, tree.files, session).map(({ file, bytes }) => ({
      path: file.path,
      mode: file.mode,
      bytes,
    }))
  } catch (cause) {
    if (cause instanceof GitRegularTreeError)
      return refused(
        cause.code === "unsupported_tree_entry"
          ? "tree_entry_unsupported"
          : cause.code === "resource_limit"
            ? "tree_limit_exceeded"
            : "tree_unreadable",
      )
    if (!(cause instanceof GitHistoryImportError)) throw cause
    if (cause.code !== GitHistoryImportErrorCode.resource_limit) return refused("tree_unreadable")
    if (cause.limit?.name === "inventory_output_bytes") return refused("tree_limit_exceeded")
    throw new RepoHeadReadUnavailable("read_time_limit")
  }
  const refusal = checkRepoHeadFiles(files, input.buildScript)
  return refusal === null ? { kind: "accepted", files } : refused(refusal)
}

/** The static read at submission: the refusal to record, or null for an accepted bundle. */
export async function inspectRepoHeadBundle(
  input: Readonly<{ bundle: Buffer; commit: string; buildScript: string }>,
): Promise<RepoHeadStaticRefusal | null> {
  const started = performance.now()
  const read = await withRepoHeadScratch(async (scratch) =>
    readRepoHeadBundle({ ...input, scratch }),
  )
  if (performance.now() - started > SUBMIT_READ_BUDGET_MS)
    throw new RepoHeadReadUnavailable("read_time_limit")
  return read.kind === "refused" ? read.reason : null
}

/** The files of a sealed control, by the same rule as a submitted tree. */
export function repoHeadControlFiles(
  control: RepoHeadCase["control_submission"],
): readonly IsolatedProgramFile[] {
  return control.files.map((file) => ({
    path: file.path,
    mode: file.executable ? "100755" : "100644",
    bytes: Buffer.from(file.text, "utf8"),
  }))
}

function processTimedOut(cause: unknown): boolean {
  const inner = cause instanceof Error ? cause.cause : undefined
  return typeof inner === "object" && inner !== null && Reflect.get(inner, "code") === "ETIMEDOUT"
}
