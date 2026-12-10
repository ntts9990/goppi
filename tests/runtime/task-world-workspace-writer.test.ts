import { createHash } from "node:crypto"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"

import { describe, expect, it, vi } from "vitest"

import {
  createTaskWorldAttemptDirectories,
  createTaskWorldCollectedDirectory,
  createTaskWorldCollectionDirectory,
  createTaskWorldGitStaging,
  discardTaskWorldAttemptDirectories,
  discardTaskWorldCollectionDirectory,
  discardTaskWorldGitStaging,
  openTaskWorldCollectedFile,
  publishTaskWorldAttemptDirectories,
  publishTaskWorldGitStaging,
  writeTaskWorldAttemptFile,
  writeTaskWorldCalibrationTest,
  writeTaskWorldPiControlFile,
} from "../../src/runtime/task-world-workspace-writer.js"

// `before` runs once ahead of the next rename, as another publisher's rename landing just before
// it would; `fail` then fails that rename with its code instead, leaving both paths unchanged.
const renaming = vi.hoisted(() => ({
  before: null as (() => void) | null,
  fail: null as string | null,
}))

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>()
  return {
    ...actual,
    renameSync: (...input: Parameters<typeof actual.renameSync>) => {
      const { before, fail } = renaming
      renaming.before = null
      renaming.fail = null
      before?.()
      if (fail !== null) throw Object.assign(new Error(`${fail}: injected`), { code: fail })
      return actual.renameSync(...input)
    },
  }
})

