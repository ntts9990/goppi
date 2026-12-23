import { constants } from "node:fs"
import { lstat, mkdir, open, opendir, realpath } from "node:fs/promises"
import { delimiter, isAbsolute, join } from "node:path"
import { pathToFileURL } from "node:url"
import { readStableRegularFile } from "../project/file-descriptors.js"
import { isMissing, PRIVATE_DIRECTORY_MODE } from "../project/private-filesystem.js"
import { NativeMaterialError } from "./native-material.js"
import { standsOutsideProject } from "./native-run-directory.js"

/** The most bytes of one copied file. A validated harness snapshot holds smaller files. */
const COPIED_FILE_MAX_BYTES = 64n * 1024n * 1024n

/**
 * Copies the files of a harness snapshot into the empty private directory `target`. The process
 * reads the copy, so no path that it receives leads into the project. Only directories and regular
 * files are copied: a link or a special file is refused, because it can lead back into the
 * project. Each file must stay the same while it is read. Copied files are read-only.
 *
 * A snapshot that is not there has no files to copy. The snapshot validator, not this copy,
 * decides whether a snapshot is valid.
 */
export async function copyNativeHarnessSnapshot(source: string, target: string): Promise<void> {
  let directory: Awaited<ReturnType<typeof opendir>>
  try {
    directory = await opendir(source)
  } catch (cause) {
    if (isMissing(cause)) return
    throw cause
  }
  const names: string[] = []
  for await (const entry of directory) names.push(entry.name)
  for (const name of names) {
    const from = join(source, name)
    const to = join(target, name)
    const entry = await lstat(from)
    if (entry.isDirectory()) {
      await mkdir(to, { mode: PRIVATE_DIRECTORY_MODE })
      await copyNativeHarnessSnapshot(from, to)
    } else if (entry.isFile()) {
      const bytes = await readStableRegularFile(from, COPIED_FILE_MAX_BYTES)
      const handle = await open(
        to,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o400,
      )
      try {
        await handle.writeFile(bytes)
      } finally {
        await handle.close()
      }
    } else throw new NativeMaterialError("INVALID_REQUEST")
  }
}

/**
 * Replaces each path at or below one of the directories `from` with the same path below `to`. A
 * value can hold a path as plain text, inside JSON text, where JSON escapes some characters
 * (RFC 8259, 7), or in a file URL, which encodes others (RFC 3986, 2.1); each form is replaced. A
 * directory is matched only as whole path components: the character before it does not continue a
 * path, and the character after it is not of the portable filename character set (POSIX.1-2024 XBD
 * 3.265), so it is the end of the value or a separator such as <slash> or a quotation mark.
 */
export function relocateNativePath(value: string, from: readonly string[], to: string): string {
  return from.reduce(
    (text, directory) =>
      [plain, jsonEscaped, urlEncoded].reduce(
        (replaced, form) => replacePath(replaced, form(directory), form(to)),
        text,
      ),
    value,
  )
}

function plain(text: string): string {
  return text
}

function urlEncoded(path: string): string {
  // A file URL holds no relative path.
  return isAbsolute(path) ? pathToFileURL(path).pathname : path
}

function jsonEscaped(text: string): string {
  return JSON.stringify(text).slice(1, -1)
}

const PATH_CHARACTER = /[A-Za-z0-9._/-]/u
const FILENAME_CHARACTER = /[A-Za-z0-9._-]/u

function replacePath(text: string, directory: string, target: string): string {
  let result = ""
  let copied = 0
  for (let at = text.indexOf(directory); at !== -1; at = text.indexOf(directory, at + 1)) {
    const end = at + directory.length
    if (at < copied) continue
    // The authority of a file URL is empty, so its path follows the two solidi (RFC 8089, 2).
    if (at > 0 && PATH_CHARACTER.test(text.charAt(at - 1)) && !text.endsWith("file://", at))
      continue
    if (end < text.length && FILENAME_CHARACTER.test(text.charAt(end))) continue
    result += text.slice(copied, at) + target
    copied = end
  }
  return result + text.slice(copied)
}

/**
 * The search path for the process: the caller's `PATH` without each directory that is the project
 * or is in it. `projectRoots` are the names of the project root; a directory is in the project
 * when its name starts with one of them, or when one of its real ancestors is the project. When no
 * directory stays, the path is the one POSIX systems give by default.
 */
export async function searchPathOutsideProject(
  searchPath: string,
  projectRoots: readonly [string, ...string[]],
): Promise<string> {
  const kept: string[] = []
  for (const directory of searchPath.split(delimiter)) {
    if (projectRoots.some((root) => directory === root || directory.startsWith(`${root}/`)))
      continue
    if (isAbsolute(directory) && !(await realStandsOutside(projectRoots[0], directory))) continue
    kept.push(directory)
  }
  return kept.length === 0 ? "/usr/bin:/bin" : kept.join(delimiter)
}

/** A directory that cannot be resolved, such as a missing one, is judged by its name alone. */
async function realStandsOutside(projectRoot: string, directory: string): Promise<boolean> {
  let canonical: string
  try {
    canonical = await realpath(directory)
  } catch {
    return true
  }
  return standsOutsideProject(projectRoot, canonical)
}
