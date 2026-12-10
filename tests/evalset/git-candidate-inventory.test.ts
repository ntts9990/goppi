import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmod, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import { createAuthoringTaskDrafts, TaskDraftSchema } from "../../src/evalset/draft-contracts.js"
import { inventoryGitCandidates } from "../../src/evalset/git-candidate-inventory.js"

const temporaryRepositories: string[] = []

afterEach(async () => {
  await Promise.all(
    temporaryRepositories.splice(0).map((directory) => rm(directory, { recursive: true })),
  )
})

describe("read-only Git candidate inventory", () => {
  it("returns metadata and digests without materializing changed-line bodies", async () => {
    // Given
    const repository = await createTemporaryRepository()
    const before = fingerprintWorkingTree(repository)

    // When
    const inventory = inventoryGitCandidates({
      schema: "goppi.git_candidate_inventory_request.v1",
      repository_path: repository,
      limit: 2,
    })
    const drafts = createAuthoringTaskDrafts(inventory)
    const after = fingerprintWorkingTree(repository)

    // Then
    expect(after).toBe(before)
    expect(inventory.candidates).toHaveLength(2)
    expect(JSON.stringify(inventory)).not.toContain("synthetic-solution-line")
    expect(JSON.stringify(drafts)).not.toContain("synthetic-solution-line")
    expect(drafts.every((draft) => TaskDraftSchema.safeParse(draft).success)).toBe(true)
  })

  it("includes a root commit's changed paths and raw diff in its digests", async () => {
    // Given
    const repository = await createTemporaryRepository()

    // When
    const inventory = inventoryGitCandidates({
      schema: "goppi.git_candidate_inventory_request.v1",
      repository_path: repository,
      limit: 2,
    })

    // Then
    const root = inventory.candidates.find((candidate) => candidate.parent_commit_ids.length === 0)
    expect(root).toBeDefined()
    expect(root?.changed_path_count).toBe(1)
    expect(root?.changed_paths_digest).not.toBe(
      calculateLengthPrefixedSha256(["goppi:git-changed-paths:v1", ""]),
    )
    expect(root?.diff_digest).not.toBe(calculateLengthPrefixedSha256(["goppi:git-diff:v1", ""]))
  })

  it("uses one canonical repository identity for a symbolic-link alias", async () => {
    // Given
    const repository = await createTemporaryRepository()
    const alias = `${repository}-alias`
    temporaryRepositories.push(alias)
    await symlink(repository, alias)

    // When
    const direct = inventoryGitCandidates({
      schema: "goppi.git_candidate_inventory_request.v1",
      repository_path: repository,
      limit: 2,
    })
    const viaAlias = inventoryGitCandidates({
      schema: "goppi.git_candidate_inventory_request.v1",
      repository_path: alias,
      limit: 2,
    })

    // Then
    expect(viaAlias).toEqual(direct)
  })

  it("does not execute repository helpers while reading candidate metadata", async () => {
    // Given
    const repository = await createTemporaryRepository()
    const sentinel = join(repository, "diff-helper-ran")
    const helper = join(repository, "diff-helper.sh")
    await writeFile(helper, `#!/bin/sh\ntouch ${shellQuote(sentinel)}\n`, "utf8")
    await chmod(helper, 0o700)
    await writeFile(join(repository, ".gitattributes"), "notes.txt diff=untrusted\n", "utf8")
    runGit(repository, ["config", "diff.external", helper])
    runGit(repository, ["config", "diff.untrusted.textconv", helper])
    runGit(repository, ["config", "core.fsmonitor", helper])

    // When
    inventoryGitCandidates({
      schema: "goppi.git_candidate_inventory_request.v1",
      repository_path: repository,
      limit: 2,
    })

    // Then
    await expect(readFile(sentinel, "utf8")).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("keeps candidate digests stable when local Git diff formatting changes", async () => {
    // Given
    const repository = await createTemporaryRepository()
    const request = {
      schema: "goppi.git_candidate_inventory_request.v1" as const,
      repository_path: repository,
      limit: 2,
    }
    const before = inventoryGitCandidates(request)

    // When
    runGit(repository, ["config", "core.abbrev", "12"])
    runGit(repository, ["config", "diff.renames", "true"])
    const after = inventoryGitCandidates(request)

    // Then
    expect(after).toEqual(before)
  })
})

async function createTemporaryRepository(): Promise<string> {
  const repository = await mkdtemp(join(tmpdir(), "goppi-candidate-inventory-"))
  temporaryRepositories.push(repository)
  runGit(repository, ["init"])
  runGit(repository, ["config", "user.name", "Synthetic Pilot"])
  runGit(repository, ["config", "user.email", "pilot@example.invalid"])
  await writeFile(join(repository, "notes.txt"), "first synthetic line\n", "utf8")
  runGit(repository, ["add", "notes.txt"])
  runGit(repository, ["commit", "-m", "synthetic initial candidate"])
  await writeFile(join(repository, "notes.txt"), "synthetic-solution-line\n", "utf8")
  runGit(repository, ["add", "notes.txt"])
  runGit(repository, ["commit", "-m", "synthetic changed candidate"])
  return repository
}

function fingerprintWorkingTree(repository: string): string {
  const status = execFileSync("git", ["-C", repository, "status", "--porcelain=v1", "-z"], {
    encoding: "utf8",
  })
  return `sha256:${createHash("sha256").update(status, "utf8").digest("hex")}`
}

function runGit(repository: string, arguments_: readonly string[]): void {
  execFileSync("git", ["-C", repository, ...arguments_], { encoding: "utf8" })
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\\"'\\\"'")}'`
}
