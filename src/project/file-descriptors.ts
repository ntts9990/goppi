import { type BigIntStats, constants } from "node:fs"
import { type FileHandle, lstat, open } from "node:fs/promises"
import { setTimeout as pause } from "node:timers/promises"

const MAX_READ_CHUNK_BYTES = 64 * 1024
/** With a pause that doubles from 2 ms, these reads give up after about one second. */
const MAX_STABLE_READS = 10

export class FileReadLimitError extends Error {
  readonly code = "FILE_READ_LIMIT"

  constructor() {
    super("FILE_READ_LIMIT")
    this.name = "FileReadLimitError"
  }
}

export class StableFileReadError extends Error {
  readonly name = "StableFileReadError"

  constructor(readonly code: "STABLE_FILE_INVALID" | "STABLE_FILE_CHANGED") {
    super(code)
  }
}

/** Opens a path for reading without following a leaf link or waiting for a FIFO writer. */
export function openNonBlockingNoFollow(path: string | URL): Promise<FileHandle> {
  return open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
}

/**
 * Reads a whole regular file of at most maxBytes, opened without following a leaf link or waiting
 * for a FIFO writer. The bytes come from a read during which the change time stayed the same, and
 * the file must keep its device, inode, size, mode, owner and modification time and still be at its
 * path afterwards: anything else is `STABLE_FILE_INVALID` (no regular file, or too large) or
 * `STABLE_FILE_CHANGED`. Identities stay bigint through the comparison.
 *
 * Only the change time shows a same-size rewrite whose modification time was set back, but a new or
 * removed hard link changes it too, as when pnpm installs the same package in another project. So a
 * changed change time alone means another read, and different bytes in any two reads are
 * `STABLE_FILE_CHANGED`.
 */
export async function readStableRegularFile(
  path: string,
  maxBytes: bigint,
  {
    afterRead,
    signal,
  }: Readonly<{
    afterRead?: () => Promise<unknown> | unknown
    signal?: AbortSignal
  }> = {},
): Promise<Buffer> {
  signal?.throwIfAborted()
  const handle = await openNonBlockingNoFollow(path)
  try {
    signal?.throwIfAborted()
    const opened = await handle.stat({ bigint: true })
    if (!opened.isFile() || opened.size > maxBytes)
      throw new StableFileReadError("STABLE_FILE_INVALID")
    let before = opened
    let earlier: Buffer | undefined
    for (let reads = 1; ; reads += 1) {
      const bytes = await readFromStart(handle, Number(opened.size) + 1, signal)
      signal?.throwIfAborted()
      await afterRead?.()
      signal?.throwIfAborted()
      const [after, current] = await Promise.all([
        handle.stat({ bigint: true }),
        lstat(path, { bigint: true }).catch(() => undefined),
      ])
      signal?.throwIfAborted()
      if (
        bytes.length !== Number(opened.size) ||
        !sameFileState(opened, after) ||
        after.dev !== current?.dev ||
        after.ino !== current.ino ||
        earlier?.equals(bytes) === false
      )
        break
      if (before.ctimeNs === after.ctimeNs) return bytes
      if (reads === MAX_STABLE_READS) break
      earlier = bytes
      await pause(2 ** reads, undefined, { signal })
      signal?.throwIfAborted()
      before = await handle.stat({ bigint: true })
    }
    throw new StableFileReadError("STABLE_FILE_CHANGED")
  } finally {
    await handle.close()
  }
}

/** All that a stat shows of a file's identity and content but its change time and link count. */
export function sameFileState(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.uid === right.uid &&
    left.gid === right.gid &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs
  )
}

async function readFromStart(
  handle: FileHandle,
  maxBytes: number,
  signal: AbortSignal | undefined,
): Promise<Buffer> {
  signal?.throwIfAborted()
  const buffer = Buffer.allocUnsafe(maxBytes)
  let length = 0
  while (length < buffer.length) {
    signal?.throwIfAborted()
    const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length)
    if (bytesRead === 0) break
    length += bytesRead
  }
  return buffer.subarray(0, length)
}

/** Reads at most the allowed bytes, consuming one additional byte only to prove overflow. */
export async function readFileAtMost(handle: FileHandle, maxBytes: number): Promise<Buffer> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new TypeError("MAX_BYTES_INVALID")
  const chunks: Buffer[] = []
  let total = 0
  while (total <= maxBytes) {
    const remaining = maxBytes - total
    const length = remaining >= MAX_READ_CHUNK_BYTES ? MAX_READ_CHUNK_BYTES : remaining + 1
    const chunk = Buffer.allocUnsafe(length)
    const { bytesRead } = await handle.read(chunk, 0, length, total)
    if (bytesRead === 0) break
    chunks.push(chunk.subarray(0, bytesRead))
    total += bytesRead
    if (total > maxBytes) throw new FileReadLimitError()
  }
  if (chunks.length === 0) return Buffer.alloc(0)
  if (chunks.length === 1) return chunks[0] as Buffer
  return Buffer.concat(chunks, total)
}