it("retries after interrupted calibration preparation without exposing a partial attempt", () => {
  const root = mkdtempSync(join(tmpdir(), "goppi-calibration-staging-"))
  const attemptId = `cal-${"a".repeat(32)}`
  try {
    const interrupted = createTaskWorldAttemptDirectories(root, attemptId, "test")
    writeTaskWorldAttemptFile(interrupted.workspace, "src/a.ts", Buffer.from("partial"), "100644")
    expect(existsSync(join(root, attemptId))).toBe(false)

    const retry = createTaskWorldAttemptDirectories(root, attemptId, "test")
    writeTaskWorldAttemptFile(retry.workspace, "src/a.ts", Buffer.from("complete"), "100644")
    writeTaskWorldCalibrationTest(join(retry.sidecar, "test.mjs"), "export default true\n")
    expect(publishTaskWorldAttemptDirectories(root, attemptId, retry.stagingParent)).toEqual({
      published: true,
    })
    expect(readFileSync(join(root, attemptId, "workspace/src/a.ts"), "utf8")).toBe("complete")
    expect(readFileSync(join(root, attemptId, "test/test.mjs"), "utf8")).toBe(
      "export default true\n",
    )
    expect(statSync(join(root, attemptId, "test")).mode & 0o777).toBe(0o700)

    // A published copy holds the path; the later staging copy stays with its caller.
    expect(publishTaskWorldAttemptDirectories(root, attemptId, interrupted.stagingParent)).toEqual({
      published: false,
    })
    expect(readFileSync(join(root, attemptId, "workspace/src/a.ts"), "utf8")).toBe("complete")
    expect(existsSync(interrupted.stagingParent)).toBe(true)
    discardTaskWorldAttemptDirectories(interrupted.stagingParent)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// POSIX lets rename(2) answer either code for a non-empty directory and leave both paths as they
// were; XFS answers EEXIST and macOS ENOTEMPTY.
it.each(["EEXIST", "ENOTEMPTY"])(
  "reports a copy renamed in after the absence check as not published when rename(2) answers %s",
  (code) => {
    const root = mkdtempSync(join(tmpdir(), "goppi-attempt-publication-race-"))
    const attemptId = `acc-${"c".repeat(32)}`
    try {
      const winner = stageAttempt(root, attemptId, "winner")
      const loser = stageAttempt(root, attemptId, "loser")
      renaming.before = () => renameSync(winner, join(root, attemptId))
      renaming.fail = code
      expect(publishTaskWorldAttemptDirectories(root, attemptId, loser)).toEqual({
        published: false,
      })
      expect(renaming).toEqual({ before: null, fail: null })
      expect(readFileSync(join(root, attemptId, "workspace/src/a.ts"), "utf8")).toBe("winner")
      expect(existsSync(loser)).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)

it("refuses an empty directory rename(2) would replace and throws any other failure", () => {
  const root = mkdtempSync(join(tmpdir(), "goppi-attempt-publication-race-"))
  const attemptId = `acc-${"c".repeat(32)}`
  const target = join(root, attemptId)
  try {
    mkdirSync(target)
    const staged = stageAttempt(root, attemptId, "late")
    expect(publishTaskWorldAttemptDirectories(root, attemptId, staged)).toEqual({
      published: false,
    })
    expect(readdirSync(target)).toEqual([])
    rmSync(target, { recursive: true })
    discardTaskWorldAttemptDirectories(staged)
    expect(() => publishTaskWorldAttemptDirectories(root, attemptId, staged)).toThrow("ENOENT")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it("stages a Pi attempt with read-only controls and refuses a mismatched attempt kind", () => {
  const root = mkdtempSync(join(tmpdir(), "goppi-pi-attempt-staging-"))
  const attemptId = `pi-${"b".repeat(32)}`
  try {
    expect(() => createTaskWorldAttemptDirectories(root, attemptId, "test")).toThrow(
      "TASK_WORLD_ATTEMPT_ID_INVALID",
    )
    expect(() =>
      createTaskWorldAttemptDirectories(root, `cal-${"b".repeat(32)}`, "controls"),
    ).toThrow("TASK_WORLD_ATTEMPT_ID_INVALID")
    const staged = createTaskWorldAttemptDirectories(root, attemptId, "controls")
    writeTaskWorldPiControlFile(staged.sidecar, "models.json", "{}\n")
    expect(() => writeTaskWorldPiControlFile(staged.sidecar, "models.json", "{}\n")).toThrow()
    publishTaskWorldAttemptDirectories(root, attemptId, staged.stagingParent)
    expect(statSync(join(root, attemptId, "controls")).mode & 0o777).toBe(0o755)
    expect(statSync(join(root, attemptId, "controls/models.json")).mode & 0o777).toBe(0o444)
    expect(statSync(join(root, attemptId, "workspace/.git")).isDirectory()).toBe(true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

/** A staged test-sidecar attempt whose one workspace file holds `content`. */
function stageAttempt(root: string, attemptId: string, content: string): string {
  const staged = createTaskWorldAttemptDirectories(root, attemptId, "test")
  writeTaskWorldAttemptFile(staged.workspace, "src/a.ts", Buffer.from(content), "100644")
  return staged.stagingParent
}

// A workspace's Git directory is built in a staging directory beside the workspace and published by
// one rename, never over a `.git` that is already there.
describe("workspace Git staging", () => {
  it("stages owner-only beside the workspace and publishes its .git there once", () => {
    const { root, workspace, staging } = stagedGitDirectory()
    try {
      expect(dirname(staging)).toBe(root)
      expect(basename(staging)).toMatch(
        new RegExp(`^\\.${nameDigest("task")}\\.${process.pid}\\.[0-9a-f-]{36}\\.git\\.tmp$`, "u"),
      )
      expect(statSync(staging).mode & 0o777).toBe(0o700)

      expect(publishTaskWorldGitStaging(workspace, staging)).toEqual({ published: true })
      expect(readFileSync(join(workspace, ".git/HEAD"), "utf8")).toBe("ref: refs/heads/main\n")
      expect(publishTaskWorldGitStaging(workspace, staging)).toEqual({ published: false })
      discardTaskWorldGitStaging(workspace, staging)
      expect(readdirSync(root)).toEqual(["task"])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it.each([
    ["a non-empty directory", (target: string) => plantDirectory(target)],
    ["an empty directory", (target: string) => mkdirSync(target)],
    ["a file", (target: string) => writeFileSync(target, "gitdir: /elsewhere\n")],
    ["a symbolic link", (target: string) => symlinkSync("/nonexistent", target)],
  ])("publishes nothing over %s and leaves it as it was", (_name, place) => {
    const { root, workspace, staging } = stagedGitDirectory()
    const target = join(workspace, ".git")
    try {
      place(target)
      const before = describeEntry(target)

      expect(publishTaskWorldGitStaging(workspace, staging)).toEqual({ published: false })
      expect(describeEntry(target)).toEqual(before)
      discardTaskWorldGitStaging(workspace, staging)
      expect(readdirSync(root)).toEqual(["task"])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  // POSIX lets rename(2) refuse a non-empty directory with either code and a non-directory with
  // ENOTDIR, leaving both paths as they were.
  it.each([
    ["EEXIST", (target: string) => plantDirectory(target)],
    ["ENOTEMPTY", (target: string) => plantDirectory(target)],
    ["ENOTDIR", (target: string) => writeFileSync(target, "gitdir: /elsewhere\n")],
  ])(
    "reports a .git placed after the absence check as not published when rename(2) answers %s",
    (code, place) => {
      const { root, workspace, staging } = stagedGitDirectory()
      const target = join(workspace, ".git")
      try {
        renaming.before = () => place(target)
        renaming.fail = code
        expect(publishTaskWorldGitStaging(workspace, staging)).toEqual({ published: false })
        expect(renaming).toEqual({ before: null, fail: null })
        expect(existsSync(join(staging, ".git/HEAD"))).toBe(true)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    },
  )

  it("replaces only an empty directory placed between the absence check and the rename", () => {
    const { root, workspace, staging } = stagedGitDirectory()
    try {
      renaming.before = () => mkdirSync(join(workspace, ".git"))
      expect(publishTaskWorldGitStaging(workspace, staging)).toEqual({ published: true })
      expect(readFileSync(join(workspace, ".git/HEAD"), "utf8")).toBe("ref: refs/heads/main\n")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("publishes or removes nothing but a staging directory named beside its workspace", () => {
    const { root, workspace, staging } = stagedGitDirectory()
    try {
      const other = join(root, "other")
      mkdirSync(other)
      const othersStaging = createTaskWorldGitStaging(other)
      for (const path of [
        join(root, "elsewhere", basename(staging)),
        staging.replace(/\.git\.tmp$/u, ".tmp"),
        othersStaging,
        workspace,
        root,
      ]) {
        expect(() => publishTaskWorldGitStaging(workspace, path)).toThrow(
          "TASK_WORLD_GIT_STAGING_PATH_INVALID",
        )
        expect(() => discardTaskWorldGitStaging(workspace, path)).toThrow(
          "TASK_WORLD_GIT_STAGING_PATH_INVALID",
        )
      }
      expect(existsSync(join(workspace, ".git"))).toBe(false)
      expect(readFileSync(join(staging, ".git/HEAD"), "utf8")).toBe("ref: refs/heads/main\n")
      expect(existsSync(othersStaging)).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  // NAME_MAX is 255 bytes on APFS and ext4; a workspace name of that length leaves no room for a
  // suffix, so the staging name carries a digest of it instead.
  it("names a staging directory within NAME_MAX whatever the workspace is called", () => {
    const root = mkdtempSync(join(tmpdir(), "goppi-git-staging-"))
    try {
      const workspace = join(root, "w".repeat(255))
      mkdirSync(workspace)
      const staging = createTaskWorldGitStaging(workspace)
      expect(Buffer.byteLength(basename(staging))).toBeLessThan(80)
      discardTaskWorldGitStaging(workspace, staging)
      expect(readdirSync(root)).toEqual(["w".repeat(255)])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

function nameDigest(name: string): string {
  return createHash("sha256").update(name).digest("hex").slice(0, 16)
}

/** A workspace and a staging directory whose `.git` holds one HEAD file. */
function stagedGitDirectory(): Readonly<{ root: string; workspace: string; staging: string }> {
  const root = mkdtempSync(join(tmpdir(), "goppi-git-staging-"))
  const workspace = join(root, "task")
  mkdirSync(workspace)
  const staging = createTaskWorldGitStaging(workspace)
  mkdirSync(join(staging, ".git"))
  writeFileSync(join(staging, ".git/HEAD"), "ref: refs/heads/main\n")
  return { root, workspace, staging }
}

function plantDirectory(target: string): void {
  mkdirSync(target)
  writeFileSync(join(target, "config"), "[core]\n\tfsmonitor = /planted\n")
}

function describeEntry(path: string): unknown {
  const stats = lstatSync(path)
  if (stats.isSymbolicLink()) return { link: readlinkSync(path) }
  if (stats.isFile()) return { file: readFileSync(path, "utf8") }
  return {
    directory: readdirSync(path).map((name) => [name, readFileSync(join(path, name), "utf8")]),
  }
}

describe("collected workspace target", () => {
  it("creates a fresh owner-only tree and never writes through a swapped parent", () => {
    const parent = mkdtempSync(join(tmpdir(), "goppi-collect-"))
    try {
      const destination = join(parent, "collected")
      const target = createTaskWorldCollectionDirectory(destination)
      createTaskWorldCollectedDirectory(target, "src")
      const file = openTaskWorldCollectedFile(target, "src/a.js")
      file.write(Buffer.from("hello"))
      file.close()
      expect(readFileSync(join(destination, "src/a.js"), "utf8")).toBe("hello")
      expect(statSync(destination).mode & 0o777).toBe(0o700)
      expect(statSync(join(destination, "src")).mode & 0o777).toBe(0o700)
      expect(statSync(join(destination, "src/a.js")).mode & 0o777).toBe(0o600)

      // An existing destination, a relative one or one under a link is refused.
      expect(() => createTaskWorldCollectionDirectory(destination)).toThrow()
      expect(() => createTaskWorldCollectionDirectory("relative")).toThrow(
        "TASK_WORLD_COLLECTION_PATH_INVALID",
      )
      symlinkSync(parent, join(parent, "link"))
      expect(() => createTaskWorldCollectionDirectory(join(parent, "link", "x"))).toThrow(
        "TASK_WORLD_COLLECTION_PARENT_INVALID",
      )
      // An existing file is never replaced, and an unrecorded parent is refused.
      expect(() => openTaskWorldCollectedFile(target, "src/a.js")).toThrow()
      expect(() => openTaskWorldCollectedFile(target, "other/b.js")).toThrow(
        "TASK_WORLD_COLLECTION_PARENT_INVALID",
      )
      expect(() => openTaskWorldCollectedFile(target, ".git/config")).toThrow(
        "TASK_WORLD_COLLECTION_PATH_INVALID",
      )
      // A recorded directory swapped for a link to elsewhere is refused before any write.
      const outside = join(parent, "outside")
      mkdirSync(outside)
      renameSync(join(destination, "src"), join(parent, "moved"))
      symlinkSync(outside, join(destination, "src"))
      expect(() => openTaskWorldCollectedFile(target, "src/b.js")).toThrow(
        "TASK_WORLD_COLLECTION_PARENT_INVALID",
      )
      expect(() => createTaskWorldCollectedDirectory(target, "src/d")).toThrow(
        "TASK_WORLD_COLLECTION_PARENT_INVALID",
      )
      expect(readdirSync(outside)).toEqual([])

      discardTaskWorldCollectionDirectory(target)
      expect(existsSync(destination)).toBe(false)
      expect(existsSync(outside)).toBe(true)
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })
})
