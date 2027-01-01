import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  REPO_HEAD_BUNDLE_MAX_BYTES,
  RepoHeadCaseSchema,
} from "../../../src/application/offline-assessment/repo-head-contract.js"
import {
  checkRepoHeadFiles,
  inspectRepoHeadBundle,
  RepoHeadReadUnavailable,
  readRepoHeadBundle,
  repoHeadControlFiles,
  withRepoHeadScratch,
} from "../../../src/application/offline-assessment/repo-head-intake.js"
import {
  blob,
  bundleHead,
  emptyRepository,
  fixtureGit,
  type RepoHeadFixture,
  repositoryBundle,
  treeBundle,
} from "./repo-head-fixture.js"

// Git as this host has it, or absent: the one switch for the case that no test host can show.
const host = vi.hoisted(() => ({ gitAbsent: false }))
vi.mock("../../../src/evalset/git-executable.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/evalset/git-executable.js")>()
  return {
    ...actual,
    findTrustedGitExecutable: (...args: Parameters<typeof actual.findTrustedGitExecutable>) =>
      host.gitAbsent ? undefined : actual.findTrustedGitExecutable(...args),
  }
})

let root: string
beforeEach(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), "goppi-repo-head-test-"))
  host.gitAbsent = false
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const BUILD = "#!/bin/sh\nexit 0\n"
const read = (fixture: RepoHeadFixture, buildScript = "build.sh", commit = fixture.commit) =>
  withRepoHeadScratch(async (scratch) =>
    readRepoHeadBundle({ bundle: fixture.bundle, commit, buildScript, scratch }),
  )
const refusal = async (fixture: RepoHeadFixture, buildScript?: string) => {
  const result = await read(fixture, buildScript)
  return result.kind === "refused" ? result.reason : "accepted"
}

