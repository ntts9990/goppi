import { createHash } from "node:crypto"
import { type BigIntStats, constants } from "node:fs"
import { type FileHandle, lstat, open, realpath } from "node:fs/promises"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { calculateCapturedDecodedStringIdentity } from "../content-addressing/decoded-string-identity.js"
import { createExactUtf8Decoder } from "../content-addressing/exact-utf8.js"
import { FileReadLimitError, openNonBlockingNoFollow, readFileAtMost } from "./file-descriptors.js"
import { canonicalProjectRoot } from "./private-filesystem.js"

const ALLOWED_FILE_MODES = new Set([0o600n, 0o644n])
const MAX_SOURCE_CAPTURE_BYTES = 64 * 1024 * 1024
const MAX_SOURCE_PATH_BYTES = 4096
const MAX_SOURCE_PATH_SEGMENTS = 64
const MAX_SOURCE_PATH_SEGMENT_BYTES = 255

export type SourceCaptureErrorCode =
  | "SOURCE_CAPTURE_PLATFORM_UNSUPPORTED"
  | "SOURCE_CAPTURE_LIMIT_INVALID"
  | "SOURCE_CAPTURE_PATH_INVALID"
  | "SOURCE_CAPTURE_FILE_INVALID"
  | "SOURCE_CAPTURE_TOO_LARGE"
  | "SOURCE_CAPTURE_UTF8_INVALID"
  | "SOURCE_CAPTURE_UNSTABLE"

export class SourceCaptureError extends Error {
  readonly name = "SourceCaptureError"

  constructor(
    readonly code: SourceCaptureErrorCode,
    options?: ErrorOptions,
  ) {
    super(code, options)
  }
}

export type Utf8FinalMessageSourceCapture = Readonly<{
  raw_bytes_base64: string
  text: string
  raw_sha256: string
  decoded_string_identity: string
  decode_profile: "utf8_strict_v1"
}>

type SourceCaptureHooks = Readonly<{
  afterFirstRead?: () => void | Promise<void>
}>

/**
 * Acquires one exact UTF-8 final-message file from inside a project root.
 *
 * This is a read-only boundary. It does not trim, rewrite, chmod, execute, or publish the source.
 * Directory and file handles stay open through the read so their identities can be revalidated.
 */
export async function captureUtf8FinalMessageSource(
  input: Readonly<{ projectRoot: string; sourcePath: string; maxBytes: number }>,
  hooks: SourceCaptureHooks = {},
): Promise<Utf8FinalMessageSourceCapture> {
  const directoryHandles: FileHandle[] = []
  let sourceHandle: FileHandle | undefined
  try {
    assertSupportedPlatform()
    const sourcePath = parseSourcePath(input.sourcePath)
    const maxBytes = parseMaxBytes(input.maxBytes)
    const effectiveUser = process.geteuid?.()
    if (effectiveUser === undefined)
      throw new SourceCaptureError("SOURCE_CAPTURE_PLATFORM_UNSUPPORTED")

    const root = await canonicalProjectRoot(input.projectRoot)
    const target = resolve(root, sourcePath)
    assertContained(root, target)

    const directoryPaths = parentDirectoryPaths(root, sourcePath)
    const directorySnapshots: Array<Readonly<{ path: string; stats: BigIntStats }>> = []
    for (const directoryPath of directoryPaths) {
      const handle = await open(
        directoryPath,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      )
      directoryHandles.push(handle)
      const stats = await handle.stat({ bigint: true })
      const current = await lstat(directoryPath, { bigint: true })
      if (
        !stats.isDirectory() ||
        !sameIdentity(stats, current) ||
        current.isSymbolicLink() ||
        (await realpath(directoryPath)) !== directoryPath
      ) {
        throw new SourceCaptureError("SOURCE_CAPTURE_PATH_INVALID")
      }
      directorySnapshots.push({ path: directoryPath, stats })
    }

    sourceHandle = await openNonBlockingNoFollow(target)
    const before = await sourceHandle.stat({ bigint: true })
    const pathBefore = await lstat(target, { bigint: true })
    assertAdmissibleFile(before, effectiveUser)
    if (!sameStableFile(before, pathBefore) || pathBefore.isSymbolicLink()) {
      throw new SourceCaptureError("SOURCE_CAPTURE_UNSTABLE")
    }
    if ((await realpath(target)) !== target)
      throw new SourceCaptureError("SOURCE_CAPTURE_PATH_INVALID")
    if (before.size > BigInt(maxBytes)) throw new SourceCaptureError("SOURCE_CAPTURE_TOO_LARGE")

    const bytes = await readBounded(sourceHandle, maxBytes)
    if (BigInt(bytes.byteLength) !== before.size)
      throw new SourceCaptureError("SOURCE_CAPTURE_UNSTABLE")
    await hooks.afterFirstRead?.()
    const confirmation = await readBounded(sourceHandle, maxBytes)
    if (!bytes.equals(confirmation)) throw new SourceCaptureError("SOURCE_CAPTURE_UNSTABLE")

    const after = await sourceHandle.stat({ bigint: true })
    const pathAfter = await lstat(target, { bigint: true })
    if (!sameStableFile(before, after) || !sameStableFile(before, pathAfter)) {
      throw new SourceCaptureError("SOURCE_CAPTURE_UNSTABLE")
    }
    if ((await realpath(target)) !== target)
      throw new SourceCaptureError("SOURCE_CAPTURE_PATH_INVALID")
    for (const snapshot of directorySnapshots) {
      const current = await lstat(snapshot.path, { bigint: true })
      if (
        !sameStableDirectory(snapshot.stats, current) ||
        current.isSymbolicLink() ||
        (await realpath(snapshot.path)) !== snapshot.path
      ) {
        throw new SourceCaptureError("SOURCE_CAPTURE_UNSTABLE")
      }
    }

    let text: string
    try {
      text = createExactUtf8Decoder().decode(bytes)
    } catch (cause) {
      throw new SourceCaptureError("SOURCE_CAPTURE_UTF8_INVALID", { cause })
    }
    return Object.freeze({
      raw_bytes_base64: bytes.toString("base64"),
      text,
      raw_sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
      decoded_string_identity: calculateCapturedDecodedStringIdentity(text),
      decode_profile: "utf8_strict_v1",
    })
  } catch (cause) {
    if (cause instanceof SourceCaptureError) throw cause
    if (cause instanceof FileReadLimitError)
      throw new SourceCaptureError("SOURCE_CAPTURE_TOO_LARGE", { cause })
    throw new SourceCaptureError(classifyFailure(cause), { cause })
  } finally {
    await sourceHandle?.close().catch(() => undefined)
    await Promise.all(directoryHandles.map((handle) => handle.close().catch(() => undefined)))
  }
}

