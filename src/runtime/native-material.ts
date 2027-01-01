import { createHash } from "node:crypto"
import { type FileHandle, lstat, readFile, readlink, realpath, stat } from "node:fs/promises"
import { basename, dirname, join, relative, resolve, sep } from "node:path"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { openNonBlockingNoFollow } from "../project/file-descriptors.js"
import { isMissing, isSymbolicLinkError } from "../project/private-filesystem.js"
import type { NativeExecutableSource, NativeProcessRequest } from "./native-contracts.js"
import {
  type ByteSource,
  inspectNativeLinkage,
  readELFLoadCommands,
  readMachOLoadCommands,
} from "./native-linkage.js"

/**
 * The largest executable goppi takes when the caller names no other limit. Goppi reads the whole
 * file at every start and keeps a private copy outside the project, so a wrong or endless file must
 * stop here. Only the size is limited by it: no step holds the file in memory.
 */
const MAX_EXECUTABLE_BYTES = 256 * 1024 * 1024
const MAX_LIBRARY_CLOSURE_BYTES = 512 * 1024 * 1024
const READ_CHUNK_BYTES = 1024 * 1024
// Apple lists /System, /usr (but /usr/local), /bin and /sbin among the paths System Integrity
// Protection protects ("About System Integrity Protection on your Mac"). Since macOS 10.15 they lie
// on the read-only system volume, except where the writable volumes join it: the mount points under
// /System/Volumes and the firmlinks that /usr/share/firmlinks lists, such as /System/Library/Caches.
const PROTECTED_SYSTEM_ROOTS = ["/bin", "/sbin", "/usr/bin", "/usr/sbin", "/System"] as const
const SYSTEM_VOLUME_MOUNT_POINTS = "/System/Volumes"
const SYSTEM_FIRMLINKS = "/usr/share/firmlinks"
// MAXSYMLINKS in macOS <sys/param.h>.
const MAX_SYMBOLIC_LINKS = 32

export class NativeMaterialError extends Error {
  readonly name = "NativeMaterialError"
  constructor(
    readonly code: string,
    message: string = code,
  ) {
    super(message)
  }
}

/** Identifies which of the two open files failed without changing its I/O error. */
export class NativeSnapshotReadError extends Error {
  constructor(readonly original: unknown) {
    super("NATIVE_SNAPSHOT_READ_FAILED")
  }
}

/** A file that goppi hashed but does not hold. A later copy of it must have the same digest. */
export type NativeFileMaterial = Readonly<{
  sourcePath: string
  digest: string
  sizeBytes: number
}>
export type NativeExecutableMaterial = Readonly<{
  file: NativeFileMaterial
  executionSource: NativeExecutableSource
  contentDigest: string
  libraryClosureDigest?: string
  libraries: readonly NativeLibraryMaterial[]
}>
/** `path` is where the library sits next to the executable's `bin` directory. */
export type NativeLibraryMaterial = NativeFileMaterial & Readonly<{ path: string }>
export type NativeExecutableInspection = Readonly<{
  realPath: string
  contentDigest: string
}>

/** Reads the identity that a plan names for an executable: its real path and its digest. */
export async function inspectNativeExecutable(
  path: string,
  maxBytes: number = MAX_EXECUTABLE_BYTES,
): Promise<NativeExecutableInspection> {
  const captured = await captureNativeExecutable(path, maxBytes)
  const closure = await captureLibraryClosure(captured.realPath)
  return {
    realPath: captured.realPath,
    contentDigest: calculateNativeExecutableClosureDigest(captured.contentDigest, closure),
  }
}

/** Refuses an executable that is not the one the request names, and describes it for a copy. */
export async function readNativeExecutable(
  request: Pick<NativeProcessRequest, "executable">,
  maxBytes: number = MAX_EXECUTABLE_BYTES,
  snapshot?: FileHandle,
): Promise<NativeExecutableMaterial> {
  const captured = await captureNativeExecutable(request.executable.path, maxBytes, true, snapshot)
  const libraries = await captureLibraryClosure(captured.realPath)
  const contentDigest = calculateNativeExecutableClosureDigest(captured.contentDigest, libraries)
  if (contentDigest !== request.executable.content_digest)
    throw new NativeMaterialError("EXECUTABLE_IDENTITY_MISMATCH")
  return {
    file: {
      sourcePath: captured.realPath,
      digest: captured.contentDigest,
      sizeBytes: captured.sizeBytes,
    },
    executionSource: captured.executionSource,
    contentDigest,
    libraries,
    ...(libraries.length === 0 ? {} : { libraryClosureDigest: libraryClosureDigest(libraries) }),
  }
}

