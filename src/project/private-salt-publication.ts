import { constants } from "node:fs"
import { access, lstat, rmdir } from "node:fs/promises"
import { dirname, join } from "node:path"

import { exactUtf8 } from "../content-addressing/exact-utf8.js"
import {
  freshOutputOutsideProject,
  publishPrivateFileNoReplace,
  reserveFreshPrivateExchangeDirectory,
} from "./private-filesystem.js"
import { rejectMutableAncestorSymlinks } from "./project-path-boundary.js"
import { readStableDirectory } from "./stable-directory-reader.js"

/** Names the destination whose check or write failed; callers map it to their own codes. */
export class PrivateSaltPublicationError extends Error {
  readonly name = "PrivateSaltPublicationError"
  constructor(
    readonly destination: "exchange" | "salt",
    options?: ErrorOptions,
  ) {
    super(`${destination} output invalid`, options)
  }
}

/**
 * Checks that an exchange and its private salt are distinct fresh entries outside the source
 * project, under writable parents, before writing either. Then it publishes the salt file alone in
 * a new private directory and reads it back unchanged. The caller writes the exchange only after
 * this returns, so a later exchange failure leaves no manifest: no complete exchange can exist
 * without its salt.
 */
export async function publishPrivateSaltBeforeExchange(
  input: Readonly<{
    projectRoot: string
    exchangeOutput: string
    saltOutput: string
    saltFile: string
    saltBytes: Uint8Array
    maxSaltBytes: number
    afterSaltWrite?: () => void | Promise<void>
  }>,
): Promise<void> {
  let exchangeTarget: string
  try {
    await rejectMutableAncestorSymlinks(dirname(input.exchangeOutput))
    exchangeTarget = await freshOutputOutsideProject(input.projectRoot, input.exchangeOutput)
    await access(dirname(exchangeTarget), constants.W_OK | constants.X_OK)
  } catch (cause) {
    throw new PrivateSaltPublicationError("exchange", { cause })
  }
  try {
    await rejectMutableAncestorSymlinks(dirname(input.saltOutput))
    const saltTarget = await freshOutputOutsideProject(input.projectRoot, input.saltOutput)
    if (saltTarget === exchangeTarget) throw new Error("salt output names the exchange")
    await access(dirname(saltTarget), constants.W_OK | constants.X_OK)
  } catch (cause) {
    throw new PrivateSaltPublicationError("salt", { cause })
  }
  try {
    const content = exactUtf8(input.saltBytes)
    if (content === null) throw new TypeError("salt file is not UTF-8")
    await rejectMutableAncestorSymlinks(dirname(input.saltOutput))
    const saltDirectory = await reserveFreshPrivateExchangeDirectory(
      input.projectRoot,
      input.saltOutput,
    )
    // Two spellings of one entry, by case or by a firmlink alias, pass the string checks above;
    // the new salt directory then answers for the exchange path, so it is withdrawn while empty.
    if (await pathExists(exchangeTarget)) {
      await rmdir(saltDirectory)
      throw new Error("salt output and exchange output are one entry")
    }
    const publication = await publishPrivateFileNoReplace({
      target: join(saltDirectory, input.saltFile),
      artifact: input.saltFile,
      content,
    })
    if (publication !== "created") throw new Error("salt file already exists")
    await input.afterSaltWrite?.()
    const read = await readStableDirectory({
      root: saltDirectory,
      files: [{ name: input.saltFile, maxBytes: input.maxSaltBytes }],
      maxBytes: input.maxSaltBytes,
      maxReadMs: 30_000,
    })
    if (!read.privateDefaultsMatch || read.bytes[input.saltFile]?.equals(input.saltBytes) !== true)
      throw new Error("salt file changed")
    await read.assertUnchanged()
  } catch (cause) {
    throw new PrivateSaltPublicationError("salt", { cause })
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return false
    throw cause
  }
}
