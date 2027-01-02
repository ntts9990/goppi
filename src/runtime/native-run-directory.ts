import { randomUUID } from "node:crypto"
import { constants } from "node:fs"
import {
  access,
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  unlink,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { z } from "zod"
import { canonicalJson } from "../content-addressing/canonical-json.js"
import { parseUtf8Json } from "../content-addressing/exact-utf8.js"
import { openNonBlockingNoFollow, readFileAtMost } from "../project/file-descriptors.js"
import {
  isExisting,
  isMissing,
  openExclusiveFile,
  PRIVATE_DIRECTORY_MODE,
  type PrivateEntryIdentity,
  verifyPrivateDirectory,
} from "../project/private-filesystem.js"
import { NativeAttemptIdSchema } from "./native-contracts.js"
import { isNoSpace } from "./native-full-place.js"
import { NATIVE_RUN_DIRECTORY_NAME_LENGTH, type NativeAttemptStore } from "./native-store.js"

/**
 * The most bytes of the working directory, HOME and TMPDIR of a native run. A socket address holds
 * 104 bytes on macOS (<sys/un.h>) and 108 on Linux (unix(7)), each with its terminating NUL. Below
 * a directory of this length a CLI can bind a name of 54 bytes, which is the room that the 48-byte
 * temporary directory macOS gives each user leaves.
 */
export const NATIVE_RUN_DIRECTORY_MAX_BYTES = 48
/**
 * The mode of a per-user root: its owner can open what stands in it by name, but nobody can list
 * it (POSIX.1-2024 XBD 4.7: read permission on a directory gives its names, search permission a
 * lookup). A process that climbs from its working directory and lists each parent so finds no
 * other run. The name of a run directory holds 64 bits that only the project's key gives. The user
 * root ignores the mode, and the owner can change it: this is no read barrier.
 */
const UNLISTED_DIRECTORY_MODE = 0o300
/** Names the attempt of a run directory, so that a later run can find who owns the directory. */
const OWNER_FILE = "owner.json"
const OWNER_FILE_MAX_BYTES = 1024
const REMOVAL_ATTEMPTS = 3
const ownerSchema = z
  .object({ schema: z.literal("goppi.native_run_directory.v1"), attempt_id: NativeAttemptIdSchema })
  .strict()
const namePattern = new RegExp(`^[a-f0-9]{${NATIVE_RUN_DIRECTORY_NAME_LENGTH}}$`, "u")

/** The mode bit that lets the owner of a directory open the files in it. */
const OWNER_SEARCH = 0o100n
/** Tells JavaScript runtimes in the run directory how to read `.js` files, and stops their search. */
const PACKAGE_FILE = "package.json"
const PACKAGE_FILE_MAX_BYTES = 16 * 1024 * 1024
/**
 * What JavaScript runtimes look for in each directory above the code that they run. A run directory
 * has its own `package.json`, so none above it is read.
 */
export const READ_ABOVE_A_RUN = ["node_modules"] as const
export const READ_ABOVE_AN_EXECUTABLE = ["node_modules", PACKAGE_FILE] as const

/**
 * No directory outside the project can hold the run or the copy of its executable. The run does not
 * start inside the project. `readFromAbove` are the files that made Goppi leave a directory, and
 * `full` the directories that had no free space.
 */
export class NativeRunDirectoryError extends Error {
  readonly name = "NativeRunDirectoryError"
  readonly code = "RUN_DIRECTORY_UNAVAILABLE"
  readonly context: Readonly<{ remediation: string }> | undefined
  constructor(
    readFromAbove: readonly string[] = [],
    readonly full: readonly string[] = [],
  ) {
    super("RUN_DIRECTORY_UNAVAILABLE")
    const noSpace =
      full.length === 0
        ? ""
        : `There is no free space in ${full.join(" and ")}. Make space there, or make a private directory with a short path on another file system and name it in TMPDIR. `
    this.context =
      readFromAbove.length === 0
        ? noSpace === ""
          ? undefined
          : Object.freeze({
              remediation: `Goppi did not start the process, and its attempt was not reserved. Goppi looked in TMPDIR, /var/tmp and /tmp for a directory outside the project. ${noSpace}The directory needs a file system that permits execution (not mounted noexec), and a short path. Then run the same command again.`,
            })
        : Object.freeze({
            remediation: `${noSpace}Goppi did not start the process, and its attempt was not reserved. JavaScript runtimes look for packages in each directory above the code that they run, so the process could load code that is not part of the harness. Goppi found ${readFromAbove.join(" and ")}. Find out who made it. Remove it if nothing needs it, or make a private directory that is not below ${[...new Set(readFromAbove.map((path) => dirname(path)))].join(" or ")} and name it in TMPDIR. Then run the same command again.`,
          })
  }
}

/**
 * The directories of one native attempt. They stand outside the project, so a process that climbs
 * from any of them to the file system root does not pass the project. The process still runs as
 * the user that owns the project: these directories do not stop a read by absolute path.
 */
export type NativeRunDirectory = Readonly<{
  root: string
  /** The working directory of the process. */
  work: string
  home: string
  tmp: string
  /** A copy of the bound harness snapshot. */
  snapshot: string
}>

/** One run directory as its creator knows it, which is all that a removal needs to recognize it. */
export type OwnedNativeRunDirectory = Readonly<{
  directory: string
  attemptId: string
  identity: PrivateEntryIdentity
}>

/**
 * Where the root of all run directories may stand, best first: the caller's TMPDIR, then `/tmp`.
 * `/var/tmp` is last, for a computer whose `/tmp` is mounted `noexec`.
 */
export function nativeRunDirectoryBases(): readonly string[] {
  return [tmpdir(), "/tmp", "/var/tmp"]
}

/**
 * Selects and prepares the private per-user root below which each attempt gets its directory:
 * `<base>/goppi-<uid>`. A base is refused when the project contains it, when a run directory below
 * it would be longer than `NATIVE_RUN_DIRECTORY_MAX_BYTES`, or when its per-user root is not a
 * directory that only the effective user can use, when a process could not run a program that it
 * wrote there, or when a process below it would load modules from a directory above. Nothing else
 * stays here, so a caller can learn that no base is usable before it reserves an attempt.
 */
export async function locateNativeRunRoot(
  projectRoot: string,
  bases: readonly string[] = nativeRunDirectoryBases(),
): Promise<string> {
  const user = process.geteuid?.()
  if (user === undefined) throw new NativeRunDirectoryError()
  const readFromAbove = new Set<string>()
  const full = new Set<string>()
  for (const base of bases) {
    const root = await usableRunRoot(projectRoot, base, `goppi-${user}`, full)
    if (root === undefined) continue
    const found = await filesReadFromAbove(root, READ_ABOVE_A_RUN)
    if (found.length === 0) return root
    for (const path of found) readFromAbove.add(path)
  }
  throw new NativeRunDirectoryError([...readFromAbove], [...full])
}

/**
 * The entries of these names in `directory` and in each directory above it. A JavaScript runtime
 * takes code from them, or the rules to read code. Every user of the computer can make them in
 * `/tmp`, and an evaluated process can make them beside its run directory, for the next run. Their
 * owner does not matter: none of them is part of the harness. One that is made after this look is
 * not seen.
 */
export async function filesReadFromAbove(
  directory: string,
  names: readonly string[],
): Promise<readonly string[]> {
  const found: string[] = []
  for (let at = directory; ; at = dirname(at)) {
    for (const name of names) if (!(await isGone(join(at, name)))) found.push(join(at, name))
    if (dirname(at) === at) return found
  }
}

async function usableRunRoot(
  projectRoot: string,
  base: string,
  name: string,
  full: Set<string>,
): Promise<string | undefined> {
  try {
    const root = join(await realpath(base), name)
    const longest = join(root, "0".repeat(NATIVE_RUN_DIRECTORY_NAME_LENGTH), "w")
    if (Buffer.byteLength(longest) > NATIVE_RUN_DIRECTORY_MAX_BYTES) return undefined
    if (!(await standsOutsideProject(projectRoot, dirname(root)))) return undefined
    await prepareUnlistedDirectory(root)
    return (await permitsExecution(root, full)) ? root : undefined
  } catch (cause) {
    if (isNoSpace(cause)) full.add(base)
    // A base that is missing, unwritable or held by another user is one that cannot be used.
    if (cause instanceof Error) return undefined
    throw cause
  }
}

/**
 * Whether files can be written and executed below the directory. A full disk refuses the bytes, and
 * its base is then added to `full`.
 * Linux refuses X_OK for a regular file on a file system that is mounted `noexec`, whatever the
 * mode of the file (access(2), EACCES).
 */
export async function permitsExecution(
  directory: string,
  full: Set<string> = new Set(),
): Promise<boolean> {
  const probe = join(directory, `probe-${randomUUID()}`)
  const handle = await openExclusiveFile(probe)
  try {
    await handle.writeFile(Buffer.alloc(4096))
    await handle.chmod(0o700)
    await access(probe, constants.X_OK)
    return true
  } catch (cause) {
    if (isNoSpace(cause)) full.add(dirname(directory))
    if (cause instanceof Error) return false
    throw cause
  } finally {
    await handle.close()
    await unlink(probe)
  }
}

/** Makes a directory that cannot be listed, or takes the one that is there and closes its list. */
export async function prepareUnlistedDirectory(root: string): Promise<void> {
  try {
    await mkdir(root, { mode: UNLISTED_DIRECTORY_MODE })
  } catch (cause) {
    if (!isExisting(cause)) throw cause
  }
  await verifyUnlistedDirectory(root)
  // The user can open the mode to look at the directory.
  if (((await lstat(root)).mode & 0o777) !== UNLISTED_DIRECTORY_MODE)
    await chmod(root, UNLISTED_DIRECTORY_MODE)
}

/**
 * Refuses an unlisted directory that is a link, that another user owns or that another user can use.
 * The directory cannot be opened for reading, so its path is examined and not a handle. Only the
 * owner can replace an entry of a directory with the sticky bit, such as `/tmp`.
 */
export async function verifyUnlistedDirectory(root: string): Promise<void> {
  const entry = await lstat(root)
  const mode = entry.mode & 0o777
  if (
    !entry.isDirectory() ||
    entry.uid !== process.geteuid?.() ||
    (mode !== UNLISTED_DIRECTORY_MODE && mode !== PRIVATE_DIRECTORY_MODE) ||
    (await realpath(root)) !== root
  )
    throw new TypeError("NATIVE_USER_ROOT_INVALID")
}

/**
 * Whether no directory from `directory` up to the file system root is the project. Directories are
 * compared by identity, so another name of the project root, such as a macOS firmlink alias that
 * realpath(3) leaves distinct, is still the project.
 */
export async function standsOutsideProject(
  projectRoot: string,
  directory: string,
): Promise<boolean> {
  const project = await stat(projectRoot, { bigint: true })
  for (let ancestor = directory; ; ancestor = dirname(ancestor)) {
    const entry = await stat(ancestor, { bigint: true })
    if (entry.dev === project.dev && entry.ino === project.ino) return false
    if (dirname(ancestor) === ancestor) return true
  }
}

function describeRunDirectory(root: string): NativeRunDirectory {
  return Object.freeze({
    root,
    work: join(root, "w"),
    home: join(root, "h"),
    tmp: join(root, "t"),
    snapshot: join(root, "s"),
  })
}

export type PackageType = "module" | "commonjs"

/**
 * The `type` of the package.json that applied to the files of a run while they were in the project:
 * the nearest one above `.goppi`. A file that cannot be read gives none.
 */
export async function projectPackageType(projectRoot: string): Promise<PackageType | undefined> {
  for (let at = projectRoot; ; at = dirname(at)) {
    const path = join(at, PACKAGE_FILE)
    try {
      const entry = await stat(path)
      if (!entry.isFile() || entry.size > PACKAGE_FILE_MAX_BYTES) return undefined
      const parsed: unknown = JSON.parse(await readFile(path, "utf8"))
      const type =
        typeof parsed === "object" && parsed !== null && "type" in parsed ? parsed.type : undefined
      return type === "module" || type === "commonjs" ? type : undefined
    } catch (cause) {
      if (!isMissing(cause)) return undefined
    }
    if (dirname(at) === at) return undefined
  }
}

/**
 * Creates the fresh run directory of one reserved attempt. A directory of that name that already
 * exists is never reused: it belongs to an attempt this caller did not start.
 */
export async function createNativeRunDirectory(
  store: Pick<NativeAttemptStore, "runDirectoryName">,
  runRoot: string,
  attemptId: string,
  packageType?: PackageType,
): Promise<NativeRunDirectory & Readonly<{ owned: OwnedNativeRunDirectory }>> {
  await verifyUnlistedDirectory(runRoot)
  const run = describeRunDirectory(join(runRoot, store.runDirectoryName(attemptId)))
  await mkdir(run.root, { mode: PRIVATE_DIRECTORY_MODE })
  try {
    const identity = await verifyPrivateDirectory(run.root, "native-run-directory")
    const owner = await openExclusiveFile(join(run.root, OWNER_FILE))
    try {
      await owner.writeFile(
        `${canonicalJson({ schema: "goppi.native_run_directory.v1", attempt_id: attemptId })}\n`,
      )
    } finally {
      await owner.close()
    }
    const packageFile = await openExclusiveFile(join(run.root, PACKAGE_FILE))
    try {
      // The name, the paths and the rest of the project's file would tell the process about it.
      await packageFile.writeFile(
        `${canonicalJson(packageType === undefined ? {} : { type: packageType })}\n`,
      )
    } finally {
      await packageFile.close()
    }
    for (const directory of [run.work, run.home, run.tmp, run.snapshot]) {
      await mkdir(directory, { mode: PRIVATE_DIRECTORY_MODE })
      await verifyPrivateDirectory(directory, "native-run-directory")
    }
    return Object.freeze({ ...run, owned: { directory: run.root, attemptId, identity } })
  } catch (cause) {
    // This call made the directory and nothing runs in it. Without its owner file, which a full
    // disk can prevent, no later run could recognize it.
    await rm(run.root, { recursive: true, force: true })
    throw cause
  }
}

/**
 * Removes one run directory after its run. It needs no project: the project can be moved or
 * removed while a process runs. The directory is removed only when all of this holds; if not, this
 * throws and removes nothing.
 *
 * 1. The path is `goppi-<uid>/<16 hexadecimal digits>`, and `goppi-<uid>` is a directory, not a
 *    link, that only the effective user can use.
 * 2. The entry is the directory, by device and inode, that Goppi made for the attempt. So a link
 *    or another directory in its place stays.
 * 3. Its owner file is a small regular file, not a link, that names the attempt. An inode number
 *    can be used again after its directory is gone; the owner file tells the two apart.
 *
 * A directory that is already gone is removed. A later run can remove the directory of a dead
 * Goppi process while the supervisor of that run removes it too. The call that meets the work of
 * the other looks again, with all checks, before it reports a failure.
 */
export async function removeNativeRunDirectory(owned: OwnedNativeRunDirectory): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await removeOwnedDirectory(owned)
      return
    } catch (cause) {
      if (attempt === REMOVAL_ATTEMPTS) throw cause
      await delay(20)
    }
  }
}

