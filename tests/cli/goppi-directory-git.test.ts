import { execFileSync } from "node:child_process"
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { join } from "node:path"

import { describe, expect, it } from "vitest"
import { loadLocalIntegrityKey } from "../../src/application/live-execution/integrity-key.js"
import { runCli } from "../../src/cli/run.js"
import { writeImmutableProjectJson } from "../../src/project/immutable-artifacts.js"
import { createNativeAttemptStore } from "../../src/runtime/native-store.js"
import { temporaryDirectory } from "../support/temporary-directory.js"

const IGNORE = ".goppi/.gitignore"
const READERS = [
  ["doctor", "--json"],
  ["run", "list", "--json-envelope"],
  ["config", "migrate", "--check", "--json-envelope"],
  ["config", "identity", "show", "--json-envelope"],
  ["evalset", "inspect", "--json-envelope"],
]

describe("Git and the .goppi directory", () => {
  it("keeps keys and hidden cases out of git add in a new project", async () => {
    const root = await gitRepository()
    const init = await initialized(root)
    expect(init.created).toContain(IGNORE)
    await syntheticSecrets(root)

    expect(await readFile(join(root, IGNORE), "utf8")).toBe("*\n")
    expect((await lstat(join(root, IGNORE))).mode & 0o777).toBe(0o600)
    expect(git(root, "add", "-A", "-n", ".")).not.toContain(".goppi/")
    // Only a plain add is stopped: the user can still commit a file on purpose.
    expect(git(root, "add", "-f", "-n", ".goppi/config.json")).toContain(".goppi/config.json")
    expect((await initialized(root)).existing).toContain(IGNORE)
  })

  it("writes the file before anything else in .goppi, whichever command writes first", async () => {
    const root = await gitRepository()
    await createNativeAttemptStore(root)
    expect(git(root, "add", "-A", "-n", ".")).toBe("")
  })

  it("adds the file to an older project with the next write, not with a read", async () => {
    const root = await gitRepository()
    await initialized(root)
    await rm(join(root, IGNORE))
    const before = await tree(root)
    for (const reader of READERS) {
      await cli(root, reader)
      expect(await tree(root), reader.join(" ")).toEqual(before)
    }
    expect(git(root, "add", "-A", "-n", ".")).toContain(".goppi/config.json")
    expect(await gitChecks(root)).toMatchObject([
      {
        code: "GOPPI_DIRECTORY_NOT_IGNORED",
        status: "advisory",
        fix_guide: expect.stringContaining("Add the line .goppi/ to the .gitignore"),
      },
    ])

    await cli(root, ["config", "identity", "activate", "--json-envelope"])
    expect(await readFile(join(root, IGNORE), "utf8")).toBe("*\n")
    expect(git(root, "add", "-A", "-n", ".")).not.toContain(".goppi/")
  })

  it("adds the file when a command only writes into directories that exist", async () => {
    const root = await gitRepository()
    await initialized(root)
    await rm(join(root, IGNORE))
    await writeImmutableProjectJson(
      root,
      ".goppi/evidence/record.json",
      { synthetic: true },
      { parent: "require_existing" },
    )
    expect(git(root, "add", "-A", "-n", ".")).not.toContain(".goppi/")
  })

  it.each(["", "!evidence\n"])("keeps the user's own file with content %j", async (content) => {
    const root = await gitRepository()
    await mkdir(join(root, ".goppi"), { mode: 0o700 })
    await writeFile(join(root, IGNORE), content)
    await chmod(join(root, IGNORE), 0o644)
    const before = await lstat(join(root, IGNORE), { bigint: true })

    // `.goppi/` without an identity reads as an older project, which init also accepts.
    expect((await initialized(root)).existing).toContain(IGNORE)

    expect(await readFile(join(root, IGNORE), "utf8")).toBe(content)
    const after = await lstat(join(root, IGNORE), { bigint: true })
    expect([after.ino, after.mode, after.mtimeNs]).toEqual([
      before.ino,
      before.mode,
      before.mtimeNs,
    ])
  })

  it("keeps the user's own link and does not write through it", async () => {
    const root = await gitRepository()
    await mkdir(join(root, ".goppi"), { mode: 0o700 })
    await symlink("../shared-rules", join(root, IGNORE))
    await initialized(root)
    expect(await readlink(join(root, IGNORE))).toBe("../shared-rules")
    expect(await readdir(root)).not.toContain("shared-rules")
  })

  it("writes nothing through a linked .goppi", async () => {
    const root = await gitRepository()
    const elsewhere = await temporaryDirectory("goppi-linked-")
    await symlink(elsewhere, join(root, ".goppi"))
    await mkdir(join(root, "harness"))
    const { exit } = await cli(root, ["init", "--target", "harness", "--json-envelope"])
    expect(exit).not.toBe(0)
    expect(await readdir(elsewhere)).toEqual([])
  })
})

