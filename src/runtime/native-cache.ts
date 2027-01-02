import { randomUUID } from "node:crypto"
import { constants, type Dirent } from "node:fs"
import {
  type FileHandle,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { z } from "zod"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../contracts/common.js"
import { openNonBlockingNoFollow } from "../project/file-descriptors.js"
import {
  isExisting,
  isMissing,
  PRIVATE_DIRECTORY_MODE,
  verifyPrivateDirectory,
} from "../project/private-filesystem.js"
import { isNoSpace } from "./native-full-place.js"
import {
  calculateNativeExecutableClosureDigest,
  digestOpenFile,
  type NativeExecutableMaterial,
  type NativeFileMaterial,
  type NativeLibraryMaterial,
  NativeMaterialError,
  NativeSnapshotReadError,
  readNativeExecutable,
} from "./native-material.js"
import {
  filesReadFromAbove,
  locateNativeRunRoot,
  NativeRunDirectoryError,
  permitsExecution,
  prepareUnlistedDirectory,
  READ_ABOVE_AN_EXECUTABLE,
  standsOutsideProject,
  verifyUnlistedDirectory,
} from "./native-run-directory.js"

/**
 * The name a snapshot runs under, which multi-call executables read to pick their function: one
 * POSIX.1-2024 filename (XBD 3.146), 1 to {NAME_MAX} bytes of well-formed UTF-8 without <slash>
 * or <NUL>, and neither dot nor dot-dot, which name directories. POSIX counts NAME_MAX in bytes:
 * Linux file systems take 255 bytes, and APFS 255 UTF-8 characters, which 255 bytes always fit.
 */
const executableNameSchema = z
  .string()
  .refine(
    (name) =>
      name.isWellFormed() &&
      name.length > 0 &&
      Buffer.byteLength(name, "utf8") <= 255 &&
      name !== "." &&
      name !== ".." &&
      !name.includes("/") &&
      !name.includes("\0"),
  )
const librarySchema = z
  .object({
    path: z.string().regex(/^(?:bin|lib)\/[A-Za-z0-9._/+@-]+$/),
    digest: DigestSchema,
    size_bytes: z
      .number()
      .int()
      .positive()
      .max(256 * 1024 * 1024),
  })
  .strict()
  .refine((value) =>
    value.path.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
  )
/**
 * The most copies of one snapshot that are examined. A new copy is needed only while an older one
 * has lost some of its files and still holds the others, which lasts until the system removes the
 * others too.
 */
const SNAPSHOT_COPIES = 8

/**
 * Where the directory of the user's snapshots may stand, best first. A `TMPDIR` of the caller is
 * their choice. `/var/tmp` keeps its files over a restart (FHS 3.0, 5.15), so it is on a disk
 * where `/tmp` can be held in memory: one copy of a CLI can have several hundred megabytes.
 */
export function nativeExecutableBases(): readonly string[] {
  const chosen = ["TMPDIR", "TMP", "TEMP"].some((name) => (process.env[name] ?? "") !== "")
  return [...(chosen ? [tmpdir()] : []), "/var/tmp", "/tmp"]
}

/** Below the directory of the snapshots: those that can hold grading code. It cannot be listed. */
const UNLISTED_SNAPSHOTS = "verifiers"

/**
 * Returns the path of a snapshot of the executable in the first base that can hold and run it:
 * `<base>/goppi-<uid>-executables`. The next base is used when one is in the project, is not
 * writable, is full, does not permit execution, or has an entry of that name that is not a private
 * directory of the user. A snapshot that is there with other bytes is refused, not avoided.
 *
 * A snapshot stays after its run, and a process can climb from its own executable and list what it
 * passes. So an executable that can hold grading code, such as a verifier script, is `unlisted`: it
 * stands in a directory whose names cannot be listed, below a name that only its bytes give.
 */
export async function placeNativeExecutable(
  projectRoot: string,
  input: NativeExecutableSnapshotInput & Readonly<{ unlisted?: boolean }>,
  bases: readonly string[] = nativeExecutableBases(),
): Promise<string> {
  const selected = await withSnapshotPlace(projectRoot, input.unlisted, bases, async (place) => ({
    executable: await cacheNativeExecutable(place, input),
  }))
  return selected.executable
}

// Another snapshot base cannot fix a source read. Preserve the original error for
// the executor, just as when it reads the source before placing a new snapshot.
class SourceReadFailure extends Error {
  constructor(readonly original: Error) {
    super("SOURCE_READ_FAILED")
  }
}

async function withSnapshotPlace<T extends { executable: string } | undefined>(
  projectRoot: string,
  unlisted: boolean | undefined,
  bases: readonly string[],
  select: (place: string) => Promise<T>,
  beforeFallback?: () => Promise<void>,
): Promise<T> {
  const readFromAbove = new Set<string>()
  const full = new Set<string>()
  for (const base of bases) {
    try {
      const root = await usableSnapshotRoot(projectRoot, base, full)
      if (root === undefined) continue
      let place = root
      if (unlisted === true) {
        place = join(root, UNLISTED_SNAPSHOTS)
        await prepareUnlistedDirectory(place)
      }
      // An executable can be a script. The look before the copy saves a copy that is not used; an
      // evaluated process can also have written beside an executable that is already there.
      let found = await filesReadFromAbove(place, READ_ABOVE_AN_EXECUTABLE)
      if (found.length === 0) {
        const selected = await select(place)
        if (selected === undefined) return selected
        found = await filesReadFromAbove(dirname(selected.executable), READ_ABOVE_AN_EXECUTABLE)
        if (found.length === 0) return selected
      }
      for (const path of found) readFromAbove.add(path)
    } catch (cause) {
      if (cause instanceof SourceReadFailure) throw cause.original
      if (cause instanceof NativeMaterialError || !(cause instanceof Error)) throw cause
      if (isNoSpace(cause)) full.add(base)
      // A failed snapshot read can interrupt source verification. Finish it outside
      // the placement try block so its errors cannot be mistaken for a bad base.
      await beforeFallback?.()
    }
  }
  // There may have been no usable base at which to call select at all.
  await beforeFallback?.()
  throw new NativeRunDirectoryError([...readFromAbove], [...full])
}

function snapshotDirectory(parent: string, digest: string, name: string): string {
  const key = calculateLengthPrefixedSha256(["goppi:native-executable-snapshot:v1", digest, name])
  return join(parent, key.slice("sha256:".length))
}

/**
 * For a repeated single-file launch, check the source and the first snapshot together.
 * No earlier check vouches for either file. Leave creation, recovery of incomplete copies
 * and library closures to the ordinary path.
 */
export async function reuseNativeExecutable(
  projectRoot: string,
  request: Parameters<typeof readNativeExecutable>[0],
  maxBytes: number | undefined,
  unlisted: boolean,
  bases: readonly string[] = nativeExecutableBases(),
): Promise<Readonly<{ executable: string; material: NativeExecutableMaterial }> | undefined> {
  const name = executableNameSchema.parse(basename(request.executable.path))
  const digest = DigestSchema.parse(request.executable.content_digest)
  let verified: NativeExecutableMaterial | undefined
  const readSource = async (snapshot?: FileHandle) => {
    try {
      const current = await readNativeExecutable(request, maxBytes, snapshot)
      if (
        current.executionSource !== "private_content_snapshot" ||
        current.libraries.length !== 0 ||
        current.file.digest !== digest
      )
        throw new NativeMaterialError("EXECUTABLE_IDENTITY_MISMATCH")
      verified = current
      return current
    } catch (cause) {
      if (cause instanceof NativeSnapshotReadError) throw cause.original
      if (
        snapshot === undefined ||
        cause instanceof NativeMaterialError ||
        !(cause instanceof Error)
      )
        throw cause
      throw new SourceReadFailure(cause)
    }
  }
  const select = async (place: string) => {
    // After a failed placement use the source verified for this launch, just as
    // the ordinary path does when trying a later base.
    if (verified) {
      const executable = await cacheNativeExecutable(place, { digest, name, material: verified })
      return { executable, material: verified }
    }
    const snapshots = snapshotDirectory(place, digest, name)
    const snapshot = join(snapshots, "0")
    if (await isAbsent(snapshots)) return undefined
    await verifyUnlistedDirectory(place)
    await verifyPrivateDirectory(snapshots, "native-executable-cache")
    if (await isAbsent(snapshot)) return undefined
    await verifyPrivateDirectory(snapshot, "native-executable-cache")
    const executable = join(snapshot, "bin", name)
    if (await isAbsent(executable)) return undefined
    const material = await validateCachedBytes(executable, async (handle, size) => {
      const current = await readSource(handle)
      if (BigInt(current.file.sizeBytes) !== size)
        throw new NativeMaterialError("EXECUTABLE_IDENTITY_MISMATCH")
      return current
    })
    return { executable, material }
  }
  return withSnapshotPlace(projectRoot, unlisted, bases, select, async () => {
    if (!verified) await readSource()
  })
}

/**
 * Refuses with `RUN_DIRECTORY_UNAVAILABLE` when no native process can start now. A command that
 * uses up a grant or an intent before its first process asks this first, so that the same command
 * works after the user made a place. It does not know how large a copy will be.
 */
export async function assertNativeRunPlaces(
  projectRoot: string,
  bases: readonly string[] = nativeExecutableBases(),
): Promise<void> {
  await locateNativeRunRoot(projectRoot)
  const readFromAbove = new Set<string>()
  const full = new Set<string>()
  for (const base of bases) {
    try {
      const root = await usableSnapshotRoot(projectRoot, base, full)
      if (root === undefined) continue
      const found = await filesReadFromAbove(root, READ_ABOVE_AN_EXECUTABLE)
      if (found.length === 0) return
      for (const path of found) readFromAbove.add(path)
    } catch (cause) {
      if (!(cause instanceof Error)) throw cause
      if (isNoSpace(cause)) full.add(base)
    }
  }
  throw new NativeRunDirectoryError([...readFromAbove], [...full])
}

async function usableSnapshotRoot(
  projectRoot: string,
  base: string,
  full: Set<string>,
): Promise<string | undefined> {
  const root = join(await realpath(base), `goppi-${process.geteuid?.()}-executables`)
  if (!(await standsOutsideProject(projectRoot, dirname(root)))) return undefined
  await ensurePrivateDirectory(root)
  return (await permitsExecution(root, full)) ? root : undefined
}

type NativeExecutableSnapshotInput = Readonly<{
  digest: string
  name: string
  material: NativeExecutableMaterial
}>

/**
 * Returns a private snapshot of the bytes whose last path component is the requested name.
 *
 * The snapshot stands below `directory`, a private directory of the user outside every project,
 * so the path the process runs from does not name a project. Every run of the user that names the
 * same bytes and name uses the same files: macOS examines each new executable file once before it
 * runs, which takes seconds for a large file.
 *
 * A snapshot appears whole, by one rename(2) of a directory, and is never changed afterwards.
 * `directory` can be a temporary directory, from which the system removes old files. A snapshot
 * that lost a file is not run and not repaired: the next copy is used. A file that is present but
 * differs from the expected bytes, owner, mode or link count is refused.
 */
export async function cacheNativeExecutable(
  directory: string,
  input: NativeExecutableSnapshotInput,
): Promise<string> {
  const digest = DigestSchema.parse(input.digest)
  const parsedName = executableNameSchema.safeParse(input.name)
  if (!parsedName.success) throw new NativeMaterialError("INVALID_REQUEST")
  const name = parsedName.data
  const { file, libraries } = input.material
  if (libraries.reduce((size, library) => size + library.sizeBytes, 0) > 512 * 1024 * 1024)
    throw new NativeMaterialError("INVALID_REQUEST")
  if (
    libraries.some(
      (library, index) =>
        !librarySchema.safeParse({
          path: library.path,
          digest: library.digest,
          size_bytes: library.sizeBytes,
        }).success ||
        (index > 0 && library.path <= (libraries[index - 1]?.path ?? "")) ||
        library.path === `bin/${name}`,
    )
  )
    throw new NativeMaterialError("INVALID_REQUEST")
  if (
    calculateNativeExecutableClosureDigest(file.digest, libraries) !== digest ||
    input.material.contentDigest !== digest
  )
    throw new NativeMaterialError("EXECUTABLE_IDENTITY_MISMATCH")
  // The executable is the only entry of `bin` unless a library is pinned there, and each copy has
  // its own directory, so no requested name can meet a file that this cache keeps for itself.
  const files: readonly NativeLibraryMaterial[] = [{ ...file, path: `bin/${name}` }, ...libraries]
  // One fixed-length key per (digest, name). The digest covers the pinned libraries.
  const parent = await realpath(directory)
  await verifyUnlistedDirectory(parent)
  const snapshots = snapshotDirectory(parent, digest, name)
  await ensurePrivateDirectory(snapshots)
  for (let copy = 0; copy < SNAPSHOT_COPIES; copy += 1) {
    const snapshot = join(snapshots, String(copy))
    let state = await inspectSnapshot(snapshot, files)
    if (state === "incomplete") {
      // Only empty directories are removed. A file that is left stays for the system to remove.
      await removeEmptyDirectories(snapshot)
      state = (await isAbsent(snapshot)) ? "absent" : "incomplete"
    }
    if (state === "absent") {
      await publishSnapshot(snapshots, snapshot, files)
      state = await inspectSnapshot(snapshot, files)
    }
    if (state === "complete") return join(snapshot, "bin", name)
  }
  throw new NativeMaterialError("EXECUTABLE_IDENTITY_MISMATCH")
}

async function ensurePrivateDirectory(path: string): Promise<void> {
  try {
    await mkdir(path, { mode: PRIVATE_DIRECTORY_MODE })
  } catch (cause) {
    if (!isExisting(cause)) throw cause
  }
  await verifyPrivateDirectory(path, "native-executable-cache")
}

/**
 * Whether the directory holds every file of the snapshot. A directory with a file that is not the
 * expected one is an error, not a state: nothing here replaces or removes such a file.
 */
async function inspectSnapshot(
  snapshot: string,
  files: readonly NativeLibraryMaterial[],
): Promise<"absent" | "incomplete" | "complete"> {
  if (await isAbsent(snapshot)) return "absent"
  await verifyPrivateDirectory(snapshot, "native-executable-cache")
  for (const file of files) if (await isAbsent(join(snapshot, file.path))) return "incomplete"
  for (const file of files) {
    const target = join(snapshot, file.path)
    await validateCachedBytes(target, async (handle, size) => {
      if (
        size !== BigInt(file.sizeBytes) ||
        (await digestOpenFile(handle, file.sizeBytes)) !== file.digest
      )
        throw new NativeMaterialError("EXECUTABLE_IDENTITY_MISMATCH")
    })
  }
  return "complete"
}

/**
 * Writes the files in a directory of a new name and gives it the name of the snapshot. A snapshot
 * that another caller published first stays: rename(2) does not replace a directory with entries.
 */
async function publishSnapshot(
  snapshots: string,
  snapshot: string,
  files: readonly NativeLibraryMaterial[],
): Promise<void> {
  const staging = join(snapshots, `new-${randomUUID()}`)
  await mkdir(staging, { mode: PRIVATE_DIRECTORY_MODE })
  try {
    for (const file of files) {
      const target = join(staging, file.path)
      await mkdir(dirname(target), { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
      const handle = await open(
        target,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o700,
      )
      try {
        await copyVerifiedFile(file, handle)
        await handle.chmod(0o500)
        await handle.sync()
      } finally {
        await handle.close()
      }
    }
    await rename(staging, snapshot)
  } catch (cause) {
    await rm(staging, { recursive: true, force: true })
    if (!isNotEmpty(cause)) throw cause
  }
}

/**
 * Hashes the bytes that it copies, so a source that changed after the first check is refused. The
 * same holds for a source that cannot be read any more. An error of the target is thrown as it is:
 * it means that this place cannot hold the copy, and another one may.
 */
async function copyVerifiedFile(file: NativeFileMaterial, target: FileHandle): Promise<void> {
  let targetError: unknown
  const digest = await digestOfSource(file, async (chunk) => {
    try {
      await target.appendFile(chunk)
    } catch (cause) {
      targetError = cause
      throw cause
    }
  }).catch((cause: unknown) => {
    if (cause === targetError || !(cause instanceof Error)) throw cause
    return undefined
  })
  if (digest !== file.digest) throw new NativeMaterialError("EXECUTABLE_IDENTITY_MISMATCH")
}

async function digestOfSource(
  file: NativeFileMaterial,
  onChunk: (chunk: Uint8Array) => Promise<void>,
): Promise<string | undefined> {
  const source = await openNonBlockingNoFollow(file.sourcePath)
  try {
    if (!(await source.stat()).isFile()) return undefined
    return await digestOpenFile(source, file.sizeBytes, onChunk)
  } finally {
    await source.close()
  }
}

/** Removes the directories of a tree that hold nothing. Each rmdir(2) fails on a directory in use. */
async function removeEmptyDirectories(directory: string): Promise<void> {
  let entries: Dirent[]
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch (cause) {
    if (isMissing(cause)) return
    throw cause
  }
  for (const entry of entries)
    if (entry.isDirectory()) await removeEmptyDirectories(join(directory, entry.name))
  try {
    await rmdir(directory)
  } catch (cause) {
    if (!isMissing(cause) && !isNotEmpty(cause)) throw cause
  }
}

async function validateCachedBytes<T>(
  executable: string,
  verify: (handle: FileHandle, size: bigint) => Promise<T>,
): Promise<T> {
  const directory = dirname(executable)
  await verifyPrivateDirectory(directory, "native-executable-cache")
  if ((await lstat(executable)).isSymbolicLink() || (await realpath(executable)) !== executable)
    throw new NativeMaterialError("EXECUTABLE_IDENTITY_MISMATCH")
  const handle = await openNonBlockingNoFollow(executable)
  try {
    const before = await handle.stat({ bigint: true })
    const uid = BigInt(process.geteuid?.() ?? process.getuid?.() ?? -1)
    if (
      !before.isFile() ||
      before.nlink !== 1n ||
      before.uid !== uid ||
      (before.mode & 0o777n) !== 0o500n
    )
      throw new NativeMaterialError("EXECUTABLE_IDENTITY_MISMATCH")
    const result = await verify(handle, before.size)
    const [after, current] = await Promise.all([
      handle.stat({ bigint: true }),
      lstat(executable, { bigint: true }),
    ])
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs ||
      after.ctimeNs !== current.ctimeNs ||
      after.dev !== current.dev ||
      after.ino !== current.ino ||
      current.isSymbolicLink() ||
      current.nlink !== 1n ||
      current.uid !== uid ||
      (current.mode & 0o777n) !== 0o500n
    )
      throw new NativeMaterialError("EXECUTABLE_IDENTITY_MISMATCH")
    await verifyPrivateDirectory(directory, "native-executable-cache")
    return result
  } finally {
    await handle.close()
  }
}

async function isAbsent(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return false
  } catch (cause) {
    if (isMissing(cause)) return true
    throw cause
  }
}

/** rename(2) and rmdir(2) report a directory that has entries as ENOTEMPTY or as EEXIST. */
function isNotEmpty(cause: unknown): boolean {
  return (
    cause instanceof Error &&
    "code" in cause &&
    (cause.code === "ENOTEMPTY" || cause.code === "EEXIST")
  )
}
