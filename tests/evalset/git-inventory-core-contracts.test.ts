import { execFileSync } from "node:child_process"
import { chmod, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import {
  calculateGitCandidateInventoryDigest,
  createAuthoringTaskDrafts,
  GitCandidateInventorySchema,
  SourceCommitSchema,
} from "../../src/evalset/draft-contracts.js"
import {
  GitCandidateInventoryRequestSchema,
  inventoryGitCandidates,
} from "../../src/evalset/git-candidate-inventory.js"
import {
  listGitCommitIds,
  readGitChangedPaths,
  readGitTopLevel,
} from "../../src/evalset/git-object-reader.js"

const temporaryDirectories: string[] = []
const DIGEST = `sha256:${"a".repeat(64)}`

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })),
  )
})

describe("Git inventory core contracts", () => {
  it("uses the canonical system Git executable instead of ambient PATH", async () => {
    // Given
    const repository = await createRepository()
    const fakeBin = await createDirectory("goppi-fake-path-")
    const sentinel = join(fakeBin, "ambient-git-ran")
    const fakeGit = join(fakeBin, "git")
    await writeFile(fakeGit, `#!/bin/sh\ntouch '${sentinel}'\nexit 71\n`, "utf8")
    await chmod(fakeGit, 0o700)
    const previousPath = readEnvironmentValue("PATH")
    setEnvironmentValue("PATH", `${fakeBin}:${previousPath ?? ""}`)

    try {
      // When
      const topLevel = readGitTopLevel(repository)

      // Then
      expect(topLevel).toBe(await realpath(repository))
      await expect(readFileState(sentinel)).resolves.toBe("missing")
    } finally {
      if (previousPath === undefined) deleteEnvironmentValue("PATH")
      else setEnvironmentValue("PATH", previousPath)
    }
  })

  it("preserves a repository top-level path's leading and trailing whitespace", async () => {
    // Given
    const repository = await createRepositoryWithTrailingSpace()

    // When
    const topLevel = readGitTopLevel(repository)

    // Then
    expect(topLevel).toBe(await realpath(repository))
    expect(topLevel.endsWith(" ")).toBe(true)
  })

  it("removes only Git's final line feed from a newline-terminated repository path", async () => {
    // Given
    const repository = await createRepositoryWithSuffix("\n")

    // When
    const topLevel = readGitTopLevel(repository)

    // Then
    expect(topLevel).toBe(await realpath(repository))
    expect(topLevel.endsWith("\n")).toBe(true)
  })

  it("does not expose an invalid repository path through its error descriptor", () => {
    // Given
    const repositoryPath = "/private/goppi-source-path-must-not-leak"

    // When
    const error = captureError(() =>
      inventoryGitCandidates({
        schema: "goppi.git_candidate_inventory_request.v1",
        repository_path: repositoryPath,
        limit: 1,
      }),
    )

    // Then
    expect(flattenError(error)).not.toContain(repositoryPath)
  })

  it("rejects line-oriented Git output without its terminating line feed", async () => {
    // Given
    const repository = await createRepository()
    const fakeGit = await createFakeGit(`printf '${repository}'`)

    // When
    const read = () => readGitTopLevel(repository, { gitExecutable: fakeGit })

    // Then
    expect(read).toThrow("GIT_OBJECT_READ_FAILED")
  })

  it("rejects Git-produced commit IDs unless each is exactly 40 or 64 lowercase hex", async () => {
    // Given
    const repository = await createRepository()
    const fakeGit = await createFakeGit(`printf '${"a".repeat(41)}\\n'`)

    // When
    const read = () => listGitCommitIds(repository, 1, { gitExecutable: fakeGit })

    // Then
    expect(read).toThrow("GIT_OBJECT_READ_FAILED")
  })

  it("rejects duplicate Git-produced commit IDs before reusing them", async () => {
    // Given
    const repository = await createRepository()
    const commitId = "a".repeat(40)
    const fakeGit = await createFakeGit(`printf '${commitId}\\n${commitId}\\n'`)

    // When
    const read = () => listGitCommitIds(repository, 2, { gitExecutable: fakeGit })

    // Then
    expect(read).toThrow("GIT_OBJECT_READ_FAILED")
  })

  it("parses NUL-delimited changed paths without confusing embedded newlines", async () => {
    // Given
    const repository = await createRepository()
    const fakeGit = await createFakeGit("printf 'normal.ts\\000line\\nbreak.ts\\000'")

    // When
    const paths = readGitChangedPaths(repository, "a".repeat(40), {
      gitExecutable: fakeGit,
    })

    // Then
    expect(paths).toEqual(["normal.ts", "line\nbreak.ts"])
  })

  it("accepts a valid replacement character in a Git path", async () => {
    // Given
    const repository = await createRepository()
    const fakeGit = await createFakeGit("printf 'bad\\357\\277\\275name\\000'")

    // When
    const paths = readGitChangedPaths(repository, "a".repeat(40), { gitExecutable: fakeGit })

    // Then
    expect(paths).toEqual(["bad�name"])
  })

  it("rejects malformed UTF-8 bytes in Git path output", async () => {
    // Given
    const repository = await createRepository()
    const fakeGit = await createFakeGit("printf 'bad\\377name\\000'")

    // When
    const read = () => readGitChangedPaths(repository, "a".repeat(40), { gitExecutable: fakeGit })

    // Then
    expect(read).toThrow("GIT_OBJECT_READ_FAILED")
  })

  it("rejects changed-path output without a final NUL delimiter", async () => {
    // Given
    const repository = await createRepository()
    const fakeGit = await createFakeGit("printf 'ambiguous.ts\\nsecond.ts'")

    // When
    const read = () => readGitChangedPaths(repository, "a".repeat(40), { gitExecutable: fakeGit })

    // Then
    expect(read).toThrow("GIT_OBJECT_READ_FAILED")
  })

  it("does not attach raw Git output to typed failures", async () => {
    // Given
    const repository = await createRepository()
    const fakeGit = await createFakeGit("printf 'raw-secret-path\\000'; exit 9")

    // When
    const error = captureError(() =>
      readGitChangedPaths(repository, "a".repeat(40), { gitExecutable: fakeGit }),
    )

    // Then
    expect(flattenError(error)).not.toContain("raw-secret-path")
  })

  it("caps public inventory requests at forty candidates", () => {
    // Given
    const request = {
      schema: "goppi.git_candidate_inventory_request.v1",
      repository_path: "/tmp/repository",
      limit: 41,
    }

    // When
    const result = GitCandidateInventoryRequestSchema.safeParse(request)

    // Then
    expect(result.success).toBe(false)
  })

  it("caps stored inventories at forty candidates", () => {
    // Given
    const candidates = Array.from({ length: 41 }, (_, index) =>
      SourceCommitSchema.parse(createSourceCommit(index.toString(16).padStart(40, "0"))),
    )
    const withoutDigest = {
      schema: "goppi.git_candidate_inventory.v1" as const,
      repository_digest: DIGEST,
      candidates,
    }

    // When
    const result = GitCandidateInventorySchema.safeParse({
      ...withoutDigest,
      content_digest: calculateGitCandidateInventoryDigest(withoutDigest),
    })

    // Then
    expect(result.success).toBe(false)
  })

  it("requires source commit IDs to use a full supported object width", () => {
    // Given
    const sourceCommit = createSourceCommit("a".repeat(41))

    // When
    const result = SourceCommitSchema.safeParse(sourceCommit)

    // Then
    expect(result.success).toBe(false)
  })

  it("uses the full commit ID as the task draft identity", () => {
    // Given
    const sourceCommit = SourceCommitSchema.parse(createSourceCommit("b".repeat(40)))
    const withoutDigest = {
      schema: "goppi.git_candidate_inventory.v1" as const,
      repository_digest: DIGEST,
      candidates: [sourceCommit],
    }
    const inventory = {
      ...withoutDigest,
      content_digest: calculateGitCandidateInventoryDigest(withoutDigest),
    }

    // When
    const drafts = createAuthoringTaskDrafts(inventory)

    // Then
    expect(drafts[0]?.draft_id).toBe(`candidate-${"b".repeat(40)}`)
  })
})

