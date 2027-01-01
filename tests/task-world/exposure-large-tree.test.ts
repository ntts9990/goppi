import * as childProcess from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { inspectTaskWorldExposure } from "../../src/application/task-world/materialize.js"
import { runWorldCli } from "../../src/cli/world.js"

// Making and committing 2,000 files is the slow part, not the product. An idle Mac needs about 3 s of a
// test's 5 s for it. On a busy one (load 18 to 22), `git add` took 16.0 s of a test's 23.9 s, and
// another test took about 52 s.
vi.setConfig({ testTimeout: 180_000 })

const spawned = vi.hoisted(() => ({ count: 0 }))

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof childProcess>()
  return {
    ...actual,
    execFileSync: ((...args: Parameters<typeof actual.execFileSync>) => {
      spawned.count += 1
      return actual.execFileSync(...args)
    }) as typeof actual.execFileSync,
  }
})

const temporaryRoots: string[] = []

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  )
})

describe("task world exposure of a large base tree", () => {
  it("lists 2,000 verified blobs with as many Git processes as a 100-file tree", async () => {
    // The draft reads at most 64 candidate files; past that, no read may grow with the tree.
    const small = await syntheticRepository(100)
    const large = await syntheticRepository(2_000)

    const smallSpawns = countSpawns(() => inspectTaskWorldExposure(draftRequest(small)))
    let exposure: ReturnType<typeof inspectTaskWorldExposure> | undefined
    const largeSpawns = countSpawns(() => {
      exposure = inspectTaskWorldExposure(draftRequest(large))
    })

    expect(largeSpawns).toBe(smallSpawns)
    expect(exposure?.file_count).toBe(2_000)
    const expected = large.files
      .map(({ path, content }) => ({
        path,
        sha256: `sha256:${createHash("sha256").update(content).digest("hex")}`,
        size_bytes: Buffer.byteLength(content),
      }))
      .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
    expect(
      exposure?.files.map(({ path, sha256, size_bytes }) => ({ path, sha256, size_bytes })),
    ).toEqual(expected)
    expect(exposure?.byte_count).toBe(expected.reduce((sum, file) => sum + file.size_bytes, 0))
  })

  it("accepts the old output boundary without charging batch framing as blob bytes", async () => {
    const repository = await nearOutputBudgetRepository()

    const exposure = inspectTaskWorldExposure(draftRequest(repository))

    expect(exposure.file_count).toBe(2_000)
    expect(exposure.byte_count).toBe(repository.treeBytes)
    expect(exposure.files.find((file) => file.path === "assets/large-1.bin")?.sha256).toBe(
      `sha256:${createHash("sha256").update(Buffer.alloc(repository.firstLargeBytes, 1)).digest("hex")}`,
    )
    const treeOutputBytes = Buffer.byteLength(
      git(repository.path, ["ls-tree", "-r", "-z", "--full-tree", "--long", repository.base]),
    )
    const framingBytes = exposure.files.reduce(
      (total, file) => total + Buffer.byteLength(`${file.blob_oid} blob ${file.size_bytes}\n`) + 1,
      0,
    )
    expect(repository.treeBytes + treeOutputBytes).toBeLessThanOrEqual(64 * 1024 * 1024)
    expect(repository.treeBytes + treeOutputBytes + framingBytes).toBeGreaterThan(64 * 1024 * 1024)
  })

  it("identifies the output budget when blob bytes fit the tree but not the Git read", async () => {
    const repository = await nearOutputBudgetRepository(64 * 1024 * 1024 - 1)
    const stderr: string[] = []

    const exit = runWorldCli(exposureArgs(repository), {
      cwd: repository.path,
      stdout: () => undefined,
      stderr: (text) => stderr.push(text),
    })

    expect(exit).toBe(3)
    expect(JSON.parse(stderr.join(""))).toMatchObject({
      error: {
        code: "resource_limit",
        limit: { name: "inventory_output_bytes", limit: 64 * 1024 * 1024 },
      },
    })
  })

  it("identifies the tree budget before reading blobs above 64 MiB", async () => {
    const repository = await nearOutputBudgetRepository(64 * 1024 * 1024 + 1)
    const stderr: string[] = []

    const exit = runWorldCli(exposureArgs(repository), {
      cwd: repository.path,
      stdout: () => undefined,
      stderr: (text) => stderr.push(text),
    })

    expect(exit).toBe(3)
    expect(JSON.parse(stderr.join(""))).toEqual({
      schema: "goppi.cli_error.v2",
      error: {
        code: "resource_limit",
        remediation:
          "Inspect the source repository and selected paths; run goppi world --help before retrying.",
        limit: {
          name: "task_world_tree_bytes",
          value: 64 * 1024 * 1024 + 1,
          limit: 64 * 1024 * 1024,
        },
      },
    })
  })

  it("names the tree limit, its measured value and its bound on the CLI", async () => {
    const repository = await syntheticRepository(1, 8 * 1024 * 1024 + 1)
    const stderr: string[] = []
    const exit = runWorldCli([...exposureArgs(repository), "--source-root", "src"], {
      cwd: repository.path,
      stdout: () => undefined,
      stderr: (text) => stderr.push(text),
    })

    expect(exit).toBe(3)
    expect(JSON.parse(stderr.join(""))).toEqual({
      schema: "goppi.cli_error.v2",
      error: {
        code: "resource_limit",
        remediation:
          "Inspect the source repository and selected paths; run goppi world --help before retrying.",
        limit: {
          name: "task_world_blob_bytes",
          value: 8 * 1024 * 1024 + 1,
          limit: 8 * 1024 * 1024,
        },
      },
    })
  })
})