async function removeOwnedDirectory(owned: OwnedNativeRunDirectory): Promise<void> {
  const { directory, attemptId, identity } = owned
  const runRoot = dirname(directory)
  if (
    resolve(directory) !== directory ||
    !namePattern.test(basename(directory)) ||
    basename(runRoot) !== `goppi-${process.geteuid?.()}`
  )
    throw new TypeError("NATIVE_RUN_DIRECTORY_MISMATCH")
  if (await isGone(directory)) return
  await verifyUnlistedDirectory(runRoot)
  const entry = await lstat(directory, { bigint: true })
  if (
    !entry.isDirectory() ||
    entry.uid !== BigInt(process.geteuid?.() ?? -1) ||
    entry.dev !== identity.dev ||
    entry.ino !== identity.ino
  )
    throw new TypeError("NATIVE_RUN_DIRECTORY_MISMATCH")
  // The process can have closed its own run directory. The owner file cannot be read then.
  const closed = (entry.mode & OWNER_SEARCH) === 0n
  if (closed) await chmod(directory, PRIVATE_DIRECTORY_MODE)
  let recognized = false
  try {
    recognized = (await readOwner(directory)) === attemptId
  } finally {
    if (closed && !recognized) await chmod(directory, Number(entry.mode & 0o7777n))
  }
  if (!recognized) throw new TypeError("NATIVE_RUN_DIRECTORY_MISMATCH")
  // The owner file goes last. A removal that is cut off leaves a directory that a later run can
  // still recognize.
  await chmod(directory, PRIVATE_DIRECTORY_MODE)
  for (const name of await readdir(directory))
    if (name !== OWNER_FILE) await removeTree(join(directory, name))
  await rm(join(directory, OWNER_FILE), { force: true })
  await rm(directory, { recursive: true, force: true })
}

