import { spawnSync } from "node:child_process"
import { dirname } from "node:path"

import { exactUtf8 } from "../content-addressing/exact-utf8.js"
import { readOnlyGitEnvironment } from "../evalset/git-executable.js"

/**
 * The Git directory one call uses and the work tree it describes, if any. Git follows a Git
 * directory's config, hooks and attributes as places that name commands, so a call never discovers
 * one: it names a directory Goppi wrote with `--git-dir` and runs in its work tree, or beside it.
 */
export type TaskWorldGitDirectory = Readonly<{ gitDirectory: string; workTree: string | null }>

/**
 * Owns the bounded Git process calls used to build and inspect a base-only workspace. Git writes
 * bytes, and a path it lists is bytes too, so its output is exact UTF-8 text or the call fails: a
 * name that is not UTF-8 never becomes a lossy one.
 */
export function runWorkspaceGit(
  git: string,
  directory: TaskWorldGitDirectory,
  args: readonly string[],
): string {
  const { location, cwd } = locate(directory)
  const result = spawnSync(
    git,
    ["--no-replace-objects", "--no-lazy-fetch", "--no-pager", ...location, ...args],
    {
      cwd,
      env: {
        ...readOnlyGitEnvironment(),
        GIT_AUTHOR_NAME: "Goppi task world",
        GIT_AUTHOR_EMAIL: "task-world@goppi.invalid",
        GIT_COMMITTER_NAME: "Goppi task world",
        GIT_COMMITTER_EMAIL: "task-world@goppi.invalid",
      },
      killSignal: "SIGKILL",
      maxBuffer: 4 * 1024 * 1024,
      timeout: 30_000,
    },
  )
  if (result.error !== undefined || result.signal !== null || result.status !== 0) {
    throw new Error("Git workspace command failed", { cause: result.error })
  }
  const text = exactUtf8(result.stdout)
  if (text === null) throw new Error("Git workspace command output is not UTF-8")
  return text
}

export function hasWorkspaceGitObject(
  git: string,
  directory: TaskWorldGitDirectory,
  oid: string,
): boolean {
  const { location, cwd } = locate(directory)
  const probe = spawnSync(
    git,
    ["--no-replace-objects", "--no-lazy-fetch", ...location, "cat-file", "-e", `${oid}^{commit}`],
    {
      cwd,
      env: readOnlyGitEnvironment(),
      stdio: "ignore",
      killSignal: "SIGKILL",
      timeout: 5_000,
    },
  )
  if (probe.error !== undefined || probe.signal !== null) {
    throw new Error("Git object probe failed", { cause: probe.error })
  }
  return probe.status === 0
}

/** The `--git-dir` and `--work-tree` options, and where Git runs: the work tree or beside it. */
function locate(
  directory: TaskWorldGitDirectory,
): Readonly<{ location: readonly string[]; cwd: string }> {
  return {
    location: [
      `--git-dir=${directory.gitDirectory}`,
      ...(directory.workTree === null ? [] : [`--work-tree=${directory.workTree}`]),
    ],
    cwd: directory.workTree ?? dirname(directory.gitDirectory),
  }
}
