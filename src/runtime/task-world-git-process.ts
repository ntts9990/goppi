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
 *
 * `allocationLimitBytes` is for a call that reads objects Goppi did not write, such as a submitted
 * pack: Git then refuses one allocation above the limit (`GIT_ALLOC_LIMIT`, `wrapper.c`
 * `memory_limit_check`), so a small pack whose delta or object header claims a huge object ends
 * the call instead of filling the host's memory. Measured with Git 2.53.0 (2026-12-22):
 * `git bundle unbundle` of a 3 MB blob under a 1 MiB limit fails in `index-pack` with
 * "attempting to allocate 3000001 over limit 1048576".
 */
export function runWorkspaceGit(
  git: string,
  directory: TaskWorldGitDirectory,
  args: readonly string[],
  options: Readonly<{ allocationLimitBytes?: number }> = {},
): string {
  const { location, cwd } = locate(directory)
  const limit = options.allocationLimitBytes
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))
    throw new TypeError("Git allocation limit is invalid")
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
        // 0 is Git's own value for no limit.
        GIT_ALLOC_LIMIT: String(limit ?? 0),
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