/**
 * Removes a directory tree. A process can leave directories that its owner cannot change, such as
 * the read-only ones of a Go module cache; their mode is opened first. No link is followed.
 */
async function removeTree(root: string): Promise<void> {
  try {
    await rm(root, { recursive: true, force: true })
    return
  } catch (cause) {
    if (!isRefused(cause)) throw cause
  }
  const directories = [root]
  for (let directory = directories.pop(); directory !== undefined; directory = directories.pop()) {
    if (!(await isOwnDirectory(directory))) continue
    await chmod(directory, PRIVATE_DIRECTORY_MODE)
    for (const name of await readdir(directory)) directories.push(join(directory, name))
  }
  await rm(root, { recursive: true, force: true })
}

function isRefused(cause: unknown): boolean {
  return (
    cause instanceof Error &&
    "code" in cause &&
    (cause.code === "EACCES" || cause.code === "EPERM" || cause.code === "ENOTEMPTY")
  )
}

/**
 * Removes the run directories that dead runs of this project left below `runRoot`. The root is not
 * listed: this project's attempt records give the names to look for, so an entry of another project
 * is not even seen. A directory is removed only when all of this holds; every other entry stays.
 *
 * 1. This project's key gives the recorded attempt the name of the directory.
 * 2. It is a directory of the effective user, not a link (`removeNativeRunDirectory`).
 * 3. Its owner file names the same attempt (`removeNativeRunDirectory`).
 * 4. `isAbandoned` says that the attempt's owner is gone.
 */
