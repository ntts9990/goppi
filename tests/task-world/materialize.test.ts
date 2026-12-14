import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { lstatSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs"
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { devNull, tmpdir } from "node:os"
import { join, relative } from "node:path"

import { afterAll, afterEach, describe, expect, it } from "vitest"
import {
  inspectTaskWorldExposure,
  materializeTaskWorld,
} from "../../src/application/task-world/materialize.js"
import { runWorldCli } from "../../src/cli/world.js"
import {
  findTrustedGitExecutable,
  readOnlyGitEnvironment,
} from "../../src/evalset/git-executable.js"

const temporaryRoots: string[] = []
const fixtureGitHome = mkdtempSync(join(tmpdir(), "goppi-world-git-home-"))
const fixtureGitXdgHome = join(fixtureGitHome, ".config")
mkdirSync(fixtureGitXdgHome)

afterAll(async () => {
  await rm(fixtureGitHome, { recursive: true, force: true })
})

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  )
})

describe("exact base-only task workspace", () => {
  it("keeps fixture CRLF blobs when global Git would normalize them", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-world-git-config-"))
    temporaryRoots.push(root)
    const repository = join(root, "source")
    const config = join(root, "gitconfig")
    await mkdir(repository)
    await writeFile(config, "[core]\n\tautocrlf = input\n")
    const environment = { ...process.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_SYSTEM: config }
    expect(
      execFileSync("git", ["config", "--global", "--get", "core.autocrlf"], {
        encoding: "utf8",
        env: environment,
      }).trim(),
    ).toBe("input")
    git(repository, ["init", "-q"], environment)
    await writeFile(join(repository, "fixture.ts"), "x\r\n")
    git(repository, ["add", "fixture.ts"], environment)
    expect(git(repository, ["cat-file", "-p", ":fixture.ts"], environment)).toBe("x\r\n")
  })

  it("keeps fixture CRLF blobs when home attributes would normalize them", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-world-home-attributes-"))
    temporaryRoots.push(root)
    const repository = join(root, "source")
    const home = join(root, "home")
    const xdg = join(home, ".config")
    await mkdir(repository)
    await mkdir(join(xdg, "git"), { recursive: true })
    await writeFile(join(xdg, "git", "attributes"), "*.ts text eol=lf\n")
    const environment = {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: xdg,
      GIT_CONFIG_GLOBAL: devNull,
      GIT_CONFIG_NOSYSTEM: "1",
    }
    git(repository, ["init", "-q"], environment)
    await writeFile(join(repository, "fixture.ts"), "x\r\n")
    git(repository, ["add", "fixture.ts"], environment)
    expect(git(repository, ["cat-file", "-p", ":fixture.ts"], environment)).toBe("x\r\n")
  })

  it("lists every base blob for operator review without clearing leakage", async () => {
    const { root, repository, base, fix } = await repositoryFixture()
    const before = git(repository, ["status", "--porcelain=v1"])
    const request = materializeRequest(repository, fix, join(root, "unused-output"))

    const exposure = inspectTaskWorldExposure(request.draft)

    expect(exposure).toMatchObject({
      schema: "goppi.task_world_exposure.v1",
      base_commit: base,
      base_tree_oid: git(repository, ["rev-parse", `${base}^{tree}`]).trim(),
      review_status: "human_content_review_required",
      answer_leakage_review: "not_performed",
      host_filesystem_scope: "not_assessed",
      file_count: 5,
    })
    expect(exposure.files.map((file) => file.path)).toEqual([
      ".gitignore",
      ".goppi/held.txt",
      "assets/bytes.bin",
      "src/assessment.ts",
      "src/my file.ts",
    ])
    const binary = exposure.files.find((file) => file.path === "assets/bytes.bin")
    expect(binary?.sha256).toBe(
      `sha256:${createHash("sha256")
        .update(Buffer.from([0xff, 0, 0xfe]))
        .digest("hex")}`,
    )
    expect(exposure.byte_count).toBe(exposure.files.reduce((sum, file) => sum + file.size_bytes, 0))
    expect(JSON.stringify(exposure)).not.toContain(fix)
    expect(JSON.stringify(exposure)).not.toContain("REFERENCE_ONLY")
    expect(JSON.stringify(exposure)).not.toContain("tracked despite ignore")
    expect(git(repository, ["status", "--porcelain=v1"])).toBe(before)
  })

  it("preserves ignored tracked and binary blobs without importing the reference fix", async () => {
    const { root, repository, base, fix } = await repositoryFixture()
    const output = join(root, "agent-workspace")
    const before = git(repository, ["status", "--porcelain=v1"])

    const receipt = materializeTaskWorld(materializeRequest(repository, fix, output))

    expect(receipt).toMatchObject({
      schema: "goppi.task_world_workspace_receipt.v1",
      workspace_path: await realpath(output),
      base_commit: base,
      base_tree_oid: git(repository, ["rev-parse", `${base}^{tree}`]).trim(),
      reference_fix_object: "absent",
      source_remote: "none",
      answer_leakage_review: "not_performed",
      filesystem_isolation: "not_established",
      context_delivery: "not_attempted",
    })
    expect(git(output, ["rev-parse", "HEAD^{tree}"]).trim()).toBe(receipt.base_tree_oid)
    expect(git(output, ["status", "--porcelain=v1"])).toBe("")
    expect(git(output, ["remote"])).toBe("")
    expect(git(output, ["ls-files", ".goppi/held.txt"]).trim()).toBe(".goppi/held.txt")
    expect(await readFile(join(output, ".goppi/held.txt"), "utf8")).toBe("tracked despite ignore\n")
    expect(await readFile(join(output, "assets/bytes.bin"))).toEqual(Buffer.from([0xff, 0, 0xfe]))
    expect(await readFile(join(output, "src/my file.ts"), "utf8")).toContain("ordinary path")
    expect(await readFile(join(output, "src/assessment.ts"), "utf8")).not.toContain(
      "REFERENCE_ONLY",
    )
    expect(
      spawnSync("git", ["-C", output, "cat-file", "-e", `${fix}^{commit}`], {
        env: fixtureGitEnvironment(),
      }).status,
    ).not.toBe(0)
    await expect(readFile(join(output, ".git/FETCH_HEAD"))).rejects.toMatchObject({
      code: "ENOENT",
    })
    await expect(readFile(join(output, ".git/objects/info/alternates"))).rejects.toMatchObject({
      code: "ENOENT",
    })
    expect(git(repository, ["status", "--porcelain=v1"])).toBe(before)
  })

  it("rejects an existing output and a path inside the source without changing either", async () => {
    const { root, repository, fix } = await repositoryFixture()
    const existing = join(root, "existing")
    await mkdir(existing)
    await writeFile(join(existing, "marker.txt"), "keep\n")
    expect(() => materializeTaskWorld(materializeRequest(repository, fix, existing))).toThrowError(
      expect.objectContaining({ code: "output_invalid" }),
    )
    expect(await readFile(join(existing, "marker.txt"), "utf8")).toBe("keep\n")
    expect(() =>
      materializeTaskWorld(materializeRequest(repository, fix, join(repository, "nested"))),
    ).toThrowError(expect.objectContaining({ code: "output_invalid" }))
  })

  it("creates an exact workspace for an empty historical base tree", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-world-empty-"))
    temporaryRoots.push(root)
    const repository = join(root, "source")
    await mkdir(repository)
    git(repository, ["init", "-q"])
    git(repository, ["config", "user.name", "Task World Test"])
    git(repository, ["config", "user.email", "task-world@example.invalid"])
    git(repository, ["commit", "--allow-empty", "-qm", "empty base"])
    const base = git(repository, ["rev-parse", "HEAD"]).trim()
    await writeFile(join(repository, "first.ts"), "export const first = true\n")
    git(repository, ["add", "first.ts"])
    git(repository, ["commit", "-qm", "fix"])
    const fix = git(repository, ["rev-parse", "HEAD"]).trim()
    const output = join(root, "workspace")

    const receipt = materializeTaskWorld(materializeRequest(repository, fix, output))
    expect(receipt).toMatchObject({
      base_commit: base,
      base_tree_oid: git(repository, ["rev-parse", `${base}^{tree}`]).trim(),
      file_count: 0,
      byte_count: 0,
      reference_fix_object: "absent",
    })
    expect(git(output, ["rev-parse", "HEAD^{tree}"]).trim()).toBe(receipt.base_tree_oid)
    expect(git(output, ["status", "--porcelain=v1"])).toBe("")
  })

  it("refuses a base tree symlink before making an output directory", async () => {
    const { root, repository, fix } = await repositoryFixture(true)
    const output = join(root, "unsafe-output")
    expect(() => materializeTaskWorld(materializeRequest(repository, fix, output))).toThrowError(
      expect.objectContaining({ code: "unsupported_tree_entry" }),
    )
    expect(() =>
      inspectTaskWorldExposure(materializeRequest(repository, fix, output).draft),
    ).toThrowError(expect.objectContaining({ code: "unsupported_tree_entry" }))
    await expect(readFile(join(output, "src/assessment.ts"))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("rejects case-folded Git admin paths before Git can read their config", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-world-git-admin-"))
    temporaryRoots.push(root)
    const repository = join(root, "source")
    await mkdir(repository)
    git(repository, ["init", "-q"])
    git(repository, ["config", "user.name", "Task World Test"])
    git(repository, ["config", "user.email", "task-world@example.invalid"])
    const sentinel = join(root, "admin-config-ran")
    const configBlob = gitInput(
      repository,
      ["hash-object", "-w", "--stdin"],
      `[core]\nfsmonitor = touch ${sentinel}\n`,
    ).trim()
    const adminTree = gitInput(repository, ["mktree"], `100644 blob ${configBlob}\tconfig\n`).trim()
    const baseTree = gitInput(repository, ["mktree"], `040000 tree ${adminTree}\t.GIT\n`).trim()
    const base = git(repository, ["commit-tree", baseTree, "-m", "base"]).trim()
    const fix = git(repository, ["commit-tree", baseTree, "-p", base, "-m", "fix"]).trim()
    const output = join(root, "output")

    expect(() => materializeTaskWorld(materializeRequest(repository, fix, output))).toThrowError(
      expect.objectContaining({ code: "unsupported_tree_entry" }),
    )
    await expect(readFile(join(output, ".GIT/config"))).rejects.toMatchObject({ code: "ENOENT" })
    await expect(readFile(sentinel)).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("leaves a named partial output when attributes prevent an exact tree", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-world-attributes-"))
    temporaryRoots.push(root)
    const repository = join(root, "source")
    await mkdir(repository)
    git(repository, ["init", "-q"])
    git(repository, ["config", "user.name", "Task World Test"])
    git(repository, ["config", "user.email", "task-world@example.invalid"])
    await mkdir(join(repository, "src"))
    await writeFile(join(repository, "src/assessment.ts"), "export const assessmentShow = 1\r\n")
    git(repository, ["add", "src/assessment.ts"])
    git(repository, ["commit", "-qm", "source before attributes"])
    await writeFile(join(repository, ".gitattributes"), "src/*.ts text eol=lf\n")
    git(repository, ["add", ".gitattributes"])
    git(repository, ["commit", "-qm", "add normalization policy"])
    await writeFile(join(repository, "src/new.ts"), "export const newValue = 2\n")
    git(repository, ["add", "src/new.ts"])
    git(repository, ["commit", "-qm", "fix"])
    const fix = git(repository, ["rev-parse", "HEAD"]).trim()
    const output = join(root, "partial")

    expect(() => materializeTaskWorld(materializeRequest(repository, fix, output))).toThrowError(
      expect.objectContaining({
        code: "tree_mismatch",
        partialOutputDirectory: join(await realpath(root), "partial"),
      }),
    )
    expect(await readFile(join(output, "src/assessment.ts"), "utf8")).toContain("\r\n")
  })

  // Goppi builds the history in a staging Git directory and renames it into place; the published
  // .git must be the one the same Git and environment build in the workspace itself.
  it("publishes the .git that the same Git builds in the workspace itself", async () => {
    const { root, repository, fix } = await repositoryFixture()
    const output = join(root, "staged")
    const receipt = materializeTaskWorld(materializeRequest(repository, fix, output))
    const reference = join(root, "in-place")
    await cp(output, reference, { recursive: true, filter: (path) => !path.endsWith("/.git") })
    const trusted = findTrustedGitExecutable() ?? "git"
    for (const args of [
      ["-c", "init.templateDir=", "init", "-q"],
      ["add", "-f", "--all", "--", "."],
      ["write-tree"],
      ["commit", "--allow-empty", "-qm", "base-only task world"],
    ])
      execFileSync(trusted, ["--no-replace-objects", "--no-lazy-fetch", "--no-pager", ...args], {
        cwd: reference,
        env: {
          ...readOnlyGitEnvironment(),
          GIT_AUTHOR_NAME: "Goppi task world",
          GIT_AUTHOR_EMAIL: "task-world@goppi.invalid",
          GIT_COMMITTER_NAME: "Goppi task world",
          GIT_COMMITTER_EMAIL: "task-world@goppi.invalid",
        },
      })

    expect(await readFile(join(output, ".git/config"), "utf8")).toBe(
      await readFile(join(reference, ".git/config"), "utf8"),
    )
    expect(gitDirectoryLayout(output)).toEqual(gitDirectoryLayout(reference))
    expect(git(output, ["ls-files", "-s"])).toBe(git(reference, ["ls-files", "-s"]))
    expect(git(output, ["rev-parse", "HEAD^{tree}"]).trim()).toBe(receipt.base_tree_oid)
    expect(git(output, ["status", "--porcelain=v1"])).toBe("")
    expect(readdirSync(root).filter((name) => name.endsWith(".git.tmp"))).toEqual([])
  })

  it("exposes one CLI command with a receipt and refuses a missing output", async () => {
    const { root, repository, fix } = await repositoryFixture()
    const output = join(root, "cli-workspace")
    const stdout: string[] = []
    const stderr: string[] = []
    const args = [
      "materialize",
      "--repo",
      repository,
      "--fix",
      fix,
      "--problem",
      "assessment show is damaged",
      "--action",
      "run assessment show",
      "--expected",
      "show reports pending review",
    ]
    const context = {
      cwd: repository,
      stdout: (text: string) => stdout.push(text),
      stderr: (text: string) => stderr.push(text),
    }
    expect(runWorldCli([...args, "--output", output], context)).toBe(0)
    expect(JSON.parse(stdout.join(""))).toMatchObject({
      workspace_path: await realpath(output),
      reference_fix_object: "absent",
    })
    expect(runWorldCli(args, context)).toBe(3)
    expect(stderr.join("")).toContain("world_usage_invalid")
    stdout.length = 0
    stderr.length = 0
    expect(runWorldCli(["exposure", ...args.slice(1)], context)).toBe(0)
    expect(JSON.parse(stdout.join(""))).toMatchObject({
      review_status: "human_content_review_required",
      answer_leakage_review: "not_performed",
    })
    expect(runWorldCli(["exposure", ...args.slice(1), "--view", "agent"], context)).toBe(3)
    expect(stderr.join("")).toContain("world_usage_invalid")
  })
})

/** Each `.git` entry's path and permission bits, without the object names a commit date decides. */
function gitDirectoryLayout(workspace: string): readonly string[] {
  const root = join(workspace, ".git")
  const entries: string[] = []
  const walk = (directory: string) => {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name)
      const relativePath = relative(root, path)
      if (/^objects\/[0-9a-f]{2}(\/|$)/u.test(relativePath)) continue
      const stats = lstatSync(path)
      entries.push(`${relativePath} ${(stats.mode & 0o7777).toString(8)}`)
      if (stats.isDirectory()) walk(path)
    }
  }
  walk(root)
  return entries
}

