import { constants } from "node:fs"
import { type FileHandle, lstat, open } from "node:fs/promises"

const MAX_READ_CHUNK_BYTES = 64 * 1024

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
 * for a FIFO writer. The same file must keep its device, inode, size, modification time and change
 * time while it is read and still be at its path afterwards: anything else is
 * `STABLE_FILE_INVALID` (no regular file, or too large) or `STABLE_FILE_CHANGED`. Identities stay
 * bigint through the comparison.
 */
export async function readStableRegularFile(
  path: string,
  maxBytes: bigint,
  injected: Readonly<{ afterRead?: () => Promise<unknown> | unknown }> = {},
): Promise<Buffer> {
  const handle = await openNonBlockingNoFollow(path)
  try {
    const before = await handle.stat({ bigint: true })
    if (!before.isFile() || before.size > maxBytes)
      throw new StableFileReadError("STABLE_FILE_INVALID")
    const buffer = Buffer.allocUnsafe(Number(before.size) + 1)
    let length = 0
    while (length < buffer.length) {
      const read = await handle.read(buffer, length, buffer.length - length, length)
      if (read.bytesRead === 0) break
      length += read.bytesRead
    }
    if (length !== Number(before.size)) throw new StableFileReadError("STABLE_FILE_CHANGED")
    await injected.afterRead?.()
    const [after, current] = await Promise.all([
      handle.stat({ bigint: true }),
      lstat(path, { bigint: true }),
    ])
    if (
      !current.isFile() ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs ||
      after.dev !== current.dev ||
      after.ino !== current.ino
    )
      throw new StableFileReadError("STABLE_FILE_CHANGED")
    return buffer.subarray(0, length)
  } finally {
    await handle.close()
  }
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
