import type { Stats } from "node:fs"
import { lstat } from "node:fs/promises"
import { isAbsolute, resolve } from "node:path"

import type { z } from "zod"
import { openNonBlockingNoFollow, readFileAtMost } from "../project/file-descriptors.js"

/** Why a private input could not be used, for a caller that names the one condition to fix. */
export type PrivateJsonInputReason =
  | "path_not_absolute"
  | "missing"
  | "link"
  | "not_regular"
  | "hardlinked"
  | "not_owner"
  | "mode_not_private"
  | "empty"
  | "too_large"
  | "changed"
  | "not_utf8"
  | "json_invalid"
  | "unreadable"

/** This owner's refusals keep their stable `PRIVATE_INPUT_*` message and add the reason. */
class PrivateJsonInputError extends TypeError {
  constructor(
    message: string,
    readonly reason: PrivateJsonInputReason,
  ) {
    super(message)
    this.name = "TypeError"
  }
}

/**
 * The reason behind an error `readPrivateJsonInput` threw: its own refusal, the no-follow open's
 * system error (ELOOP or EMLINK for a leaf link), a strict UTF-8 decode or JSON parse failure. A
 * schema failure stays the caller's `ZodError`, so it has no reason here.
 */
export function privateJsonInputReason(cause: unknown): PrivateJsonInputReason {
  if (cause instanceof PrivateJsonInputError) return cause.reason
  if (cause instanceof SyntaxError) return "json_invalid"
  const code = (cause as { code?: unknown } | null)?.code
  if (code === "ENOENT" || code === "ENOTDIR") return "missing"
  if (code === "ELOOP" || code === "EMLINK") return "link"
  if (code === "ERR_ENCODING_INVALID_ENCODED_DATA") return "not_utf8"
  return "unreadable"
}

/** Captures one owner-only regular JSON input without following a leaf link or reading unbounded bytes. */
export async function readPrivateJsonInput<T>(
  path: string,
  schema: z.ZodType<T>,
  maxBytes: number,
): Promise<T> {
  if (!isAbsolute(path) || resolve(path) !== path)
    throw new PrivateJsonInputError("PRIVATE_INPUT_PATH_INVALID", "path_not_absolute")
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 128 * 1024)
    throw new TypeError("PRIVATE_INPUT_LIMIT_INVALID")
  const handle = await openNonBlockingNoFollow(path)
  try {
    const before = await handle.stat()
    const invalid = fileInvalidReason(before, maxBytes)
    if (invalid !== null) throw new PrivateJsonInputError("PRIVATE_INPUT_FILE_INVALID", invalid)
    const bytes = await readFileAtMost(handle, maxBytes)
    const after = await handle.stat()
    const pathAfter = await lstat(path)
    if (
      bytes.length !== before.size ||
      !samePrivateFile(before, after) ||
      !samePrivateFile(before, pathAfter)
    )
      throw new PrivateJsonInputError("PRIVATE_INPUT_FILE_CHANGED", "changed")
    return schema.parse(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown,
    )
  } finally {
    await handle.close()
  }
}

/** The first condition, in the order the owner always checked them, that refuses the file. */
function fileInvalidReason(stats: Stats, maxBytes: number): PrivateJsonInputReason | null {
  if (!stats.isFile()) return "not_regular"
  if (stats.nlink !== 1) return "hardlinked"
  if (stats.uid !== process.geteuid?.()) return "not_owner"
  if ((stats.mode & 0o077) !== 0) return "mode_not_private"
  if (stats.size < 1) return "empty"
  if (stats.size > maxBytes) return "too_large"
  return null
}

function samePrivateFile(left: Stats, right: Stats): boolean {
  return (
    right.isFile() &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.nlink === right.nlink &&
    left.uid === right.uid &&
    left.mode === right.mode &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs
  )
}
