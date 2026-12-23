// Git without the configuration of anybody. The CLI runs with your user account, so it could change
// a Git configuration or a hook that a later Git command obeys. Each command here uses a repository
// that this file just made, and reads only the objects of your harness repository.
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { devNull } from "node:os"
import { join } from "node:path"

import { ExampleError, execute, pickEnvironment } from "./support.mjs"

const environment = {
  ...pickEnvironment(["PATH"]),
  LC_ALL: "C",
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_ATTR_NOSYSTEM: "1",
}

/** The object directory of the harness repository, after a check that it has these commits. */
export function findObjects({ directory, repo, commits }) {
  const path = ["rev-parse", "--path-format=absolute", "--git-path", "objects"]
  const { stdout } = execute("git", ["-C", repo, ...path], { env: environment })
  const objects = stdout.trimEnd()
  const { git } = makeGit(directory, objects)
  for (const commit of commits) git(["cat-file", "-e", `${commit}^{commit}`])
  return objects
}

/** Makes a repository in the new `directory`. The CLI must not run while the directory exists. */
function makeGit(directory, objects, workspace) {
  const repository = join(directory, "repository.git")
  const env = { ...environment, GIT_DIR: repository }
  const git = (args, options = {}) =>
    execute("git", args, { cwd: directory, ...options, env: { ...env, ...options.env } }).stdout
  // An empty template gives a repository without hooks.
  git(["init", "--quiet", "--template="])
  mkdirSync(join(repository, "info"), { recursive: true })
  mkdirSync(join(repository, "objects", "info"), { recursive: true })
  writeFileSync(join(repository, "objects", "info", "alternates"), `${objects}\n`)
  // Files keep their bytes, also if .gitattributes has rules for filters, line ends or encodings.
  writeFileSync(
    join(repository, "info", "attributes"),
    "* -text -eol -ident -filter -working-tree-encoding\n",
  )
  const inWorkspace = (args, options) =>
    git(args, { ...options, cwd: workspace, env: { GIT_WORK_TREE: workspace } })
  return { git, inWorkspace }
}

/** Writes the files of one commit to the new directory `workspace`, without any Git history. */
export function checkOut({ directory, objects, workspace, commit }) {
  mkdirSync(workspace)
  const { inWorkspace } = makeGit(directory, objects, workspace)
  inWorkspace(["read-tree", commit])
  inWorkspace(["checkout-index", "--all"])
}

/** The difference between the commit and the workspace as one patch. */
export function makePatch({ directory, objects, workspace, commit }) {
  if (!lstatSync(workspace).isDirectory() || realpathSync(workspace) !== workspace)
    throw new ExampleError("The workspace is no longer a directory.")
  const { git, inWorkspace } = makeGit(directory, objects, workspace)
  inWorkspace(["read-tree", commit])
  const paths = inWorkspace(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    encoding: "buffer",
  })
  // Git shows a nested repository as one directory, so the patch would not have its files.
  if (paths.includes("/\0")) throw new ExampleError("The workspace has a nested Git repository.")
  // `git add` and `git status` can start a command that a nested repository names. This does not.
  inWorkspace(["update-index", "--add", "--remove", "--replace", "-z", "--stdin"], { input: paths })
  const tree = git(["write-tree"]).trim()
  const patch = git(
    ["diff", "--binary", "--no-color", "--no-ext-diff", "--no-textconv", commit, tree],
    { encoding: "buffer" },
  )
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(patch)
  } catch {
    throw new ExampleError("The patch is not UTF-8 text.")
  }
}