describe("the static read of a submitted repository head", () => {
  it("reads the regular files of the commit byte for byte, with their modes", async () => {
    // The blobs are written as they are; a work tree would let Git's own attributes change them.
    const fixture = treeBundle(root, (repository) => {
      const source = fixtureGit(
        repository,
        ["mktree"],
        `100644 blob ${blob(repository, "line\r\n$Id$\n")}\tmain.txt\n`,
      ).trim()
      return [
        `100755 blob ${blob(repository, BUILD)}\tbuild.sh`,
        `100644 blob ${blob(repository, Buffer.from([0, 255, 10, 13]))}\tdata.bin`,
        // Attributes and submodule data of the submitter are files like any other: nothing reads
        // them as instructions, so the bytes of the other files stay as committed.
        `100644 blob ${blob(repository, "* text eol=lf ident filter=submitted\n")}\t.gitattributes`,
        `100644 blob ${blob(repository, '[submodule "x"]\n\tpath = x\n\turl = ../x\n')}\t.gitmodules`,
        `040000 tree ${source}\tsrc`,
      ]
    })
    const result = await read(fixture)
    if (result.kind !== "accepted") throw new Error(result.reason)
    expect(
      Object.fromEntries(
        result.files.map(({ path, mode, bytes }) => [
          path,
          [mode, Buffer.from(bytes).toString("latin1")],
        ]),
      ),
    ).toEqual({
      ".gitattributes": ["100644", "* text eol=lf ident filter=submitted\n"],
      ".gitmodules": ["100644", '[submodule "x"]\n\tpath = x\n\turl = ../x\n'],
      "build.sh": ["100755", BUILD],
      "data.bin": ["100644", "\u0000\u00ff\n\r"],
      "src/main.txt": ["100644", "line\r\n$Id$\n"],
    })
  })

  it("runs no hook and no configured command of the repository the bundle came from", async () => {
    const marker = join(root, "ran")
    const repository = emptyRepository(root)
    const script = join(root, "hook.sh")
    writeFileSync(script, `#!/bin/sh\necho ran >> '${marker}'\n`, { mode: 0o755 })
    for (const hook of ["post-checkout", "reference-transaction", "post-index-change"])
      writeFileSync(
        join(repository, ".git", "hooks", hook),
        `#!/bin/sh\necho ran >> '${marker}'\n`,
        {
          mode: 0o755,
        },
      )
    writeFileSync(join(repository, "build.sh"), BUILD, { mode: 0o755 })
    writeFileSync(join(repository, ".gitattributes"), "* filter=submitted\n")
    fixtureGit(repository, ["add", "--all"])
    fixtureGit(repository, ["commit", "-q", "-m", "submission"])
    for (const [key, value] of [
      ["core.fsmonitor", script],
      ["filter.submitted.smudge", script],
      ["filter.submitted.clean", script],
      ["core.hooksPath", join(repository, ".git", "hooks")],
    ] as const)
      fixtureGit(repository, ["config", key, value])
    const fixture = bundleHead(repository)
    // Making the fixture ran the hooks of the source repository; the read must run none.
    rmSync(marker, { force: true })
    expect((await read(fixture)).kind).toBe("accepted")
    expect(existsSync(marker)).toBe(false)
  })

  it("leaves nothing on the host after the read", async () => {
    const fixture = repositoryBundle(root, { "build.sh*": BUILD })
    // The read gets its own temporary directory. Other tests make and remove files in the shared
    // one at the same time, so its content shows nothing about this read.
    const temporary = join(root, "temporary")
    mkdirSync(temporary)
    vi.stubEnv("TMPDIR", temporary)
    let seen = ""
    try {
      await withRepoHeadScratch(async (scratch) => {
        seen = scratch
        expect(readRepoHeadBundle({ ...fixture, buildScript: "build.sh", scratch }).kind).toBe(
          "accepted",
        )
        expect(readdirSync(temporary)).toEqual([basename(scratch)])
      })
    } finally {
      vi.unstubAllEnvs()
    }
    expect(dirname(seen)).toBe(temporary)
    expect(readdirSync(temporary)).toEqual([])
  })

  it.each([
    ["bundle format version 3", ["bundle", "create", "--version=3", "out.bundle", "HEAD"]],
    ["a reference that is not HEAD", ["bundle", "create", "out.bundle", "main"]],
    ["two references", ["bundle", "create", "out.bundle", "HEAD", "main"]],
    ["a prerequisite commit", ["bundle", "create", "out.bundle", "HEAD~1..HEAD"]],
  ])("refuses %s by the header, before Git reads the pack", async (_name, command) => {
    const fixture = repositoryBundle(root, { "build.sh*": BUILD })
    writeFileSync(join(fixture.repository, "more.txt"), "more\n")
    fixtureGit(fixture.repository, ["add", "--all"])
    fixtureGit(fixture.repository, ["commit", "-q", "-m", "second"])
    fixtureGit(fixture.repository, command)
    const bundle = readFileSync(join(fixture.repository, "out.bundle"))
    const commit = fixtureGit(fixture.repository, ["rev-parse", "HEAD"]).trim()
    host.gitAbsent = true
    expect(
      await withRepoHeadScratch(async (scratch) =>
        readRepoHeadBundle({ bundle, commit, buildScript: "build.sh", scratch }),
      ),
    ).toEqual({ kind: "refused", reason: "bundle_header_unsupported" })
  })

  it("refuses a bundle whose HEAD is not the declared commit", async () => {
    const fixture = repositoryBundle(root, { "build.sh*": BUILD })
    expect(await read(fixture, "build.sh", "0".repeat(40))).toEqual({
      kind: "refused",
      reason: "commit_missing",
    })
  })

  it("refuses a pack that Git cannot read", async () => {
    const fixture = repositoryBundle(root, { "build.sh*": BUILD, "a.txt": "a\n".repeat(4_000) })
    const cut = { ...fixture, bundle: fixture.bundle.subarray(0, fixture.bundle.length - 40) }
    expect(await refusal(cut)).toBe("bundle_unreadable")
    const noise = Buffer.from(fixture.bundle)
    noise.fill(0x5a, 90)
    expect(await refusal({ ...fixture, bundle: noise })).toBe("bundle_unreadable")
  })

  it("refuses a pack whose header names a commit that the pack does not hold", async () => {
    const fixture = repositoryBundle(root, { "build.sh*": BUILD })
    const other = "1".repeat(40)
    const renamed = Buffer.from(fixture.bundle)
    renamed.write(other, 16, "latin1")
    expect(
      await withRepoHeadScratch(async (scratch) =>
        readRepoHeadBundle({ bundle: renamed, commit: other, buildScript: "build.sh", scratch }),
      ),
    ).toEqual({ kind: "refused", reason: "commit_missing" })
  })

  it("refuses a symbolic link", async () => {
    const repository = emptyRepository(root)
    writeFileSync(join(repository, "build.sh"), BUILD, { mode: 0o755 })
    symlinkSync("/etc/passwd", join(repository, "passwd"))
    fixtureGit(repository, ["add", "--all"])
    fixtureGit(repository, ["commit", "-q", "-m", "link"])
    expect(await refusal(bundleHead(repository))).toBe("tree_entry_unsupported")
  })

  it("refuses a build script that is a symbolic link", async () => {
    const repository = emptyRepository(root)
    writeFileSync(join(repository, "real.sh"), BUILD, { mode: 0o755 })
    symlinkSync("real.sh", join(repository, "build.sh"))
    fixtureGit(repository, ["add", "--all"])
    fixtureGit(repository, ["commit", "-q", "-m", "link"])
    expect(await refusal(bundleHead(repository))).toBe("tree_entry_unsupported")
  })

  it("refuses a submodule entry", async () => {
    const fixture = treeBundle(root, (repository) => [
      `100755 blob ${blob(repository, BUILD)}\tbuild.sh`,
      `160000 commit ${"2".repeat(40)}\tvendored`,
    ])
    expect(await refusal(fixture)).toBe("tree_entry_unsupported")
  })

  it.each([
    ["a parent directory segment", ".."],
    ["a Git directory", ".git"],
    ["a Git directory in another case", ".GIT"],
  ])("refuses a tree with %s as a name", async (_name, segment) => {
    const fixture = treeBundle(root, (repository) => {
      const inner = fixtureGit(
        repository,
        ["mktree"],
        `100755 blob ${blob(repository, "#!/bin/sh\n")}\thook\n`,
      ).trim()
      return [
        `100755 blob ${blob(repository, BUILD)}\tbuild.sh`,
        `040000 tree ${inner}\t${segment}`,
      ]
    })
    expect(["path_unsupported", "git_alias", "tree_entry_unsupported"]).toContain(
      await refusal(fixture),
    )
  })

  it("refuses two names that one host file system could merge", async () => {
    const fixture = treeBundle(root, (repository) => [
      `100755 blob ${blob(repository, BUILD)}\tbuild.sh`,
      `100644 blob ${blob(repository, "a\n")}\tREADME`,
      `100644 blob ${blob(repository, "b\n")}\treadme`,
    ])
    expect(await refusal(fixture)).toBe("path_collision")
  })

  it("refuses a file above 8 MiB and a tree above 5,000 files", async () => {
    const large = repositoryBundle(root, {
      "build.sh*": BUILD,
      "large.bin": Buffer.alloc(8 * 1024 * 1024 + 1),
    })
    expect(await refusal(large)).toBe("tree_limit_exceeded")
    const many = treeBundle(root, (repository) => {
      const one = blob(repository, "x\n")
      return [
        `100755 blob ${blob(repository, BUILD)}\tbuild.sh`,
        ...Array.from({ length: 5_000 }, (_, index) => `100644 blob ${one}\tfile-${index}`),
      ]
    })
    expect(await refusal(many)).toBe("tree_limit_exceeded")
  })

  it("accepts a file of exactly 8 MiB and a tree of exactly 5,000 files", async () => {
    const large = repositoryBundle(root, {
      "build.sh*": BUILD,
      "large.bin": Buffer.alloc(8 * 1024 * 1024),
    })
    expect(await refusal(large)).toBe("accepted")
    // With no directory, 5,000 files are also the 5,000 entries that the workspace takes.
    const many = treeBundle(root, (repository) => {
      const one = blob(repository, "x\n")
      return [
        `100755 blob ${blob(repository, BUILD)}\tbuild.sh`,
        ...Array.from({ length: 4_999 }, (_, index) => `100644 blob ${one}\tfile-${index}`),
      ]
    })
    const result = await read(many)
    expect(result.kind === "accepted" ? result.files.length : result.reason).toBe(5_000)
    // One directory more is one entry above the limit of the workspace.
    const nested = treeBundle(root, (repository) => {
      const one = blob(repository, "x\n")
      const directory = fixtureGit(repository, ["mktree"], `100644 blob ${one}\tfile\n`).trim()
      return [
        `100755 blob ${blob(repository, BUILD)}\tbuild.sh`,
        `040000 tree ${directory}\tdirectory`,
        ...Array.from({ length: 4_998 }, (_, index) => `100644 blob ${one}\tfile-${index}`),
      ]
    })
    expect(await refusal(nested)).toBe("workspace_limit_exceeded")
  })

  it("ends the read of a small pack that claims one huge object", async () => {
    const repository = emptyRepository(root)
    const tree = fixtureGit(
      repository,
      ["mktree"],
      `100755 blob ${blob(repository, BUILD)}\tbuild.sh\n`,
    ).trim()
    // A commit object of 160 MiB that packs into a few hundred kilobytes.
    const commit = fixtureGit(
      repository,
      ["commit-tree", "-F", "-", tree],
      Buffer.alloc(160 * 1024 * 1024, "m"),
    ).trim()
    fixtureGit(repository, ["update-ref", "HEAD", commit])
    const fixture = bundleHead(repository)
    expect(fixture.bundle.length).toBeLessThan(REPO_HEAD_BUNDLE_MAX_BYTES / 16)
    expect(await refusal(fixture)).toBe("bundle_unreadable")
  })

  it("refuses a missing build script and one that is not executable", async () => {
    const fixture = repositoryBundle(root, { "build.sh": BUILD, "tools/make*": BUILD })
    expect(await refusal(fixture, "absent.sh")).toBe("build_script_missing")
    expect(await refusal(fixture, "tools")).toBe("build_script_missing")
    expect(await refusal(fixture, "build.sh")).toBe("build_script_not_executable")
    expect(await refusal(fixture, "tools/make")).toBe("accepted")
  })

  it("answers that it could not decide when Git is absent, and records no refusal", async () => {
    const fixture = repositoryBundle(root, { "build.sh*": BUILD })
    host.gitAbsent = true
    await expect(read(fixture)).rejects.toMatchObject({
      name: "RepoHeadReadUnavailable",
      code: "git_unavailable",
    })
    await expect(
      inspectRepoHeadBundle({
        bundle: fixture.bundle,
        commit: fixture.commit,
        buildScript: "build.sh",
      }),
    ).rejects.toBeInstanceOf(RepoHeadReadUnavailable)
  })

  it("answers the refusal to record, or null, at submission", async () => {
    const fixture = repositoryBundle(root, { "build.sh*": BUILD })
    const input = { bundle: fixture.bundle, commit: fixture.commit }
    expect(await inspectRepoHeadBundle({ ...input, buildScript: "build.sh" })).toBeNull()
    expect(await inspectRepoHeadBundle({ ...input, buildScript: "other.sh" })).toBe(
      "build_script_missing",
    )
  })
})