async function createDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix))
  temporaryDirectories.push(directory)
  return directory
}

async function createRepository(): Promise<string> {
  const repository = await createDirectory("goppi-git-core-")
  execFileSync("/usr/bin/git", ["-C", repository, "init"], { encoding: "utf8" })
  return repository
}

async function createRepositoryWithTrailingSpace(): Promise<string> {
  return createRepositoryWithSuffix(" ")
}

async function createRepositoryWithSuffix(suffix: string): Promise<string> {
  const repository = await createRepository()
  const renamedRepository = `${repository}${suffix}`
  await rename(repository, renamedRepository)
  const repositoryIndex = temporaryDirectories.indexOf(repository)
  if (repositoryIndex < 0) throw new Error("temporary repository was not tracked")
  temporaryDirectories[repositoryIndex] = renamedRepository
  return renamedRepository
}

async function createFakeGit(body: string): Promise<string> {
  const directory = await createDirectory("goppi-fake-git-")
  const executable = join(directory, "git")
  await writeFile(executable, `#!/bin/sh\n${body}\n`, "utf8")
  await chmod(executable, 0o700)
  return executable
}

async function readFileState(path: string): Promise<"missing" | "present"> {
  try {
    const { access } = await import("node:fs/promises")
    await access(path)
    return "present"
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return "missing"
    throw cause
  }
}

function createSourceCommit(commitId: string) {
  return {
    schema: "goppi.source_commit.v1" as const,
    repository_digest: DIGEST,
    commit_id: commitId,
    parent_commit_ids: [],
    committed_at: "2026-08-28T00:00:00.000Z",
    subject_digest: DIGEST,
    diff_digest: DIGEST,
    changed_paths_digest: DIGEST,
    changed_path_count: 1,
  }
}

function readEnvironmentValue(name: string): string | undefined {
  return Object.entries(process.env).find(([entryName]) => entryName === name)?.[1]
}

function setEnvironmentValue(name: string, value: string): void {
  Object.defineProperty(process.env, name, {
    configurable: true,
    enumerable: true,
    value,
    writable: true,
  })
}

function deleteEnvironmentValue(name: string): void {
  Reflect.deleteProperty(process.env, name)
}

function captureError(operation: () => unknown): Error {
  try {
    operation()
  } catch (cause) {
    if (cause instanceof Error) return cause
    throw cause
  }
  throw new Error("expected operation to fail")
}

function flattenError(error: Error): string {
  const ownValues = Object.getOwnPropertyNames(error)
    .filter((name) => name !== "cause")
    .map((name) => String(Reflect.get(error, name)))
  const cause = error.cause
  return cause instanceof Error
    ? `${ownValues.join("\n")}\n${flattenError(cause)}`
    : ownValues.join("\n")
}
