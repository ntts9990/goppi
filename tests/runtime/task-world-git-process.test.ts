import { readFileSync } from "node:fs"
import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { hasWorkspaceGitObject, runWorkspaceGit } from "../../src/runtime/task-world-git-process.js"

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

/** A stand-in Git that writes these bytes to stdout and exits 0. */
async function gitWriting(bytes: Uint8Array): Promise<Readonly<{ git: string; cwd: string }>> {
  const root = await mkdtemp(join(tmpdir(), "goppi-workspace-git-"))
  roots.push(root)
  const octal = [...bytes].map((byte) => `\\${byte.toString(8).padStart(3, "0")}`).join("")
  const git = join(root, "git")
  await writeFile(git, `#!/bin/sh\nprintf '${octal}'\n`)
  await chmod(git, 0o700)
  return { git, cwd: root }
}

/** A stand-in Git that records its working directory and arguments, NUL-terminated, and exits 0. */
async function gitRecording(): Promise<Readonly<{ git: string; root: string; record: string }>> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "goppi-workspace-git-argv-")))
  roots.push(root)
  const record = join(root, "argv")
  const git = join(root, "git")
  await writeFile(git, `#!/bin/sh\nprintf '%s\\0' "$PWD" "$@" > '${record}'\n`)
  await chmod(git, 0o700)
  return { git, root, record }
}

function workspace(root: string) {
  return { gitDirectory: join(root, ".git"), workTree: root }
}

describe.skipIf(process.platform === "win32")("workspace Git output", () => {
  it("is the exact UTF-8 text Git wrote, NUL-separated paths included", async () => {
    const { git, cwd } = await gitWriting(Buffer.from("100644 e69d 0\tsrc/가.js\0"))
    expect(runWorkspaceGit(git, workspace(cwd), ["ls-files", "-s", "-z"])).toBe(
      "100644 e69d 0\tsrc/가.js\0",
    )
  })

  it("fails closed on a path that is not UTF-8, never naming it with U+FFFD", async () => {
    const { git, cwd } = await gitWriting(
      Buffer.concat([Buffer.from("100644 e69d 0\tsrc/"), Buffer.of(0xff), Buffer.from(".js\0")]),
    )
    expect(() => runWorkspaceGit(git, workspace(cwd), ["ls-files", "-s", "-z"])).toThrow(
      "Git workspace command output is not UTF-8",
    )
  })
})

// Git discovers a repository from its working directory unless `--git-dir` names one, and then
// follows that directory's config, hooks and attributes; so every call names the Git directory.
describe.skipIf(process.platform === "win32")("workspace Git directory", () => {
  it("names the Git directory and work tree on every call and runs in the work tree", async () => {
    const { git, root, record } = await gitRecording()
    runWorkspaceGit(git, workspace(root), ["write-tree"])
    expect(readFileSync(record, "utf8").split("\0").slice(0, -1)).toEqual([
      root,
      "--no-replace-objects",
      "--no-lazy-fetch",
      "--no-pager",
      `--git-dir=${root}/.git`,
      `--work-tree=${root}`,
      "write-tree",
    ])

    expect(hasWorkspaceGitObject(git, workspace(root), "f".repeat(40))).toBe(true)
    expect(readFileSync(record, "utf8").split("\0").slice(0, -1)).toEqual([
      root,
      "--no-replace-objects",
      "--no-lazy-fetch",
      `--git-dir=${root}/.git`,
      `--work-tree=${root}`,
      "cat-file",
      "-e",
      `${"f".repeat(40)}^{commit}`,
    ])
  })

  it("runs a Git directory without a work tree beside it, with no work tree option", async () => {
    const { git, root, record } = await gitRecording()
    const gitDirectory = join(root, "inspect.git")
    runWorkspaceGit(git, { gitDirectory, workTree: null }, ["rev-parse", "HEAD^{tree}"])
    expect(readFileSync(record, "utf8").split("\0").slice(0, -1)).toEqual([
      root,
      "--no-replace-objects",
      "--no-lazy-fetch",
      "--no-pager",
      `--git-dir=${gitDirectory}`,
      "rev-parse",
      "HEAD^{tree}",
    ])
  })
})

// A call that reads objects Goppi did not write names a limit for one allocation.
describe.skipIf(process.platform === "win32")("workspace Git allocation limit", () => {
  /** A stand-in Git that prints the limit it was given and exits 0. */
  async function gitPrintingLimit(): Promise<Readonly<{ git: string; cwd: string }>> {
    const root = await mkdtemp(join(tmpdir(), "goppi-workspace-git-limit-"))
    roots.push(root)
    const git = join(root, "git")
    await writeFile(git, `#!/bin/sh\nprintf '%s' "$GIT_ALLOC_LIMIT"\n`)
    await chmod(git, 0o700)
    return { git, cwd: root }
  }

  it("gives Git the limit in bytes, and Git's own value for no limit without one", async () => {
    const { git, cwd } = await gitPrintingLimit()
    expect(runWorkspaceGit(git, workspace(cwd), ["x"], { allocationLimitBytes: 1_048_576 })).toBe(
      "1048576",
    )
    expect(runWorkspaceGit(git, workspace(cwd), ["x"])).toBe("0")
  })

  it.each([0, -1, 1.5, Number.NaN])("refuses the limit %s before it starts Git", async (limit) => {
    const { git, cwd } = await gitPrintingLimit()
    expect(() =>
      runWorkspaceGit(git, workspace(cwd), ["x"], { allocationLimitBytes: limit }),
    ).toThrow("Git allocation limit is invalid")
  })
})