describe("the files of a sealed control", () => {
  const control = (files: readonly { path: string; text: string; executable?: boolean }[]) =>
    RepoHeadCaseSchema.shape.control_submission.parse({ build_script: "build.sh", files })
  const check = (files: readonly { path: string; text: string; executable?: boolean }[]) =>
    checkRepoHeadFiles(repoHeadControlFiles(control(files)), "build.sh")
  const build = { path: "build.sh", text: BUILD, executable: true }

  it("accepts a control by the rule of a submitted tree", () => {
    expect(check([build, { path: "src/answer.txt", text: "42\n" }])).toBeNull()
  })

  it.each([
    ["an absolute path", "/etc/passwd"],
    ["a parent directory segment", "../outside"],
    ["a parent directory segment inside", "a/../../outside"],
    ["a Git directory", ".git/hooks/pre-commit"],
    ["an empty segment", "a//b"],
    ["a backslash", "a\\b"],
  ])("refuses a control file with %s", (_name, path) => {
    expect(check([build, { path, text: "x\n" }])).not.toBeNull()
  })

  it("refuses a control with a repeated path, a missing or a plain build script", () => {
    expect(check([build, build])).not.toBeNull()
    expect(check([{ path: "other.sh", text: BUILD, executable: true }])).toBe(
      "build_script_missing",
    )
    expect(check([{ path: "build.sh", text: BUILD }])).toBe("build_script_not_executable")
  })
})
