import { lstat, opendir } from "node:fs/promises"
import { dirname, join, relative } from "node:path"

import { GOPPI_DIRECTORY, GOPPI_LAYOUT } from "../project/layout.js"
import { isKoreanLocale } from "./cli-error.js"

const DIRECTORY_ENTRY_LIMIT = 10_000
/** A folder name that needs no quotes in a shell and cannot carry a sentence into the guidance. */
const PLAIN_NAME = /^[\p{L}\p{N}_][\p{L}\p{M}\p{N}._-]{0,63}$/u

/** The command ran in a folder that holds no trace of a goppi project, so no key is missing there. */
export class ProjectNotFoundError extends Error {
  readonly name = "ProjectNotFoundError"
  readonly code = "PROJECT_NOT_FOUND"
  readonly context: Readonly<{ remediation: string }>

  constructor(directory: string | undefined, options?: ErrorOptions) {
    const korean = isKoreanLocale()
    super(
      korean
        ? "이 폴더는 goppi 프로젝트가 아닙니다. .goppi 폴더가 없습니다."
        : "This folder is not a goppi project. It has no .goppi folder.",
      options,
    )
    this.context = Object.freeze({
      remediation:
        directory === undefined
          ? korean
            ? "goppi 프로젝트 폴더(.goppi가 있는 폴더)로 이동한 뒤 같은 명령을 다시 실행하세요. 프로젝트가 아직 없으면 goppi try로 예제를 만드세요. 여기에 .goppi가 있었다면 새로 만들지 말고 백업에서 복구하세요."
            : "Go to your goppi project folder (the folder that contains .goppi), then run the same command again. If you have no project yet, run goppi try to make an example. If .goppi was here before, restore it from a backup instead of making a new one."
          : korean
            ? `프로젝트 폴더로 이동한 뒤 같은 명령을 다시 실행하세요: cd ${directory}`
            : `Go to the project folder, then run the same command again: cd ${directory}`,
    })
  }
}

/**
 * The refusal for a missing integrity key in a folder that is not a project, or undefined when the
 * folder is one, holds any remnant of one, or could not be read to its end: a key that may be lost
 * is never called a wrong folder.
 */
export async function projectNotFound(
  root: string,
  cause: unknown,
): Promise<ProjectNotFoundError | undefined> {
  const projects: string[] = []
  try {
    let entries = 0
    for await (const entry of await opendir(root)) {
      entries += 1
      const name = entry.name.toLowerCase()
      if (
        entries > DIRECTORY_ENTRY_LIMIT ||
        name.startsWith(GOPPI_DIRECTORY) ||
        name === "goppi.project.json"
      )
        return undefined
      if (projects.length < 2 && entry.isDirectory() && (await hasConfig(join(root, entry.name))))
        projects.push(entry.name)
    }
  } catch {
    return undefined
  }
  const [only, another] = projects
  if (only === undefined) return new ProjectNotFoundError(await enclosingProject(root), { cause })
  return new ProjectNotFoundError(
    another === undefined && PLAIN_NAME.test(only) ? only : undefined,
    { cause },
  )
}

/** The way up to the nearest folder above `root` that is a project, such as `../..`. */
async function enclosingProject(root: string): Promise<string | undefined> {
  for (let folder = dirname(root); ; folder = dirname(folder)) {
    if (await hasConfig(folder)) return relative(root, folder)
    if (folder === dirname(folder)) return undefined
  }
}

async function hasConfig(folder: string): Promise<boolean> {
  try {
    return (await lstat(join(folder, GOPPI_LAYOUT.config))).isFile()
  } catch {
    return false
  }
}