function assertSupportedPlatform(): void {
  if (process.platform === "win32")
    throw new SourceCaptureError("SOURCE_CAPTURE_PLATFORM_UNSUPPORTED")
}

function parseSourcePath(input: unknown): string {
  if (typeof input !== "string" || input.length === 0 || input.includes("\0"))
    throw new SourceCaptureError("SOURCE_CAPTURE_PATH_INVALID")
  const utf8Bytes = Buffer.byteLength(input, "utf8")
  if (utf8Bytes > MAX_SOURCE_PATH_BYTES || Buffer.from(input, "utf8").toString("utf8") !== input)
    throw new SourceCaptureError("SOURCE_CAPTURE_PATH_INVALID")
  const segments = input.split("/")
  if (
    isAbsolute(input) ||
    input.includes("\\") ||
    segments.length > MAX_SOURCE_PATH_SEGMENTS ||
    segments.some(
      (segment) =>
        segment.length === 0 ||
        segment === "." ||
        segment === ".." ||
        Buffer.byteLength(segment, "utf8") > MAX_SOURCE_PATH_SEGMENT_BYTES,
    )
  ) {
    throw new SourceCaptureError("SOURCE_CAPTURE_PATH_INVALID")
  }
  return input
}

function parseMaxBytes(input: unknown): number {
  if (
    !Number.isSafeInteger(input) ||
    (input as number) <= 0 ||
    (input as number) > MAX_SOURCE_CAPTURE_BYTES
  )
    throw new SourceCaptureError("SOURCE_CAPTURE_LIMIT_INVALID")
  return input as number
}

function assertContained(root: string, target: string): void {
  const nested = relative(root, target)
  if (nested === "" || nested === ".." || nested.startsWith(`..${sep}`) || isAbsolute(nested)) {
    throw new SourceCaptureError("SOURCE_CAPTURE_PATH_INVALID")
  }
}

function parentDirectoryPaths(root: string, sourcePath: string): string[] {
  const paths = [root]
  let current = root
  const segments = sourcePath.split("/")
  for (const segment of segments.slice(0, -1)) {
    current = join(current, segment)
    paths.push(current)
  }
  return paths
}

function assertAdmissibleFile(stats: BigIntStats, effectiveUser: number): void {
  if (
    !stats.isFile() ||
    stats.nlink !== 1n ||
    stats.uid !== BigInt(effectiveUser) ||
    !ALLOWED_FILE_MODES.has(stats.mode & 0o777n)
  ) {
    throw new SourceCaptureError("SOURCE_CAPTURE_FILE_INVALID")
  }
}

async function readBounded(handle: FileHandle, maxBytes: number): Promise<Buffer> {
  try {
    return await readFileAtMost(handle, maxBytes)
  } catch (cause) {
    if (cause instanceof FileReadLimitError)
      throw new SourceCaptureError("SOURCE_CAPTURE_TOO_LARGE", { cause })
    throw cause
  }
}

function sameIdentity(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino
}

function sameStableFile(left: BigIntStats, right: BigIntStats): boolean {
  return (
    sameIdentity(left, right) &&
    right.isFile() &&
    right.nlink === 1n &&
    left.mode === right.mode &&
    left.uid === right.uid &&
    left.gid === right.gid &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  )
}

function sameStableDirectory(left: BigIntStats, right: BigIntStats): boolean {
  return (
    sameIdentity(left, right) &&
    right.isDirectory() &&
    left.mode === right.mode &&
    left.uid === right.uid &&
    left.gid === right.gid &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  )
}

function classifyFailure(cause: unknown): SourceCaptureErrorCode {
  const code = (cause as NodeJS.ErrnoException | undefined)?.code
  if (code === "PATH_INVALID" || code === "PATH_SYMLINK_REJECTED")
    return "SOURCE_CAPTURE_PATH_INVALID"
  if (code === "ELOOP") return "SOURCE_CAPTURE_PATH_INVALID"
  if (["EACCES", "ENOENT", "ENOTDIR", "EPERM"].includes(code ?? ""))
    return "SOURCE_CAPTURE_PATH_INVALID"
  return "SOURCE_CAPTURE_UNSTABLE"
}