function countSpawns(action: () => void): number {
  const before = spawned.count
  action()
  return spawned.count - before
}

type SyntheticRepository = Readonly<{
  path: string
  fix: string
  files: readonly Readonly<{ path: string; content: string }>[]
}>

async function nearOutputBudgetRepository(
  treeBytes = 64 * 1024 * 1024 - 200_000,
): Promise<
  Readonly<{ path: string; base: string; fix: string; treeBytes: number; firstLargeBytes: number }>
> {
  const root = await mkdtemp(join(tmpdir(), "goppi-world-exposure-boundary-"))
  temporaryRoots.push(root)
  await mkdir(join(root, "src"))
  await mkdir(join(root, "assets"))
  git(root, ["init", "-q"])
  git(root, ["config", "user.name", "Exposure Test"])
  git(root, ["config", "user.email", "exposure@example.invalid"])
  const smallFiles = Array.from({ length: 1_992 }, (_, index) => ({
    path: `src/f${index + 1}.mjs`,
    content: `export const v${index + 1} = ${index + 1}\n`,
  }))
  await Promise.all(smallFiles.map((file) => writeFile(join(root, file.path), file.content)))
  const smallBytes = smallFiles.reduce((total, file) => total + Buffer.byteLength(file.content), 0)
  const largeTotal = treeBytes - smallBytes
  const firstLargeBytes = Math.floor(largeTotal / 8) + (largeTotal % 8 > 0 ? 1 : 0)
  for (let index = 0; index < 8; index += 1) {
    const size = Math.floor(largeTotal / 8) + (index < largeTotal % 8 ? 1 : 0)
    await writeFile(join(root, "assets", `large-${index + 1}.bin`), Buffer.alloc(size, index + 1))
  }
  git(root, ["add", "-A"])
  git(root, ["commit", "-qm", "base"])
  const base = git(root, ["rev-parse", "HEAD"]).trim()
  await writeFile(join(root, "src/f1.mjs"), "export const v1 = 0\n")
  git(root, ["commit", "-qam", "fix"])
  return {
    path: root,
    base,
    fix: git(root, ["rev-parse", "HEAD"]).trim(),
    treeBytes,
    firstLargeBytes,
  }
}

function exposureArgs(repository: Pick<SyntheticRepository, "path" | "fix">): string[] {
  return [
    "exposure",
    "--repo",
    repository.path,
    "--fix",
    repository.fix,
    "--problem",
    "p",
    "--action",
    "a",
    "--expected",
    "e",
  ]
}

/** `count` small modules in one base commit, then a one-line fix, as the field report built. */
async function syntheticRepository(count: number, largeBytes = 0): Promise<SyntheticRepository> {
  const root = await mkdtemp(join(tmpdir(), "goppi-world-exposure-large-"))
  temporaryRoots.push(root)
  await mkdir(join(root, "src"))
  git(root, ["init", "-q"])
  git(root, ["config", "user.name", "Exposure Test"])
  git(root, ["config", "user.email", "exposure@example.invalid"])
  const files = Array.from({ length: count }, (_, index) => ({
    path: `src/f${index + 1}.mjs`,
    content: `export const v${index + 1} = ${index + 1}\n`,
  }))
  if (largeBytes > 0) files.push({ path: "large.txt", content: "a".repeat(largeBytes) })
  await Promise.all(files.map((file) => writeFile(join(root, file.path), file.content)))
  git(root, ["add", "-A"])
  git(root, ["commit", "-qm", "base"])
  await writeFile(join(root, "src/f1.mjs"), "export const v1 = 0\n")
  git(root, ["commit", "-qam", "fix"])
  return { path: root, fix: git(root, ["rev-parse", "HEAD"]).trim(), files }
}

function draftRequest(repository: Pick<SyntheticRepository, "path" | "fix">) {
  return {
    schema: "goppi.task_world_draft_request.v1",
    repository_path: repository.path,
    fix_commit: repository.fix,
    problem: "p",
    action: "a",
    expected: "e",
  }
}

function git(repository: string, args: readonly string[]): string {
  return childProcess.execFileSync("git", ["-C", repository, ...args], { encoding: "utf8" })
}
