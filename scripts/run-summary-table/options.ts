import { realpath } from "node:fs/promises"
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path"

import { RunSummaryError } from "./errors.js"
import { parseAlias } from "./load.js"

export const DEFAULT_OUT_DIR = "qa-evidence/run-summary-table"

export type Options = Readonly<{
  alias: string
  projectRoot: string
  outDirectory: string
}>

export function parseArguments(argv: readonly string[]): Options {
  let alias: string | undefined
  let projectRoot: string | undefined
  let outDirectory: string | undefined
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    if (flag !== "--run" && flag !== "--project" && flag !== "--out-dir") {
      throw new RunSummaryError(
        `invalid arguments: expected --run <alias>, --project <dir> or --out-dir <dir>, got ${flag ?? "nothing"}`,
      )
    }
    const value = argv[index + 1]
    index += 1
    if (value === undefined || value.startsWith("--")) {
      throw new RunSummaryError(`invalid arguments: ${flag} needs a value`)
    }
    // A repeated flag is a mistake about which run or which directory is meant, and silently
    // keeping the last one writes a table the caller did not ask for.
    if (flag === "--run") {
      if (alias !== undefined) throw new RunSummaryError("invalid arguments: --run twice")
      alias = parseAlias(value)
    } else if (flag === "--project") {
      if (projectRoot !== undefined) throw new RunSummaryError("invalid arguments: --project twice")
      projectRoot = value
    } else {
      if (outDirectory !== undefined)
        throw new RunSummaryError("invalid arguments: --out-dir twice")
      outDirectory = value
    }
  }
  if (alias === undefined) {
    throw new RunSummaryError(
      "invalid arguments: pass --run <alias> naming a completed run in the project",
    )
  }
  return { alias, projectRoot: projectRoot ?? ".", outDirectory: outDirectory ?? DEFAULT_OUT_DIR }
}

/**
 * The project being summarised is evidence. Writing a derived artifact into it would make
 * the next reader unable to tell the run's own bytes from this tool's output.
 *
 * Both paths are canonicalised first: `resolve` leaves symlinks in place, so `--out-dir
 * <link-to-project>/qa-evidence` would compare as outside while writing inside. The
 * comparison is then segment-aware, in the shape `src/project/artifacts.ts:309-314` uses,
 * because a plain `startsWith("..")` accepts a child directory literally named `..evidence`.
 */
export async function assertOutsideProject(
  outDirectory: string,
  projectRoot: string,
): Promise<void> {
  const out = await canonicalPath(outDirectory)
  const root = await canonicalPath(projectRoot)
  const offset = relative(root, out)
  const outside =
    offset !== "" &&
    offset !== "." &&
    (offset === ".." || offset.startsWith(`..${sep}`) || isAbsolute(offset))
  if (!outside) {
    throw new RunSummaryError(
      `refusing to write into the project being summarised (${out} is inside ${root}); pass --out-dir outside it`,
    )
  }
}

/**
 * The real path of a directory that need not exist yet: the nearest existing ancestor is
 * resolved through its symlinks and the remaining segments are re-joined onto it.
 */
async function canonicalPath(input: string): Promise<string> {
  const absolute = resolve(input)
  const pending: string[] = []
  let current = absolute
  for (;;) {
    try {
      return resolve(await realpath(current), ...pending)
    } catch {
      const parent = dirname(current)
      if (parent === current) return absolute
      pending.unshift(basename(current))
      current = parent
    }
  }
}