export async function removeAbandonedNativeRunDirectories(
  store: Pick<NativeAttemptStore, "runDirectoryName" | "attemptIds">,
  runRoot: string,
  isAbandoned: (attemptId: string) => Promise<boolean>,
): Promise<void> {
  await verifyUnlistedDirectory(runRoot)
  for (const attemptId of await store.attemptIds()) {
    const directory = join(runRoot, store.runDirectoryName(attemptId))
    try {
      if (await isGone(directory)) continue
      const { dev, ino } = await lstat(directory, { bigint: true })
      if (!(await isAbandoned(attemptId))) continue
      await removeNativeRunDirectory({ directory, attemptId, identity: { dev, ino } })
    } catch (cause) {
      // One directory that cannot be judged or removed stays; it does not stop the others.
      if (!(cause instanceof Error)) throw cause
    }
  }
}

async function readOwner(directory: string): Promise<string | undefined> {
  if (!(await isOwnDirectory(directory))) return undefined
  let handle: Awaited<ReturnType<typeof openNonBlockingNoFollow>>
  try {
    handle = await openNonBlockingNoFollow(join(directory, OWNER_FILE))
  } catch (cause) {
    if (isMissing(cause)) return undefined
    throw cause
  }
  try {
    if (!(await handle.stat()).isFile()) return undefined
    const owner = ownerSchema.safeParse(
      parseUtf8Json(await readFileAtMost(handle, OWNER_FILE_MAX_BYTES)),
    )
    return owner.success ? owner.data.attempt_id : undefined
  } finally {
    await handle.close()
  }
}

async function isOwnDirectory(path: string): Promise<boolean> {
  const entry = await lstat(path)
  return entry.isDirectory() && entry.uid === process.geteuid?.()
}

async function isGone(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return false
  } catch (cause) {
    if (isMissing(cause)) return true
    throw cause
  }
}
