import { execFileSync } from "node:child_process"
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { performance } from "node:perf_hooks"

import { afterEach, describe, expect, it, vi } from "vitest"

import {
  readVerifiedTaskWorldBaseBlobs,
  type TaskWorldMaterializeError,
} from "../../src/application/task-world/materialize.js"
import {
  createInventoryGitReadSession,
  executeReadOnlyGitBufferProcess,
  GitHistoryImportError,
  readGitBlobBatch,
} from "../../src/evalset/git-read-process.js"

const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })),
  )
})

describe("budgeted Git read limits", () => {
  it("names the whole read's deadline when a process outlives it", async () => {
    const repository = await createRepository()
    const git = await fakeGit(repository, ["/bin/sleep 1", 'exec /usr/bin/git "$@"'])
    // The remaining 99.6 ms is floored for Git; the measured 99.4 ms rounds to 99.
    const readings = [0, 0.4, 0.4, 99.4]
    let clockReads = 0
    const clock = vi.spyOn(performance, "now").mockImplementation(() => {
      const reading = readings[clockReads++]
      if (reading === undefined) throw new Error("unexpected clock read")
      return reading
    })
    let limit: GitHistoryImportError["limit"]
    try {
      const session = createInventoryGitReadSession({
        gitExecutable: git,
        timeoutMilliseconds: 5_000,
        totalTimeoutMilliseconds: 100,
      })
      limit = caughtLimit(() =>
        executeReadOnlyGitBufferProcess(repository, ["rev-parse", "HEAD"], session),
      )
    } finally {
      clock.mockRestore()
    }

    expect(clockReads).toBe(readings.length)
    expect(limit).toMatchObject({ name: "inventory_deadline_ms", value: 99, limit: 100 })
  })

  it("names one Git process's timeout when the whole read still has time", async () => {
    const repository = await createRepository()
    const git = await fakeGit(repository, ["/bin/sleep 1", 'exec /usr/bin/git "$@"'])
    const session = createInventoryGitReadSession({
      gitExecutable: git,
      timeoutMilliseconds: 100,
      totalTimeoutMilliseconds: 10_000,
    })

    const limit = caughtLimit(() =>
      executeReadOnlyGitBufferProcess(repository, ["rev-parse", "HEAD"], session),
    )

    expect(limit).toMatchObject({ name: "git_read_timeout_ms", limit: 100 })
    expect(limit?.value).toBeGreaterThanOrEqual(100)
  })

  it("names the shared output budget when Git returns more than it", async () => {
    const repository = await createRepository()
    const git = await fakeGit(repository, ["/usr/bin/yes x | /usr/bin/head -c 67108865"])
    const session = createInventoryGitReadSession({ gitExecutable: git })

    const limit = caughtLimit(() =>
      executeReadOnlyGitBufferProcess(repository, ["rev-parse", "HEAD"], session),
    )

    expect(limit).toMatchObject({ name: "inventory_output_bytes", limit: 64 * 1024 * 1024 })
    expect(limit?.value).toBeGreaterThan(64 * 1024 * 1024)
  })
})

describe("batched blob read", () => {
  it("returns blobs in request order, repeats included, from one Git process", async () => {
    const repository = await createRepository()
    const empty = blobOid(repository, "")
    const first = blobOid(repository, "first\n")
    const binary = blobOid(repository, "\u0000line\nfeed\n")

    const blobs = readGitBlobBatch(
      repository,
      [binary, empty, first, binary],
      createInventoryGitReadSession(),
    )

    expect(blobs.map((blob) => blob.toString("utf8"))).toEqual([
      "\u0000line\nfeed\n",
      "",
      "first\n",
      "\u0000line\nfeed\n",
    ])
  })

  it("refuses names that are not object IDs and objects Git does not have", async () => {
    const repository = await createRepository()
    const session = createInventoryGitReadSession()

    expect(() => readGitBlobBatch(repository, ["HEAD:a"], session)).toThrowError(
      expect.objectContaining({ code: "GIT_OBJECT_READ_FAILED" }),
    )
    expect(() => readGitBlobBatch(repository, ["a".repeat(40)], session)).toThrowError(
      expect.objectContaining({ code: "GIT_OBJECT_READ_FAILED" }),
    )
    expect(() =>
      readGitBlobBatch(repository, Array(6_000).fill("a".repeat(40)), session),
    ).toThrowError(expect.objectContaining({ code: "GIT_OBJECT_READ_FAILED" }))
  })

  it("refuses an answer for another object or with trailing bytes", async () => {
    const repository = await createRepository()
    const requested = blobOid(repository, "abc\n")
    const other = blobOid(repository, "xyz\n")
    const swapped = await fakeGit(repository, [
      "/bin/cat >/dev/null",
      `printf '${other} blob 4\\nxyz\\n\\n'`,
    ])
    const trailing = await fakeGit(repository, [
      "/bin/cat >/dev/null",
      `printf '${requested} blob 4\\nabc\\n\\nextra'`,
    ])

    for (const git of [swapped, trailing]) {
      expect(() =>
        readGitBlobBatch(
          repository,
          [requested],
          createInventoryGitReadSession({ gitExecutable: git }),
        ),
      ).toThrowError(expect.objectContaining({ code: "GIT_OBJECT_READ_FAILED" }))
    }
  })

  it("still refuses same-size bytes whose Git object ID differs from the tree entry", async () => {
    const repository = await createRepository()
    const requested = blobOid(repository, "abc\n")
    const forged = await fakeGit(repository, [
      "/bin/cat >/dev/null",
      `printf '${requested} blob 4\\nxyz\\n\\n'`,
    ])

    expect(() =>
      readVerifiedTaskWorldBaseBlobs(
        repository,
        [{ oid: requested, size: 4 }],
        createInventoryGitReadSession({ gitExecutable: forged }),
      ),
    ).toThrowError(
      expect.objectContaining<Partial<TaskWorldMaterializeError>>({ code: "blob_read_failed" }),
    )
  })
})

function caughtLimit(action: () => unknown): GitHistoryImportError["limit"] {
  try {
    action()
  } catch (cause) {
    expect(cause).toBeInstanceOf(GitHistoryImportError)
    expect(cause).toMatchObject({ code: "GIT_RESOURCE_LIMIT_EXCEEDED" })
    return (cause as GitHistoryImportError).limit
  }
  throw new Error("expected a resource limit")
}

async function fakeGit(directory: string, body: readonly string[]): Promise<string> {
  const path = join(directory, `fake-git-${temporaryDirectories.length}-${Math.random()}.sh`)
  await writeFile(path, ["#!/bin/sh", ...body].join("\n"), "utf8")
  await chmod(path, 0o700)
  return path
}

function blobOid(repository: string, content: string): string {
  return execFileSync("/usr/bin/git", ["-C", repository, "hash-object", "-w", "--stdin"], {
    input: content,
    encoding: "utf8",
  }).trim()
}

async function createRepository(): Promise<string> {
  const repository = await mkdtemp(join(tmpdir(), "goppi-git-read-limits-"))
  temporaryDirectories.push(repository)
  execFileSync("/usr/bin/git", ["-C", repository, "init", "-q"])
  execFileSync("/usr/bin/git", ["-C", repository, "config", "user.name", "Limit Test"])
  execFileSync("/usr/bin/git", ["-C", repository, "config", "user.email", "limit@example.invalid"])
  execFileSync("/usr/bin/git", ["-C", repository, "commit", "-q", "--allow-empty", "-m", "base"])
  return repository
}
