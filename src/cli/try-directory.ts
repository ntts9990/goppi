/**
 * The directory `goppi try` may write: absent, empty, or one it created itself, which it marks
 * with `TRY_MARKER` before anything else. The operator's own project, a directory with a `.goppi`
 * in it, and a symbolic link are refused.
 *
 * The claim is decided from what is on disk at the moment it is made, never from an earlier look,
 * and under the directory's lock (`./try-lock.ts`), so two runs never decide it at once:
 *
 * 1. Identity. The requested path is opened as a directory without following a link, and that
 *    directory's device and inode are what every later check compares against. It stays open
 *    until the claim is decided, so no directory created in its place can reuse its inode.
 * 2. Look. Its entries are read between two checks that the path still names it. A directory that
 *    is plainly somebody else's, or another scenario's, is refused here, before anything is
 *    written into it.
 * 3. Lock. The lock is created exclusively; a second run refuses with `TRY_DIRECTORY_BUSY`.
 * 4. Verify. Under the lock the entries are read again and decide the claim: unclaimed, already
 *    this scenario's, or somebody else's. Only here is an empty marker, which a claim killed
 *    between creating and writing it leaves, removed.
 * 5. Exclusive create. The marker is created with `O_EXCL`, so it never replaces a file.
 * 6. Re-verify. The path must still name the directory, and the marker must be the file this run
 *    created and the only entry beside the lock; otherwise the marker this claim created is taken
 *    back and the claim is refused.
 *
 * A refused claim releases the lock. After the claim, `assertClaimHolds` repeats the path check
 * before every later step, and the lock is held until the run ends.
 */

import { constants, type Stats } from "node:fs"
import { lstat, mkdir, open, readdir, realpath, rm } from "node:fs/promises"
import { basename, dirname, join, sep } from "node:path"

import { z } from "zod"
import {
  type LocalExampleScenario,
  LocalExampleScenarioSchema,
} from "../application/live-execution/example.js"
import { FileReadLimitError, readFileAtMost } from "../project/file-descriptors.js"
import {
  ensureAbsoluteDirectory,
  isExisting,
  isMissing,
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_FILE_MODE,
  syncDirectory,
} from "../project/private-filesystem.js"
import { rejectMutableAncestorSymlinks } from "../project/project-path-boundary.js"
import {
  createExclusiveJson,
  type FileIdentity,
  identityOf,
  isSameFile,
  openNonBlockingNoFollow,
  STATE_FILE_MAX_BYTES,
} from "./try-files.js"
import { acquireTryLock, TRY_LOCK, type TryLockRelease } from "./try-lock.js"
import { TryRefusal } from "./try-refusal.js"

/** Written first into a directory `goppi try` claims, and never removed. */
export const TRY_MARKER = ".goppi-try.json"

const NEW_DIRECTORY = "Pass --dir <path> naming a new or empty directory."

const TryMarkerSchema = z
  .object({ schema: z.literal("goppi.try_directory.v1"), scenario: LocalExampleScenarioSchema })
  .strict()

export type TryDirectoryClaim = Readonly<{
  /** The directory's canonical path, which every later step runs in. */
  root: string
  identity: FileIdentity
  /** True when the directory already carried this scenario's marker before this run. */
  resumed: boolean
  /** Releases the directory's lock, which the claim took and the run holds until it ends. */
  releaseLock: TryLockRelease
}>

/**
 * What the claim did on disk, so a refusal never says nothing was written when it was: the
 * outermost directory it created, and what it removed or left behind in the directory.
 */
export type TryDirectoryWrites = {
  created: string | undefined
  /** Plain sentences, each naming a path, in the order they happened. */
  changes: string[]
}

/** The directory already holds another scenario; the caller says how to replay or start over. */
export class TryScenarioConflict extends Error {
  readonly held: LocalExampleScenario

  constructor(held: LocalExampleScenario) {
    super("SCENARIO_CONFLICT")
    this.name = "TryScenarioConflict"
    this.held = held
  }
}

export type TryClaimHooks = Readonly<{
  /** Runs after the directory's entries were read and before the marker is created. */
  beforeMarker?: () => Promise<void>
}>

/**
 * Creates the directory if needed and, unless it is already `goppi try`'s own, writes the marker.
 * `writes.created` names the outermost directory this call created, as soon as it exists.
 */
