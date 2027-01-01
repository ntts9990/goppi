import { execFileSync } from "node:child_process"
import { access, chmod, mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { findInstalledGitExecutable } from "../../src/evalset/git-executable.js"
import { listGitPaths } from "../../src/evalset/git-read-process.js"
import { temporaryDirectory } from "../support/temporary-directory.js"
import { gitSeam, writeStandInGit } from "../task-world/workspace-git-stand-in.js"

vi.mock("../../src/evalset/git-executable.js", async (importOriginal) =>
  (await import("../task-world/workspace-git-stand-in.js")).withGitSeam(await importOriginal()),
)

afterEach(() => {
  gitSeam.git = undefined
})

describe("a list of names from a Git too old for GIT_CONFIG_COUNT", () => {
  it("does not run the program that the repository sets as core.fsmonitor", async () => {
    const installed = findInstalledGitExecutable()
    if (installed === undefined) throw new Error("no installed Git")
    const root = await temporaryDirectory("goppi-old-git-")
    const repository = join(root, "repository")
    await mkdir(repository)
    const git = (...args: string[]) =>
      execFileSync(installed, args, {
        cwd: repository,
        env: {
          PATH: process.env["PATH"],
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        },
      })
    git("init", "-q")
    await writeFile(join(repository, "tracked"), "")
    await writeFile(join(repository, "other"), "")
    git("add", "tracked")
    const ran = join(root, "ran")
    const program = join(root, "program")
    await writeFile(program, `#!/bin/sh\necho ran >> '${ran}'\n`)
    await chmod(program, 0o700)
    git("config", "core.fsmonitor", program)
    // Git before 2.31 does not read the pairs, as this stand-in: only an argument can stop the program.
    const calls = join(root, "calls")
    gitSeam.git = await writeStandInGit(join(root, "git"), {
      git: installed,
      withoutGuards: true,
      recordArguments: calls,
    })

    expect(listGitPaths(repository, ".", "cached")).toEqual(["tracked"])
    expect(listGitPaths(repository, ".", "others")).toEqual(["other"])

    const lines = (await readFile(calls, "utf8")).trimEnd().split("\n")
    expect(lines).toHaveLength(2)
    for (const line of lines) expect(line).toMatch(/^-c core\.fsmonitor=false .*ls-files /u)
    await expect(access(ran)).rejects.toMatchObject({ code: "ENOENT" })
    // The setting is live: a plain read of the same repository runs the program.
    git("ls-files", "--others")
    expect(await readFile(ran, "utf8")).toContain("ran")
  })
})
