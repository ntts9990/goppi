/**
 * The two small files `goppi try` keeps in its directory, the marker and the lock: one line of
 * JSON each, created exclusively and private whatever the umask, and read without following a
 * link or waiting on a FIFO.
 */

import type { Stats } from "node:fs"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { isExisting, openExclusiveFile, PRIVATE_FILE_MODE } from "../project/private-filesystem.js"

export { openNonBlockingNoFollow } from "../project/file-descriptors.js"

/** The marker and the lock are one line of JSON each; a larger file is not one goppi try wrote. */
export const STATE_FILE_MAX_BYTES = 4096

/** A path swapped for another file or directory does not keep these. */
export type FileIdentity = Readonly<{ dev: number; ino: number }>

export function identityOf(stats: Stats): FileIdentity {
  return { dev: stats.dev, ino: stats.ino }
}

export function isSameFile(left: FileIdentity, right: FileIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino
}

/**
 * Creates `path` with `O_EXCL`, so it never replaces a file, sets mode 600 on the open file so the
 * umask cannot loosen or tighten it, writes `value` as one line of canonical JSON, and returns the
 * created file's identity; `undefined` when the path exists.
 */
export async function createExclusiveJson(
  path: string,
  value: unknown,
): Promise<FileIdentity | undefined> {
  let handle: Awaited<ReturnType<typeof openExclusiveFile>>
  try {
    handle = await openExclusiveFile(path)
  } catch (cause) {
    if (isExisting(cause)) return undefined
    throw cause
  }
  try {
    await handle.chmod(PRIVATE_FILE_MODE)
    await handle.writeFile(`${canonicalJson(value)}\n`)
    await handle.sync()
    return identityOf(await handle.stat())
  } finally {
    await handle.close()
  }
}
