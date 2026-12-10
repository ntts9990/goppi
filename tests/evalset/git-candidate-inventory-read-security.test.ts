import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import { inventoryGitCandidates } from "../../src/evalset/git-candidate-inventory.js"
import { readGitCommit } from "../../src/evalset/git-object-reader.js"

const temporaryRepositories: string[] = []

afterEach(async () => {
  await Promise.all(
    temporaryRepositories.splice(0).map((directory) => rm(directory, { recursive: true })),
  )
})

describe("Git candidate read security", () => {
  it("uses a minimal Git environment and disables replacement-object resolution", async () => {
    // Given
    const repository = await createTemporaryRepository()
    const probe = join(repository, "git-environment-probe.txt")
    const fakeGit = join(repository, "fake-git.sh")
    await writeFile(
      fakeGit,
      [
        "#!/bin/sh",
        `printf '%s\\n' "$@" > ${shellQuote(probe)}`,
        `printf 'secret=%s\\n' "${"$"}{GOPPI_TEST_AMBIENT_SECRET-unset}" >> ${shellQuote(probe)}`,
        `printf 'pager=%s/%s\\n' "${"$"}{GIT_PAGER-unset}" "${"$"}{PAGER-unset}" >> ${shellQuote(probe)}`,
        `printf 'config=%s/%s\\n' "${"$"}{GIT_CONFIG_NOSYSTEM-unset}" "${"$"}{GIT_CONFIG_GLOBAL-unset}" >> ${shellQuote(probe)}`,
        `printf 'locks=%s replace=%s prompt=%s\\n' "${"$"}{GIT_OPTIONAL_LOCKS-unset}" "${"$"}{GIT_NO_REPLACE_OBJECTS-unset}" "${"$"}{GIT_TERMINAL_PROMPT-unset}" >> ${shellQuote(probe)}`,
        `printf '${"a".repeat(40)}\\000${"a".repeat(40)}\\0000\\000forged metadata'`,
      ].join("\n"),
      "utf8",
    )
    await chmod(fakeGit, 0o700)
    const previousSecret = readEnvironmentValue("GOPPI_TEST_AMBIENT_SECRET")
    setEnvironmentValue("GOPPI_TEST_AMBIENT_SECRET", "must-not-reach-git")

    try {
      // When
      expect(() =>
        readGitCommit(repository, `sha256:${"a".repeat(64)}`, "a".repeat(40), {
          gitExecutable: fakeGit,
        }),
      ).toThrow("GIT_OBJECT_READ_FAILED")
    } finally {
      if (previousSecret === undefined) deleteEnvironmentValue("GOPPI_TEST_AMBIENT_SECRET")
      else setEnvironmentValue("GOPPI_TEST_AMBIENT_SECRET", previousSecret)
    }

    // Then
    const captured = await readFile(probe, "utf8")
    expect(captured).toContain("--no-replace-objects")
    expect(captured).toContain("--no-lazy-fetch")
    expect(captured).toContain("--no-optional-locks")
    expect(captured).toContain("--no-pager")
    expect(captured).toContain("secret=unset")
    expect(captured).toContain("pager=cat/cat")
    expect(captured).toMatch(/config=1\/.+/)
    expect(captured).toContain("locks=0 replace=1 prompt=0")
  })

  it("requires an explicit configured Git executable to be canonical and absolute", async () => {
    // Given
    const repository = await createTemporaryRepository()

    // When
    const invoke = () =>
      readGitCommit(repository, `sha256:${"a".repeat(64)}`, "a".repeat(40), {
        gitExecutable: "git",
      })

    // Then
    expect(invoke).toThrow("GIT_OBJECT_READ_FAILED")
  })

  it("bounds a blocked Git read with a typed failure", async () => {
    // Given
    const repository = await createTemporaryRepository()
    const fakeGit = join(repository, "blocking-git.sh")
    await writeFile(fakeGit, "#!/bin/sh\nsleep 1\n", "utf8")
    await chmod(fakeGit, 0o700)

    // When
    const read = () =>
      readGitCommit(repository, `sha256:${"a".repeat(64)}`, "a".repeat(40), {
        gitExecutable: fakeGit,
        timeoutMilliseconds: 25,
      })

    // Then
    expect(read).toThrow("GIT_OBJECT_READ_FAILED")
  })

  it("uses one configured Git executable and timeout policy for every commit-read operation", async () => {
    // Given
    const repository = await createTemporaryRepository()
    const probe = join(repository, "configured-git-probe.txt")
    const fakeGit = join(repository, "configured-git.sh")
    const commitId = "a".repeat(40)
    const parentCommitId = "b".repeat(40)
    await writeFile(
      fakeGit,
      [
        "#!/bin/sh",
        `printf '%s\\n' "$@" >> ${shellQuote(probe)}`,
        'case " $* " in',
        '  *" show "*)',
        `    printf '${commitId}\\000${parentCommitId}\\0000\\000fix: trusted executable'`,
        "    ;;",
        "  *)",
        "    printf 'app.ts\\000'",
        "    ;;",
        "esac",
      ].join("\n"),
      "utf8",
    )
    await chmod(fakeGit, 0o700)

    // When
    const result = readGitCommit(repository, `sha256:${"a".repeat(64)}`, commitId, {
      gitExecutable: fakeGit,
      timeoutMilliseconds: 5_000,
    })

    // Then
    const captured = await readFile(probe, "utf8")
    expect(result.sourceCommit.commit_id).toBe(commitId)
    expect(captured.match(/^show$/gm)).toHaveLength(1)
    expect(captured.match(/^diff-tree$/gm)).toHaveLength(2)
  })

  it("does not use replacement refs when reading a candidate commit", async () => {
    // Given
    const repository = await createTemporaryRepository()
    const protectedCommit = git(repository, ["rev-parse", "HEAD"]).trim()
    const parentCommit = git(repository, ["rev-parse", "HEAD^"]).trim()
    const replacementCommit = execFileSync(
      "git",
      ["-C", repository, "commit-tree", `${parentCommit}^{tree}`, "-p", parentCommit],
      { encoding: "utf8", input: "fix: replacement subject\n" },
    ).trim()
    runGit(repository, ["replace", protectedCommit, replacementCommit])
    const before = fingerprintRepository(repository)

    // When
    const inventory = inventoryGitCandidates({
      schema: "goppi.git_candidate_inventory_request.v1",
      repository_path: repository,
      limit: 2,
    })
    const after = fingerprintRepository(repository)

    // Then
    const candidate = inventory.candidates.find(
      ({ commit_id: commitId }) => commitId === protectedCommit,
    )
    expect(candidate?.subject_digest).toBe(
      calculateLengthPrefixedSha256(["goppi:git-subject:v1", "synthetic changed candidate\n"]),
    )
    expect(after).toBe(before)
  })

  it("rejects a Git response whose parent topology cannot represent the requested commit", async () => {
    // Given
    const repository = await createTemporaryRepository()
    const commitId = "a".repeat(40)
    const fakeGit = join(repository, "self-parent-git.sh")
    await writeFile(
      fakeGit,
      `#!/bin/sh\nprintf '${commitId}\\000${commitId}\\0000\\000forged metadata'\n`,
      "utf8",
    )
    await chmod(fakeGit, 0o700)

    // When
    const read = () =>
      readGitCommit(repository, `sha256:${"a".repeat(64)}`, commitId, {
        gitExecutable: fakeGit,
      })

    // Then
    expect(read).toThrow("GIT_OBJECT_READ_FAILED")
  })
})

async function createTemporaryRepository(): Promise<string> {
  const repository = await mkdtemp(join(tmpdir(), "goppi-candidate-inventory-security-"))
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

function fingerprintRepository(repository: string): string {
  return `sha256:${createHash("sha256")
    .update(git(repository, ["status", "--porcelain=v1", "-z"]), "utf8")
    .update(git(repository, ["show-ref", "--head"]), "utf8")
    .update(git(repository, ["count-objects", "-v"]), "utf8")
    .digest("hex")}`
}

function runGit(repository: string, arguments_: readonly string[]): void {
  execFileSync("git", ["-C", repository, ...arguments_], { encoding: "utf8" })
}

function git(repository: string, arguments_: readonly string[]): string {
  return execFileSync("git", ["-C", repository, ...arguments_], { encoding: "utf8" })
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\\"'\\\"'")}'`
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
