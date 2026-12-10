import { constants, type Stats } from "node:fs"
import { lstat, open } from "node:fs/promises"
import { parseEnv } from "node:util"

import { resolveProjectArtifactPath } from "../../project/artifacts.js"

const ENV_FILE_LIMIT = 65_536

export class ProtectedProjectEnvError extends Error {
  readonly name = "ProtectedProjectEnvError"
  constructor() {
    super("PROTECTED_PROJECT_ENV_INVALID")
  }
}

/** Reads only the project's protected `.env`; it never searches parents or process state. */
export async function readProtectedProjectEnv(
  root: string,
): Promise<Readonly<Record<string, string | undefined>>> {
  try {
    const path = await resolveProjectArtifactPath(root, ".env")
    const handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    )
    try {
      const before = await handle.stat()
      if (!privateFile(before) || before.size > ENV_FILE_LIMIT) throw new ProtectedProjectEnvError()
      const bytes = Buffer.alloc(ENV_FILE_LIMIT + 1)
      let length = 0
      while (length < bytes.length) {
        const read = await handle.read(bytes, length, bytes.length - length, length)
        if (read.bytesRead === 0) break
        length += read.bytesRead
      }
      const after = await handle.stat()
      const current = await lstat(path)
      if (
        length > ENV_FILE_LIMIT ||
        length !== before.size ||
        after.size !== before.size ||
        after.mtimeMs !== before.mtimeMs ||
        after.ctimeMs !== before.ctimeMs ||
        current.dev !== before.dev ||
        current.ino !== before.ino ||
        !privateFile(after) ||
        !privateFile(current)
      )
        throw new ProtectedProjectEnvError()
      await resolveProjectArtifactPath(root, ".env")
      return Object.freeze(
        parseEnv(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length))),
      )
    } finally {
      await handle.close()
    }
  } catch (cause) {
    if (cause instanceof ProtectedProjectEnvError) throw cause
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT")
      return Object.freeze({})
    throw new ProtectedProjectEnvError()
  }
}

function privateFile(stats: Stats): boolean {
  const uid = process.geteuid?.()
  return (
    stats.isFile() &&
    stats.nlink === 1 &&
    (stats.mode & 0o777) === 0o600 &&
    (uid === undefined || stats.uid === uid)
  )
}
