import { lstat, realpath, stat } from "node:fs/promises"
import { dirname, join } from "node:path"

import { listGitPaths } from "../evalset/git-read-process.js"
import { GOPPI_DIRECTORY, GOPPI_IGNORE_FILE } from "../project/layout.js"
import type { DoctorCheck } from "./doctor.js"

const CONTENTS = `${GOPPI_DIRECTORY}/ holds signing keys and hidden cases.`
const RUNBOOK =
  "https://github.com/ntts9990/goppi/blob/main/docs/OPERATIONS_RUNBOOK.md#what-is-stored-and-what-each-part-is-for"

/**
 * Whether Git tracks files of `.goppi/`, or would after the next plain `git add`, as in a project of
 * an earlier version that has had no write since. It says nothing outside a Git repository. The check
 * is advisory: a user may commit these files on purpose with `git add -f`.
 */
export async function gitTrackingChecks(root: string): Promise<readonly DoctorCheck[]> {
  if (!(await isInsideGitRepository(root))) return []
  // Goppi refuses a linked `.goppi`, and Git lists the link and not the files behind it.
  if (await isSymbolicLink(join(root, GOPPI_DIRECTORY)))
    return [
      advisory(
        "GOPPI_DIRECTORY_GIT_UNCHECKED",
        `${GOPPI_DIRECTORY} is a symbolic link, which Goppi does not use. Goppi did not check whether Git tracks the files behind it. ${CONTENTS}`,
      ),
    ]
  const tracked = privatePaths(listGitPaths(root, GOPPI_DIRECTORY, "cached"))
  if (tracked === undefined) return [unchecked()]
  if (tracked.length > 0)
    return [
      advisory(
        "GOPPI_DIRECTORY_TRACKED",
        [
          `Git tracks ${files(tracked.length)} in ${GOPPI_DIRECTORY}/, for example ${JSON.stringify(tracked[0])}. ${CONTENTS}`,
          `1. Stop evaluation. Copy ${GOPPI_DIRECTORY}/ to a private place outside the repository, because Git can delete the files.`,
          `2. Add the line ${GOPPI_DIRECTORY}/ to the .gitignore of the project. Run: git rm -r --cached ${GOPPI_DIRECTORY}. If Git refuses, add -f. Commit both changes.`,
          `3. Do not check out an older commit in this folder: Git then replaces or deletes the files. A git pull of the new commit deletes them in other clones.`,
          `4. Earlier commits can still hold the files. If other people can read those commits, remove ${GOPPI_DIRECTORY}/ from the history in a separate clone.`,
          "5. If other people could read the files, treat the keys and the hidden cases as known to them. Start a new project with new cases.",
          `See ${RUNBOOK}`,
        ].join(" "),
        tracked.length,
      ),
    ]
  const addable = privatePaths(listGitPaths(root, GOPPI_DIRECTORY, "others"))
  if (addable === undefined) return [unchecked()]
  if (addable.length > 0)
    return [
      advisory(
        "GOPPI_DIRECTORY_NOT_IGNORED",
        `A plain git add can add ${files(addable.length)} in ${GOPPI_DIRECTORY}/. ${CONTENTS} Add the line ${GOPPI_DIRECTORY}/ to the .gitignore of the project before the next git add. Goppi does not read your global ignore file.`,
        addable.length,
      ),
    ]
  return [{ category: "project", code: "GOPPI_DIRECTORY_NOT_TRACKED", status: "pass" }]
}

function advisory(code: string, guide: string, detail?: number): DoctorCheck {
  return {
    category: "project",
    code,
    status: "advisory",
    ...(detail === undefined ? {} : { detail }),
    fix_guide: guide,
  }
}

function unchecked(): DoctorCheck {
  return advisory(
    "GOPPI_DIRECTORY_GIT_UNCHECKED",
    `Goppi could not ask Git which files it tracks. In the project root, run: git ls-files ${GOPPI_DIRECTORY}. If it prints files, Git tracks them. ${CONTENTS}`,
  )
}

/**
 * The ignore file holds nothing private, so a user may track their own. A `.goppi` that is its own
 * repository is listed as one entry, `.goppi` or `.goppi/`.
 */
function privatePaths(paths: readonly string[] | undefined): readonly string[] | undefined {
  return paths?.filter((path) => path !== GOPPI_IGNORE_FILE.path)
}

function files(count: number): string {
  return `${count} ${count === 1 ? "file" : "files"}`
}

/** Looks for `.git` as Git does: a file, or a directory with a HEAD, here or in a parent. */
async function isInsideGitRepository(root: string): Promise<boolean> {
  let directory: string
  try {
    directory = await realpath(root)
  } catch {
    return false
  }
  while (true) {
    const git = join(directory, ".git")
    if ((await isFile(git)) || (await isFile(join(git, "HEAD")))) return true
    const parent = dirname(directory)
    if (parent === directory) return false
    directory = parent
  }
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

async function isSymbolicLink(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isSymbolicLink()
  } catch {
    return false
  }
}