function libraryClosureDigest(libraries: readonly NativeLibraryMaterial[]): string {
  return calculateLengthPrefixedSha256([
    "goppi:native-library-closure:v1",
    ...libraries.flatMap((library) => [library.path, library.digest]),
  ])
}

export function calculateNativeExecutableClosureDigest(
  executableDigest: string,
  libraries: readonly NativeLibraryMaterial[],
): string {
  if (libraries.length === 0) return executableDigest
  return calculateLengthPrefixedSha256([
    "goppi:native-executable-closure:v1",
    executableDigest,
    ...libraries.flatMap((library) => [library.path, library.digest]),
  ])
}

/** Follows Mach-O load commands, including absolute libraries that can load relative children. */
async function captureLibraryClosure(
  executablePath: string,
): Promise<readonly NativeLibraryMaterial[]> {
  const executableDirectory = dirname(executablePath)
  const snapshotRoot = dirname(executableDirectory)
  type RunPath = Readonly<{ name: string; loader: string; pinned: boolean }>
  const uniqueRunPaths = (paths: readonly RunPath[]): RunPath[] => {
    const keys = new Set<string>()
    return paths.filter((path) => {
      const key = JSON.stringify([path.name, path.loader, path.pinned])
      if (keys.has(key)) return false
      keys.add(key)
      return true
    })
  }
  const pending: Array<Readonly<{ path: string; inheritedRunPaths: readonly RunPath[] }>> = [
    { path: executablePath, inheritedRunPaths: [] },
  ]
  const seen = new Set<string>()
  const libraries = new Map<string, NativeLibraryMaterial>()
  let totalLibraryBytes = 0
  while (pending.length > 0) {
    if (seen.size > 256) throw new NativeMaterialError("EXECUTABLE_LOCATION_DEPENDENT")
    const current = pending.shift()
    if (current === undefined) break
    const actual = await realpath(current.path)
    const pinned =
      current.path === executablePath ||
      libraries.has(relative(snapshotRoot, current.path).split(sep).join("/"))
    const seenKey = JSON.stringify([actual, pinned, current.inheritedRunPaths])
    if (seen.has(seenKey)) continue
    seen.add(seenKey)
    const commands = await readLoadCommandsFile(actual)
    if (commands === undefined) {
      if (current.path === executablePath) return [] // Scripts use their existing path.
      throw new NativeMaterialError("EXECUTABLE_LOCATION_DEPENDENT")
    }
    const currentPinned = pinned
    const ownRunPaths = commands.runPaths.map((name) => ({
      name,
      loader: current.path,
      pinned: currentPinned,
    }))
    const runPaths = uniqueRunPaths([...ownRunPaths, ...current.inheritedRunPaths])
    const inheritedForChildren =
      commands.format === "elf"
        ? uniqueRunPaths([
            ...current.inheritedRunPaths,
            ...(commands.inheritRunPaths ? ownRunPaths : []),
          ])
        : runPaths
    for (const name of commands.libraries) {
      if (name.startsWith("/usr/lib/") || name.startsWith("/System/")) continue
      const candidates =
        commands.format === "elf" && !name.startsWith("/")
          ? runPaths.map((runPath) => ({
              name: `${runPath.name}/${name}`,
              loader: runPath.loader,
              pinned: runPath.pinned,
            }))
          : name.startsWith("@rpath/")
            ? runPaths.map((runPath) => ({
                name: `${runPath.name}/${name.slice(7)}`,
                loader: runPath.loader,
                pinned: runPath.pinned,
              }))
            : [{ name, loader: current.path, pinned: currentPinned }]
      let selected: string | undefined
      let locationRelative = false
      for (const candidate of candidates) {
        const resolved =
          commands.format === "elf"
            ? expandELFPath(candidate.name, candidate.loader)
            : expandMachPath(candidate.name, candidate.loader, executableDirectory)
        if (resolved === undefined) continue
        try {
          await realpath(resolved.path)
          selected = resolved.path
          locationRelative =
            resolved.locationRelative &&
            (candidate.name.startsWith("@executable_path") || candidate.pinned)
          break
        } catch {
          /* Try the next run path. */
        }
      }
      if (selected === undefined) {
        if (name.startsWith("@")) throw new NativeMaterialError("EXECUTABLE_LOCATION_DEPENDENT")
        continue // dyld may supply an absolute system image from its shared cache.
      }
      if (locationRelative) {
        const path = relative(snapshotRoot, selected).split(sep).join("/")
        if (
          path.startsWith("../") ||
          path === ".." ||
          !/^(?:bin|lib)\/[A-Za-z0-9._/+@-]+$/.test(path)
        )
          throw new NativeMaterialError("EXECUTABLE_LOCATION_DEPENDENT")
        const captured = await captureNativeExecutable(selected, MAX_EXECUTABLE_BYTES, false)
        totalLibraryBytes += captured.sizeBytes
        if (totalLibraryBytes > MAX_LIBRARY_CLOSURE_BYTES)
          throw new NativeMaterialError("EXECUTABLE_LOCATION_DEPENDENT")
        libraries.set(path, {
          path,
          sourcePath: captured.realPath,
          digest: captured.contentDigest,
          sizeBytes: captured.sizeBytes,
        })
      }
      pending.push({ path: selected, inheritedRunPaths: inheritedForChildren })
    }
  }
  return [...libraries.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

function expandELFPath(
  name: string,
  loaderPath: string,
): Readonly<{ path: string; locationRelative: boolean }> | undefined {
  const replaced = name.replace(/\$\{ORIGIN\}|\$ORIGIN/g, dirname(loaderPath))
  return replaced.startsWith("/")
    ? { path: resolve(replaced), locationRelative: replaced !== name }
    : undefined
}

function expandMachPath(
  name: string,
  loaderPath: string,
  executableDirectory: string,
): Readonly<{ path: string; locationRelative: boolean }> | undefined {
  for (const [token, root] of [
    ["@loader_path", dirname(loaderPath)],
    ["@executable_path", executableDirectory],
  ] as const) {
    if (name === token || name.startsWith(`${token}/`))
      return {
        path: resolve(root, name.slice(token.length).replace(/^\//, "")),
        locationRelative: true,
      }
  }
  return name.startsWith("/") ? { path: name, locationRelative: false } : undefined
}

async function readLoadCommands(source: ByteSource) {
  const mach = await readMachOLoadCommands(source)
  if (mach !== undefined) return { ...mach, format: "mach" as const }
  const elf = await readELFLoadCommands(source)
  if (elf !== undefined) return { ...elf, format: "elf" as const }
  const prefix = Buffer.from(await source.read(0, 4)).toString("hex")
  if (prefix === "cafebabe" || prefix === "cafebabf") {
    const inspected = await inspectNativeLinkage(source)
    if (inspected.kind === "self_contained")
      return { libraries: [], runPaths: [], format: "mach" as const }
  }
  if (
    ["feedface", "cefaedfe", "feedfacf", "cffaedfe", "cafebabe", "cafebabf", "7f454c46"].includes(
      prefix,
    )
  )
    throw new NativeMaterialError("EXECUTABLE_LOCATION_DEPENDENT")
  return undefined
}

async function readLoadCommandsFile(path: string) {
  const handle = await openNonBlockingNoFollow(path)
  try {
    const stats = await handle.stat()
    return await readLoadCommands({
      size: stats.size,
      read: async (offset: number, length: number): Promise<Uint8Array> => {
        const buffer = Buffer.alloc(length)
        const { bytesRead } = await handle.read(buffer, 0, length, offset)
        return buffer.subarray(0, bytesRead)
      },
    })
  } finally {
    await handle.close()
  }
}

// Two ordinary reads of identical files can return different short counts. Fill each
// chunk up to EOF so their boundaries depend only on the requested length.
async function readChunk(handle: FileHandle, buffer: Buffer, length: number, position: number) {
  let count = 0
  while (count < length) {
    const { bytesRead } = await handle.read(buffer, count, length - count, position + count)
    if (bytesRead === 0) break
    count += bytesRead
  }
  return count
}

/**
 * The SHA-256 digest of an open file that has exactly `sizeBytes` bytes, or `undefined` when it has
 * fewer or more. It reads one chunk at a time, so a large file does not need more memory.
 */
export async function digestOpenFile(
  handle: FileHandle,
  sizeBytes: number,
  onChunk?: (chunk: Uint8Array) => Promise<void>,
  snapshot?: FileHandle,
): Promise<string | undefined> {
  const hash = createHash("sha256")
  // One byte more than expected shows a file that grew.
  const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, sizeBytes + 1))
  const copy = snapshot && Buffer.allocUnsafe(chunk.length)
  let position = 0
  while (position <= sizeBytes) {
    const length = Math.min(chunk.byteLength, sizeBytes + 1 - position)
    let bytesRead: number
    if (snapshot && copy) {
      // Compare the exact bytes entering SHA-256, including the extra read for growth.
      // Wait for both reads even on error before either descriptor can be closed.
      const [source, cached] = await Promise.allSettled([
        readChunk(handle, chunk, length, position),
        readChunk(snapshot, copy, length, position),
      ])
      if (source.status === "rejected") throw source.reason
      if (cached.status === "rejected") throw new NativeSnapshotReadError(cached.reason)
      bytesRead = source.value
      if (
        bytesRead !== cached.value ||
        !chunk.subarray(0, bytesRead).equals(copy.subarray(0, bytesRead))
      )
        throw new NativeMaterialError("EXECUTABLE_IDENTITY_MISMATCH")
    } else bytesRead = (await handle.read(chunk, 0, length, position)).bytesRead
    if (bytesRead === 0) break
    const bytes = chunk.subarray(0, bytesRead)
    hash.update(bytes)
    await onChunk?.(bytes)
    position += bytesRead
  }
  return position === sizeBytes ? `sha256:${hash.digest("hex")}` : undefined
}

async function captureNativeExecutable(
  path: string,
  maxBytes: number,
  requireExecutable = true,
  snapshot?: FileHandle,
): Promise<
  Readonly<{
    realPath: string
    contentDigest: string
    sizeBytes: number
    executionSource: NativeExecutableSource
  }>
> {
  const realPath = await realpath(path).catch((cause: unknown) => {
    // Linux realpath(3) refuses a file followed by more path, such as a trailing slash, as exec(2)
    // does; macOS realpath(3) resolves it, which the exec resolution check below refuses alike.
    throw isNotDirectory(cause) ? new NativeMaterialError("EXECUTABLE_IDENTITY_MISMATCH") : cause
  })
  const handle = await openNonBlockingNoFollow(realPath)
  try {
    const before = await handle.stat({ bigint: true })
    if (!before.isFile() || (requireExecutable && (before.mode & 0o111n) === 0n))
      throw new NativeMaterialError("EXECUTABLE_IDENTITY_MISMATCH")
    if (before.size > BigInt(maxBytes))
      throw new NativeMaterialError(
        "EXECUTABLE_TOO_LARGE",
        `The file ${basename(realPath)} has ${before.size} bytes. Goppi runs an executable of at most ${maxBytes} bytes here.`,
      )
    const sizeBytes = Number(before.size)
    const contentDigest = await digestOpenFile(handle, sizeBytes, undefined, snapshot)
    if (contentDigest === undefined) throw new NativeMaterialError("EXECUTABLE_IDENTITY_MISMATCH")
    const [after, current, executed] = await Promise.all([
      handle.stat({ bigint: true }),
      lstat(realPath, { bigint: true }),
      // The file exec(2) itself reaches through the requested path, if any.
      stat(path, { bigint: true }).catch((cause: unknown) => {
        if (isNotDirectory(cause) || isMissing(cause) || isSymbolicLinkError(cause)) return null
        throw cause
      }),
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
      executed?.dev !== after.dev ||
      executed.ino !== after.ino
    )
      throw new NativeMaterialError("EXECUTABLE_IDENTITY_MISMATCH")
    const executionSource: NativeExecutableSource =
      process.platform === "darwin" &&
      before.uid === 0n &&
      (before.mode & 0o022n) === 0n &&
      (await resolvesThroughProtectedDirectories(
        path,
        realPath,
        await readProtectedSystemDirectories(SYSTEM_FIRMLINKS),
      ))
        ? "verified_host_system_path"
        : "private_content_snapshot"
    return {
      realPath,
      contentDigest,
      sizeBytes,
      executionSource,
    }
  } finally {
    await handle.close()
  }
}
/**
 * Where a directory stands for an exec resolution: links and files may sit only in protected ones,
 * and an ancestor of a protected one, such as /usr for /usr/bin, may only be passed through.
 */
export type DirectoryProtection = (directory: string) => "protected" | "ancestor" | "unprotected"
/**
 * Whether exec(2) of the requested path, resolved name by name as POSIX.1-2024 XBD 4.16 specifies,
 * passes only through protected directories and their ancestors, so the path itself can run under
 * its own name: each link followed on the way (whose contents continue from its directory, or from
 * / when absolute) and the file reached, which must be the resolved path whose bytes were read, sit
 * in a protected directory. Directories are compared in realpath(3)'s on-disk spelling, because APFS
 * can match a name case-insensitively: /System/volumes and /System/Volumeſ are /System/Volumes. Like
 * the kernel, an empty link and more than MAXSYMLINKS links resolve to nothing (ENOENT, ELOOP).
 */
export async function resolvesThroughProtectedDirectories(
  requested: string,
  realPath: string,
  protection: DirectoryProtection,
): Promise<boolean> {
  const pending = requested.split("/")
  let directory = "/"
  let links = 0
  while (pending.length > 0) {
    const name = pending.shift()
    if (name === undefined || name === "" || name === ".") continue
    if (name === "..") {
      directory = dirname(directory)
      continue
    }
    const path = join(directory, name)
    const entry = await lstat(path)
    if (entry.isSymbolicLink()) {
      links += 1
      if (links > MAX_SYMBOLIC_LINKS || protection(directory) !== "protected") return false
      const contents = await readlink(path)
      if (contents === "") return false
      if (contents.startsWith("/")) directory = "/"
      pending.unshift(...contents.split("/"))
    } else if (entry.isDirectory()) {
      directory = await realpath(path)
      if (protection(directory) === "unprotected") return false
    } else {
      // A file ends the resolution; a name or trailing slash after it cannot resolve.
      return (
        pending.length === 0 &&
        protection(directory) === "protected" &&
        (await realpath(path)) === realPath
      )
    }
  }
  return false
}
/**
 * The protected system directories, read from /usr/share/firmlinks on the sealed system volume. Each
 * line names one firmlink: its absolute path on the system volume, a tab, and the path it joins on
 * the Data volume, relative to that volume's root (`/System/Library/Caches\tSystem/Library/Caches`).
 * Firmlinked trees and the mount points under /System/Volumes belong to writable volumes, so they are
 * left out; a file that cannot be read or does not have this form leaves no directory protected.
 * Directories are compared as realpath(3) spells them, so an existing tree must be written in that
 * spelling, and an absent one only outside the protected roots, where no verdict can depend on it
 * (/AppleInternal and /pkg are absent from customer Macs).
 */
export async function readProtectedSystemDirectories(
  firmlinks: string,
): Promise<DirectoryProtection> {
  let lines: string[]
  try {
    lines = (await readFile(firmlinks, "utf8")).split("\n")
  } catch {
    return () => "unprotected"
  }
  if (lines.at(-1) === "") lines.pop()
  if (lines.length === 0) return () => "unprotected"
  const excluded: string[] = [SYSTEM_VOLUME_MOUNT_POINTS]
  for (const line of lines) {
    const tree = /^(\/[^\t]+)\t[^\t/][^\t]*$/.exec(line)?.[1]
    if (tree === undefined) return () => "unprotected"
    const spelled = await realpath(tree).catch(() => null)
    if (
      spelled === null
        ? PROTECTED_SYSTEM_ROOTS.some((root) => isWithin(tree, root))
        : spelled !== tree
    )
      return () => "unprotected"
    excluded.push(tree)
  }
  return (directory) => {
    if (excluded.some((tree) => isWithin(directory, tree))) return "unprotected"
    if (PROTECTED_SYSTEM_ROOTS.some((root) => isWithin(directory, root))) return "protected"
    return PROTECTED_SYSTEM_ROOTS.some((root) => isWithin(root, directory))
      ? "ancestor"
      : "unprotected"
  }
}
function isWithin(path: string, directory: string): boolean {
  return path === directory || path.startsWith(`${directory}/`)
}
function isNotDirectory(cause: unknown): boolean {
  return cause instanceof Error && "code" in cause && cause.code === "ENOTDIR"
}
