import { execFileSync } from "node:child_process"
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import {
  type GitCandidateInventoryError,
  inventoryGitCandidates,
} from "../../src/evalset/git-candidate-inventory.js"

const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })),
  )
})

describe("Git inventory resource boundary", () => {
  it("returns one typed resource-limit failure without a partial inventory", async () => {
    // Given
    const repository = await createRepository()
    const fakeGit = join(repository, "oversized-git.sh")
    const commitId = "a".repeat(40)
    await writeFile(
      fakeGit,
      [
        "#!/bin/sh",
        'case " $* " in',
        '  *" rev-parse "*)',
        `    printf '%s\\n' '${repository}'`,
        "    ;;",
        '  *" rev-list "*)',
        `    printf '%s\\n' '${commitId}'`,
        "    ;;",
        '  *" show "*)',
        `    printf '${commitId}\\000\\0000\\000safe subject'`,
        "    ;;",
        '  *" --name-only "*)',
        "    /usr/bin/yes p | /usr/bin/head -c 35651583",
        "    printf '\\000'",
        "    ;;",
        "  *)",
        "    /usr/bin/yes x | /usr/bin/head -c 35651584",
        "    ;;",
        "esac",
      ].join("\n"),
      "utf8",
    )
    await chmod(fakeGit, 0o700)

    // When
    const capture = () =>
      inventoryGitCandidates(
        {
          schema: "goppi.git_candidate_inventory_request.v1",
          repository_path: repository,
          limit: 1,
        },
        { gitExecutable: fakeGit },
      )

    // Then
    expect(capture).toThrowError(
      expect.objectContaining<Partial<GitCandidateInventoryError>>({ code: "resource_limit" }),
    )
  })

  it("enforces one outer deadline across the complete inventory", async () => {
    // Given
    const repository = await createRepository()
    const delayedGit = join(repository, "delayed-git.sh")
    await writeFile(
      delayedGit,
      ["#!/bin/sh", "/bin/sleep 0.06", 'exec /usr/bin/git "$@"'].join("\n"),
      "utf8",
    )
    await chmod(delayedGit, 0o700)

    // When
    const capture = () =>
      inventoryGitCandidates(
        {
          schema: "goppi.git_candidate_inventory_request.v1",
          repository_path: repository,
          limit: 1,
        },
        {
          gitExecutable: delayedGit,
          timeoutMilliseconds: 1_000,
          totalTimeoutMilliseconds: 90,
        },
      )

    // Then
    expect(capture).toThrowError(
      expect.objectContaining<Partial<GitCandidateInventoryError>>({ code: "resource_limit" }),
    )
  })
})

async function createRepository(): Promise<string> {
  const repository = await mkdtemp(join(tmpdir(), "goppi-git-resource-"))
  temporaryDirectories.push(repository)
  execFileSync("/usr/bin/git", ["-C", repository, "init"], { encoding: "utf8" })
  execFileSync("/usr/bin/git", ["-C", repository, "config", "user.name", "Resource Test"], {
    encoding: "utf8",
  })
  execFileSync(
    "/usr/bin/git",
    ["-C", repository, "config", "user.email", "resource@example.invalid"],
    { encoding: "utf8" },
  )
  await writeFile(join(repository, "tracked.txt"), "bounded\n", "utf8")
  execFileSync("/usr/bin/git", ["-C", repository, "add", "tracked.txt"], { encoding: "utf8" })
  execFileSync("/usr/bin/git", ["-C", repository, "commit", "-m", "bounded fixture"], {
    encoding: "utf8",
  })
  return repository
}
