import { writeFile } from "node:fs/promises"
import { join } from "node:path"

import { ensurePrivateProjectDirectory } from "../../src/project/artifacts.js"

/**
 * One more than the 4,096 entries at which one publication scan used to refuse a directory. Real
 * projects reach it: each baseline session keeps 3 or 4 files in one directory.
 */
export const MANY_ORDINARY_FILES = 4_097

/** Adds private files that no record names, as the files of a project's other runs are. */
export async function addOrdinaryPrivateFiles(
  projectRoot: string,
  relativeDirectory: string,
  count = MANY_ORDINARY_FILES,
): Promise<string> {
  const directory = await ensurePrivateProjectDirectory(projectRoot, relativeDirectory)
  for (let offset = 0; offset < count; offset += 256) {
    await Promise.all(
      Array.from({ length: Math.min(256, count - offset) }, (_, index) =>
        writeFile(
          join(directory, `${(offset + index).toString(16).padStart(64, "0")}.json`),
          "{}\n",
          { mode: 0o600, flag: "wx" },
        ),
      ),
    )
  }
  return directory
}