describe("doctor and files of .goppi that Git tracks", () => {
  it("names the files and what to do, and keeps the project ready", async () => {
    const root = await gitRepository()
    await initialized(root)
    expect(await gitChecks(root)).toEqual([
      { category: "project", code: "GOPPI_DIRECTORY_NOT_TRACKED", status: "pass" },
    ])
    git(root, "add", "-f", ".goppi/config.json", ".goppi/policy.json")

    const [check, ...rest] = await gitChecks(root)
    expect(rest).toEqual([])
    expect(check).toMatchObject({
      code: "GOPPI_DIRECTORY_TRACKED",
      status: "advisory",
      detail: 2,
    })
    for (const step of [
      "Copy .goppi/",
      "git rm -r --cached .goppi",
      "older commit",
      "from the history",
      "as known to them",
    ])
      expect(check?.fix_guide).toContain(step)
    const human = await cli(root, ["doctor", "--human"])
    expect(human).toMatchObject({ exit: 0 })
    expect(human.stdout).toContain("ADVISORY GOPPI_DIRECTORY_TRACKED")

    // The advice works: the files leave the index, stay on disk and do not come back.
    git(root, "rm", "-r", "-q", "--cached", ".goppi")
    git(root, "add", "-A", ".")
    expect(await gitChecks(root)).toMatchObject([{ code: "GOPPI_DIRECTORY_NOT_TRACKED" }])
    expect(await readdir(join(root, ".goppi"))).toContain("config.json")
  })

  it("reports a project in a folder of the repository, and one without its config", async () => {
    const repository = await gitRepository()
    const root = join(repository, "packages", "agent")
    await mkdir(root, { recursive: true })
    await initialized(root)
    git(root, "add", "-f", ".goppi")
    await rename(join(root, ".goppi"), join(root, "moved"))
    expect(await gitChecks(root)).toMatchObject([{ code: "GOPPI_DIRECTORY_TRACKED" }])
  })

  it("does not pass a linked .goppi or one that is a repository of its own", async () => {
    const linked = await gitRepository()
    await mkdir(join(linked, "store"))
    await writeFile(join(linked, "store/key.json"), "{}")
    await symlink("store", join(linked, ".goppi"))
    git(linked, "add", "-A")
    expect(await gitChecks(linked)).toMatchObject([{ code: "GOPPI_DIRECTORY_GIT_UNCHECKED" }])

    const nested = await gitRepository()
    await initialized(nested)
    const inner = join(nested, ".goppi")
    git(inner, "init", "-q")
    git(inner, "add", "-f", "config.json")
    git(inner, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "inner")
    git(nested, "add", "-f", ".goppi")
    expect(await gitChecks(nested)).toMatchObject([{ code: "GOPPI_DIRECTORY_TRACKED" }])
  })

  it("says nothing outside a repository and for the user's own tracked ignore file", async () => {
    const plain = await temporaryDirectory("goppi-no-git-")
    await initialized(plain)
    expect(await gitChecks(plain)).toEqual([])

    const root = await gitRepository()
    await initialized(root)
    await writeFile(join(root, IGNORE), "*\n!.gitignore\n")
    expect(await gitChecks(root)).toMatchObject([{ code: "GOPPI_DIRECTORY_NOT_TRACKED" }])
    git(root, "add", ".goppi")
    expect(await gitChecks(root)).toMatchObject([{ code: "GOPPI_DIRECTORY_NOT_TRACKED" }])
  })

  it("says that it could not check when Git cannot read the repository", async () => {
    const root = await gitRepository()
    await initialized(root)
    await writeFile(join(root, ".git", "index"), "not an index")
    expect(await gitChecks(root)).toMatchObject([
      {
        code: "GOPPI_DIRECTORY_GIT_UNCHECKED",
        status: "advisory",
        fix_guide: expect.stringContaining("git ls-files .goppi"),
      },
    ])
  })
})

async function gitRepository(): Promise<string> {
  const root = await temporaryDirectory("goppi-git-")
  git(root, "init", "-q")
  return root
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { PATH: process.env["PATH"], GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  })
}

async function initialized(root: string) {
  await mkdir(join(root, "harness"), { recursive: true })
  const { exit, stdout } = await cli(root, ["init", "--target", "harness", "--json"])
  expect(exit).toBe(0)
  return JSON.parse(stdout) as { created: string[]; existing: string[] }
}

/** Both signing keys, made by their owners, and a synthetic hidden case. */
async function syntheticSecrets(root: string): Promise<void> {
  await loadLocalIntegrityKey(root, { create: true })
  await createNativeAttemptStore(root)
  await writeFile(join(root, ".goppi/evalset/private/case.json"), '{"synthetic":true}\n')
}

async function gitChecks(root: string) {
  const { stdout } = await cli(root, ["doctor", "--json"])
  const checks: { code: string; fix_guide?: string }[] = JSON.parse(stdout).checks
  return checks.filter(({ code }) => /GIT|TRACKED|IGNORED/u.test(code))
}

/** Every path with its identity, size and change time. */
async function tree(root: string): Promise<string[]> {
  const paths = await readdir(join(root, ".goppi"), { recursive: true })
  return Promise.all(
    [".", ...paths].sort().map(async (path) => {
      const { ino, size, ctimeNs } = await lstat(join(root, ".goppi", path), { bigint: true })
      return [path, ino, size, ctimeNs].join(" ")
    }),
  )
}

async function cli(root: string, args: readonly string[]) {
  let stdout = ""
  const exit = await runCli(args, {
    cwd: root,
    env: { PATH: process.env["PATH"] },
    platform: process.platform,
    nodeVersion: process.versions.node,
    stdout: (value: string) => {
      stdout += value
    },
    stderr: () => {},
  })
  return { exit, stdout }
}
