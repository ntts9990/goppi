import { createHash } from "node:crypto"
import { lstat, readFile, readlink, realpath, stat } from "node:fs/promises"
import { dirname, join } from "node:path"
import { ensurePrivateProjectDirectory, resolveProjectArtifactPath } from "../project/artifacts.js"
import { openNonBlockingNoFollow } from "../project/file-descriptors.js"
import { isMissing, isSymbolicLinkError } from "../project/private-filesystem.js"
import type { NativeExecutableSource, NativeProcessRequest } from "./native-contracts.js"

const MAX_EXECUTABLE_BYTES = 256 * 1024 * 1024
const READ_CHUNK_BYTES = 64 * 1024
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
  constructor(readonly code: string) {
    super(code)
  }
}
export type NativeExecutableMaterial = Readonly<{
  bytes: Uint8Array
  executionSource: NativeExecutableSource
}>
export type NativeExecutableInspection = Readonly<{
  realPath: string
  contentDigest: string
}>

/** Captures a verified executable identity without retaining the executable bytes in memory. */
export async function inspectNativeExecutable(path: string): Promise<NativeExecutableInspection> {
  const captured = await captureNativeExecutable(path, false)
  return {
    realPath: captured.realPath,
    contentDigest: captured.contentDigest,
  }
}

export async function readNativeExecutable(
  request: Pick<NativeProcessRequest, "executable">,
): Promise<NativeExecutableMaterial> {
  const captured = await captureNativeExecutable(request.executable.path, true)
  if (captured.contentDigest !== request.executable.content_digest)
    throw new NativeMaterialError("EXECUTABLE_IDENTITY_MISMATCH")
  if (captured.bytes === undefined) throw new Error("native executable bytes were not retained")
  return { bytes: captured.bytes, executionSource: captured.executionSource }
}

async function captureNativeExecutable(
  path: string,
  retainBytes: boolean,
): Promise<
  Readonly<{
    realPath: string
    contentDigest: string
    executionSource: NativeExecutableSource
    bytes: Uint8Array | undefined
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
    if (
      !before.isFile() ||
      before.size > BigInt(MAX_EXECUTABLE_BYTES) ||
      (before.mode & 0o111n) === 0n
    )
      throw new NativeMaterialError("EXECUTABLE_IDENTITY_MISMATCH")
    const hash = createHash("sha256")
    const expectedBytes = Number(before.size)
    const retained = retainBytes ? Buffer.allocUnsafe(expectedBytes) : undefined
    let totalBytes = 0
    while (totalBytes < expectedBytes) {
      const length = Math.min(READ_CHUNK_BYTES, expectedBytes - totalBytes)
      const buffer =
        retained?.subarray(totalBytes, totalBytes + length) ?? Buffer.allocUnsafe(length)
      const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, null)
      if (bytesRead === 0) break
      totalBytes += bytesRead
      hash.update(buffer.subarray(0, bytesRead))
    }
    if (totalBytes !== expectedBytes) throw new NativeMaterialError("EXECUTABLE_IDENTITY_MISMATCH")
    const overflow = Buffer.allocUnsafe(1)
    if ((await handle.read(overflow, 0, 1, null)).bytesRead !== 0)
      throw new NativeMaterialError("EXECUTABLE_IDENTITY_MISMATCH")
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
      contentDigest: `sha256:${hash.digest("hex")}`,
      executionSource,
      bytes: retained?.subarray(0, totalBytes),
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
export async function prepareNativeOwnedDirectories(
  root: string,
  attemptId: string,
): Promise<Readonly<{ home: string; tmp: string; work: string }>> {
  const relative = `.goppi/native-attempts/${attemptId}`
  for (const leaf of ["home", "tmp", "work"])
    await ensurePrivateProjectDirectory(root, `${relative}/${leaf}`)
  return {
    work: await resolveProjectArtifactPath(root, `${relative}/work`),
    home: await resolveProjectArtifactPath(root, `${relative}/home`),
    tmp: await resolveProjectArtifactPath(root, `${relative}/tmp`),
  }
}