export async function claimTryDirectory(
  requested: string,
  scenario: LocalExampleScenario,
  writes: TryDirectoryWrites,
  hooks: TryClaimHooks = {},
): Promise<TryDirectoryClaim> {
  const target = await claimablePath(requested)
  await createTarget(target, writes)

  const directory = await openDirectory(target)
  try {
    const identity = identityOf(await directory.stat())
    await ownership(target, await entriesStillAt(target, identity), scenario)
    const releaseLock = await acquireTryLock(target)
    try {
      const state = await ownership(target, await entriesStillAt(target, identity), scenario)
      if (state === "resumed") return { root: target, identity, resumed: true, releaseLock }
      if (state === "abandoned") await removeAbandonedMarker(target, writes)
      await hooks.beforeMarker?.()
      await createVerifiedMarker(target, identity, scenario)
      return { root: target, identity, resumed: false, releaseLock }
    } catch (cause) {
      if (!(await releaseLock())) {
        writes.changes.push(
          `goppi try could not remove the lock ${TRY_LOCK} it created in the directory that was at ${target} when it took the lock; remove that file wherever that directory now is.`,
        )
      }
      throw cause
    }
  } finally {
    await directory.close()
  }
}

/** Refuses when the claimed directory is no longer at its path, as a later step is about to run. */
export async function assertClaimHolds(claim: TryDirectoryClaim): Promise<void> {
  await assertPathNames(claim.root, claim.identity)
}

/** The canonical path to claim, refused when it is, or reaches, a `.goppi` or a mutable link. */
async function claimablePath(requested: string): Promise<string> {
  refuseInsideGoppi(requested)
  const normalizedRequested = await rejectMutableAncestorSymlinks(requested).catch((cause) => {
    // The shared owner intentionally generalizes path I/O failures. `goppi try` has an older,
    // actionable contract that reports the underlying OS permission code before it writes.
    const nested =
      typeof cause === "object" && cause !== null && Reflect.get(cause, "code") === "PATH_INVALID"
        ? Reflect.get(cause, "cause")
        : undefined
    if (nested instanceof Error && "code" in nested) throw nested
    throw cause
  })
  const target = await canonicalTarget(normalizedRequested)
  // The real path can reach a .goppi the requested spelling did not name, through a symlinked
  // ancestor or a different letter case on a case-insensitive volume.
  refuseInsideGoppi(target)
  return target
}

/**
 * Refuses a symbolic link or a non-directory at the target itself, and creates what is missing.
 * The outermost missing directory is created here, by one `mkdir`, so `writes.created` names it
 * only when this run's own `mkdir` made it: a run that loses that `mkdir` to another run, which
 * then holds the directory, never says it created it or tells the operator to remove it.
 */
async function createTarget(target: string, writes: TryDirectoryWrites): Promise<void> {
  const outermostMissing = await outermostMissingDirectory(target)
  if (outermostMissing !== undefined) {
    await ensureAbsoluteDirectory(dirname(outermostMissing))
    try {
      await mkdir(outermostMissing, { mode: PRIVATE_DIRECTORY_MODE })
      writes.created = outermostMissing
    } catch (cause) {
      if (!isExisting(cause)) throw cause
    }
  }
  await ensureAbsoluteDirectory(target)
}

/** Node has no `fdopendir`, so the entries are read by path, between two identity checks. */
async function entriesStillAt(target: string, identity: FileIdentity): Promise<string[]> {
  await assertPathNames(target, identity)
  const entries = await readdir(target)
  await assertPathNames(target, identity)
  return entries
}

/**
 * What the directory is to goppi try, from its entries (the lock aside): new, already this
 * scenario's, or holding only an empty marker, which a claim killed between creating the marker
 * and writing it leaves. Anything else is refused. It only reads; the claim acts on the answer
 * only under the lock, where no other run is between creating a marker and writing it.
 */
