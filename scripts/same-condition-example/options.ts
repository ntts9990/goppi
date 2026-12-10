import { readdir } from "node:fs/promises"

import { SameConditionError } from "./errors.js"

export const DEFAULT_OUT_DIR = "qa-evidence/same-condition-example"

/**
 * The file whose presence marks a directory as one this export finished. A later run may
 * replace its own output; it may not empty a directory somebody else filled.
 */
export const MARKER_NAME = "same-condition-example.json"

/**
 * Written while the export is running and removed when it succeeds, so an interrupted run —
 * a stopped Docker daemon, a dropped link, a `^C` — still leaves the directory recognisable
 * as this tool's. Without it the export bricked its own output: the finished marker is
 * removed before anything runs, so a crash left a directory the next attempt refused.
 */
export const IN_PROGRESS_NAME = ".same-condition-in-progress"

export type Options = Readonly<{ outDirectory: string }>

export function parseArguments(argv: readonly string[]): Options {
  let outDirectory: string | undefined
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    if (flag !== "--out-dir") {
      throw new SameConditionError(
        `invalid arguments: expected --out-dir <dir>, got ${flag ?? "nothing"}`,
      )
    }
    const value = argv[index + 1]
    index += 1
    if (value === undefined || value.startsWith("--")) {
      throw new SameConditionError("invalid arguments: --out-dir needs a value")
    }
    // A repeated flag is a mistake about where the example goes, and silently keeping the
    // last one writes the demo somewhere the caller did not ask for.
    if (outDirectory !== undefined)
      throw new SameConditionError("invalid arguments: --out-dir twice")
    outDirectory = value
  }
  return { outDirectory: outDirectory ?? DEFAULT_OUT_DIR }
}

/**
 * This export creates two goppi projects and writes six files, so unlike the D4 table it
 * cannot name every path it will produce before it starts. It therefore takes a directory
 * it owns: absent, empty, or already holding its own marker. Anything else is refused with
 * nothing written, because clearing a directory somebody else filled is not a demo step.
 */
export async function assertOwnedOutDirectory(outDirectory: string): Promise<void> {
  let entries: readonly string[]
  try {
    entries = await readdir(outDirectory)
  } catch (cause) {
    if (isMissing(cause)) return
    throw new SameConditionError(
      `cannot inspect ${outDirectory}: ${cause instanceof Error ? cause.message : String(cause)}. ` +
        "The example is not written into a directory this tool cannot read.",
    )
  }
  if (entries.length === 0 || entries.includes(MARKER_NAME) || entries.includes(IN_PROGRESS_NAME)) {
    return
  }
  throw new SameConditionError(
    `${outDirectory} is not empty and holds neither ${MARKER_NAME} nor ${IN_PROGRESS_NAME}, so ` +
      "it is not a directory this tool produced. It would have to be emptied to write the " +
      "example, and that is not this tool's to do. If an older version of this tool left it " +
      `behind, delete ${outDirectory} and run again; otherwise pass --out-dir <dir> naming an ` +
      "empty or absent directory.",
  )
}

function isMissing(cause: unknown): boolean {
  return cause instanceof Error && "code" in cause && cause.code === "ENOENT"
}