function materializeRequest(repository: string, fix: string, output: string) {
  return {
    schema: "goppi.task_world_materialize_request.v1",
    draft: {
      schema: "goppi.task_world_draft_request.v1",
      repository_path: repository,
      fix_commit: fix,
      problem: "assessment show marks a pending assessment as damaged evidence",
      action: "run assessment show on a prepared assessment",
      expected: "show reports pending review without launching a verifier",
    },
    output_directory: output,
  }
}

async function repositoryFixture(withSymlink = false): Promise<{
  root: string
  repository: string
  base: string
  fix: string
}> {
  const root = await mkdtemp(join(tmpdir(), "goppi-world-materialize-"))
  temporaryRoots.push(root)
  const repository = join(root, "source")
  await mkdir(repository)
  git(repository, ["init", "-q"])
  git(repository, ["config", "user.name", "Task World Test"])
  git(repository, ["config", "user.email", "task-world@example.invalid"])
  await mkdir(join(repository, "src"))
  await mkdir(join(repository, ".goppi"))
  await mkdir(join(repository, "assets"))
  await writeFile(join(repository, ".gitignore"), ".goppi/\n")
  await writeFile(join(repository, ".goppi/held.txt"), "tracked despite ignore\n")
  await writeFile(join(repository, "assets/bytes.bin"), Buffer.from([0xff, 0, 0xfe]))
  await writeFile(
    join(repository, "src/assessment.ts"),
    "export const assessmentShow = 'damaged'\n",
  )
  await writeFile(join(repository, "src/my file.ts"), "export const note = 'ordinary path'\n")
  if (withSymlink) await symlink("../assets/bytes.bin", join(repository, "src/link.ts"))
  git(repository, ["add", "-f", "."])
  git(repository, ["commit", "-qm", "base"])
  const base = git(repository, ["rev-parse", "HEAD"]).trim()
  await writeFile(
    join(repository, "src/assessment.ts"),
    "export const assessmentShow = 'pending'\n// REFERENCE_ONLY\n",
  )
  git(repository, ["add", "src/assessment.ts"])
  git(repository, ["commit", "-qm", "fix"])
  const fix = git(repository, ["rev-parse", "HEAD"]).trim()
  return { root, repository, base, fix }
}

function fixtureGitEnvironment(environment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...environment,
    HOME: fixtureGitHome,
    XDG_CONFIG_HOME: fixtureGitXdgHome,
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
  }
}

function git(repository: string, args: readonly string[], environment?: NodeJS.ProcessEnv): string {
  return execFileSync("git", ["-C", repository, ...args], {
    encoding: "utf8",
    env: fixtureGitEnvironment(environment),
  })
}

function gitInput(repository: string, args: readonly string[], input: string): string {
  return execFileSync("git", ["-C", repository, ...args], {
    encoding: "utf8",
    input,
    env: fixtureGitEnvironment(),
  })
}