async function ownership(
  target: string,
  listed: readonly string[],
  scenario: LocalExampleScenario,
): Promise<"new" | "abandoned" | "resumed"> {
  const entries = listed.filter((entry) => entry !== TRY_LOCK)
  if (entries.length === 0) return "new"
  if (!entries.includes(TRY_MARKER)) {
    throw notOwned(
      `goppi try only writes into an absent or empty directory, or one it created itself. This one holds other files, and goppi try does not empty or reuse a directory it did not create. ${NEW_DIRECTORY}`,
    )
  }
  const marker = await readMarker(join(target, TRY_MARKER))
  if (marker === "empty") {
    if (entries.length !== 1) {
      throw foreignMarker(
        "is empty and other files sit beside it, so goppi try did not leave it there",
      )
    }
    return "abandoned"
  }
  if (marker.scenario !== scenario) throw new TryScenarioConflict(marker.scenario)
  return "resumed"
}

/**
 * Under the lock, an empty marker alone in the directory is what a claim killed between creating
 * and writing it leaves. It is read again, and removed only while it is still that same empty
 * file.
 */
async function removeAbandonedMarker(target: string, writes: TryDirectoryWrites): Promise<void> {
  const path = join(target, TRY_MARKER)
  const before = await lstat(path)
  if ((await readMarker(path)) !== "empty") throw directoryChanged()
  const current = await lstat(path)
  if (!isSameFile(current, before) || current.size !== 0) throw directoryChanged()
  await rm(path)
  writes.changes.push(
    `goppi try removed the empty ${path} that a goppi try killed while claiming the directory had left.`,
  )
}

/**
 * Steps 5 and 6 of the claim. Anything the re-verification finds — the path swapped for a link or
 * another directory while the entries were being read, a marker that is not the file this run
 * created, or a file that appeared beside it — takes the new marker back and refuses.
 */
async function createVerifiedMarker(
  target: string,
  identity: FileIdentity,
  scenario: LocalExampleScenario,
): Promise<void> {
  await assertPathNames(target, identity)
  const path = join(target, TRY_MARKER)
  const created = await createExclusiveJson(path, { schema: "goppi.try_directory.v1", scenario })
  // Under the lock no other goppi try creates a marker, so one that appeared is somebody else's.
  if (created === undefined) throw directoryChanged()
  try {
    await assertPathNames(target, identity)
    const marker = await lstat(path)
    const entries = (await readdir(target)).filter((entry) => entry !== TRY_LOCK)
    if (!isSameFile(marker, created) || entries.length !== 1 || entries[0] !== TRY_MARKER) {
      throw directoryChanged()
    }
    await syncDirectory(target)
  } catch (cause) {
    const current = await lstat(path).catch(() => undefined)
    if (current !== undefined && isSameFile(current, created)) await rm(path)
    throw cause
  }
}

/**
 * The marker sits in a directory the operator may have created with ordinary permissions, so the
 * project reader's private-directory check does not apply to it. The file itself must be a private
 * regular file of this user's: it is examined without being opened first, so a FIFO or a device
 * never blocks the read, and then opened without following a link or waiting on the other end.
 */
async function readMarker(
  path: string,
): Promise<"empty" | Readonly<{ scenario: LocalExampleScenario }>> {
  const stats = await lstat(path)
  if (!stats.isFile() || stats.nlink !== 1 || stats.uid !== process.geteuid?.()) {
    throw foreignMarker("is not a regular file of yours, so goppi try did not write it")
  }
  const mode = stats.mode & 0o777
  if (mode !== PRIVATE_FILE_MODE) {
    throw markerModeChanged(
      path,
      (mode & 0o400) === 0 ? "TRY_MARKER_UNREADABLE" : "TRY_MARKER_NOT_PRIVATE",
      `its mode is ${mode.toString(8).padStart(3, "0")}, not the 600 goppi try writes it with`,
    )
  }
  if (stats.size > STATE_FILE_MAX_BYTES) throw foreignMarker("is not one goppi try wrote")
  let handle: Awaited<ReturnType<typeof openNonBlockingNoFollow>>
  try {
    handle = await openNonBlockingNoFollow(path)
  } catch (cause) {
    if (isPermissionDenied(cause)) {
      throw markerModeChanged(path, "TRY_MARKER_UNREADABLE", "reading it was denied")
    }
    throw cause
  }
  let text: string
  try {
    if (!isSameFile(await handle.stat(), stats)) throw directoryChanged()
    const bytes = await readFileAtMost(handle, STATE_FILE_MAX_BYTES)
    text = bytes.toString("utf8")
  } catch (cause) {
    if (cause instanceof FileReadLimitError) throw foreignMarker("is not one goppi try wrote")
    throw cause
  } finally {
    await handle.close()
  }
  if (text.length === 0) return "empty"
  try {
    return TryMarkerSchema.parse(JSON.parse(text))
  } catch {
    throw foreignMarker("is not one goppi try wrote")
  }
}

/** A link or a non-directory that replaced the path since it was checked is a changed directory. */
async function openDirectory(path: string): Promise<Awaited<ReturnType<typeof open>>> {
  try {
    return await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  } catch (cause) {
    if (
      cause instanceof Error &&
      "code" in cause &&
      (cause.code === "ELOOP" || cause.code === "ENOTDIR" || cause.code === "ENOENT")
    ) {
      throw directoryChanged()
    }
    throw cause
  }
}

/**
 * The one check that `path` still names the claimed directory: the same device and inode (a
 * symbolic link has its own), reached at its canonical spelling, so no ancestor became a link.
 */
async function assertPathNames(path: string, identity: FileIdentity): Promise<void> {
  let current: Stats
  let canonical: string
  try {
    current = await lstat(path)
    canonical = await realpath(path)
  } catch (cause) {
    if (isMissing(cause)) throw directoryChanged()
    throw cause
  }
  if (!isSameFile(current, identity) || canonical !== path) throw directoryChanged()
}

/** Case-insensitively, because `.GOPPI` names the same directory on a default macOS volume. */
function refuseInsideGoppi(path: string): void {
  if (path.split(sep).some((segment) => segment.toLowerCase() === ".goppi")) {
    throw notOwned(
      "goppi try does not write inside a .goppi directory; that belongs to an existing goppi project. Pass --dir <path> naming a new or empty directory outside it.",
    )
  }
}

/**
 * The directory's path through its parent's real path. The private-directory checks compare a
 * created directory with its canonical entry, so a path through a system symlink such as macOS's
 * `/tmp` or `/var` has to be resolved first. The final component is never resolved: a link there
 * is the target itself, and the claim refuses it rather than following it somewhere else.
 */
async function canonicalTarget(path: string): Promise<string> {
  const leaf = basename(path)
  const missing: string[] = []
  let current = dirname(path)
  while (true) {
    try {
      return join(await realpath(current), ...missing.reverse(), leaf)
    } catch (cause) {
      const parent = dirname(current)
      if (!isMissing(cause) || parent === current) throw cause
      missing.push(basename(current))
      current = parent
    }
  }
}

async function outermostMissingDirectory(path: string): Promise<string | undefined> {
  let outermost: string | undefined
  let current = path
  while (!(await exists(current))) {
    outermost = current
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return outermost
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (cause) {
    if (isMissing(cause)) return false
    throw cause
  }
}

function isPermissionDenied(cause: unknown): boolean {
  return (
    cause instanceof Error && "code" in cause && (cause.code === "EACCES" || cause.code === "EPERM")
  )
}

function notOwned(remediation: string): TryRefusal {
  return new TryRefusal({ failure_code: "TRY_DIRECTORY_NOT_OWNED", remediation })
}

/** A marker goppi try cannot show it wrote, so the directory is not treated as its own. */
function foreignMarker(reason: string): TryRefusal {
  return notOwned(`${TRY_MARKER} in this directory ${reason}. ${NEW_DIRECTORY}`)
}

/**
 * A marker of this user's whose permissions changed: whether it can still be read or not, the
 * operator either restores what goppi try wrote or starts over, and is told both.
 */
function markerModeChanged(
  path: string,
  code: "TRY_MARKER_UNREADABLE" | "TRY_MARKER_NOT_PRIVATE",
  reason: string,
): TryRefusal {
  return new TryRefusal({
    failure_code: code,
    remediation: `${path} is yours, but ${reason}, so goppi try does not rely on it. If you changed its permissions, restore them with chmod 600 on that file and run the same goppi try again; otherwise pass --dir <path> naming a new or empty directory.`,
  })
}

function directoryChanged(): TryRefusal {
  return new TryRefusal({
    failure_code: "TRY_DIRECTORY_CHANGED",
    remediation:
      "The directory was replaced while goppi try was using it: a symbolic link or another directory now sits at that path. goppi try stopped without writing into what replaced it. Pass --dir <path> naming a new or empty directory that nothing else is changing.",
  })
}
