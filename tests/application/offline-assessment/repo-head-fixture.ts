import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

import { findTrustedGitExecutable } from "../../../src/evalset/git-executable.js"

// Synthetic repositories for the `repo_head` tests, made with this host's Git under an environment
// that reads no user or system configuration. A test writes every byte of them.

const GIT = findTrustedGitExecutable() ?? "git"
const ENVIRONMENT = {
  PATH: process.env["PATH"] ?? "",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@goppi.invalid",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@goppi.invalid",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
}

export function fixtureGit(cwd: string, args: readonly string[], input?: string | Buffer): string {
  const result = spawnSync(GIT, [...args], {
    cwd,
    env: ENVIRONMENT,
    ...(input === undefined ? {} : { input }),
    maxBuffer: 256 * 1024 * 1024,
  })
  if (result.status !== 0)
    throw new Error(`fixture git ${args.join(" ")} failed: ${result.stderr.toString()}`)
  return result.stdout.toString()
}

export type RepoHeadFixture = Readonly<{
  /** The bytes `git bundle create <file> HEAD` wrote. */
  bundle: Buffer
  commit: string
  bundle_digest: string
  /** The repository, for a test that changes it further. */
  repository: string
}>

/** The bundle of a repository's HEAD, with its commit and digest. */
export function bundleHead(repository: string): RepoHeadFixture {
  const file = join(
    dirname(repository),
    `${createHash("sha256").update(repository).digest("hex").slice(0, 8)}.bundle`,
  )
  fixtureGit(repository, ["bundle", "create", file, "HEAD"])
  const bundle = readFileSync(file)
  return {
    bundle,
    commit: fixtureGit(repository, ["rev-parse", "HEAD"]).trim(),
    bundle_digest: `sha256:${createHash("sha256").update(bundle).digest("hex")}`,
    repository,
  }
}

/** A new repository under `root` with no commit yet. */
export function emptyRepository(root: string): string {
  const repository = mkdtempSync(join(root, "repository-"))
  fixtureGit(repository, ["init", "-q", "--initial-branch=main"])
  return repository
}

/**
 * A repository with one commit that holds `files`, and the bundle of its HEAD. A path that ends
 * with `*` is committed without the star as an executable file.
 */
export function repositoryBundle(
  root: string,
  files: Readonly<Record<string, string | Buffer>>,
): RepoHeadFixture {
  const repository = emptyRepository(root)
  for (const [name, content] of Object.entries(files)) {
    const executable = name.endsWith("*")
    const path = join(repository, executable ? name.slice(0, -1) : name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
    chmodSync(path, executable ? 0o755 : 0o644)
  }
  fixtureGit(repository, ["add", "--all"])
  fixtureGit(repository, ["commit", "-q", "-m", "submission"])
  return bundleHead(repository)
}

/**
 * A repository whose one commit holds exactly the tree that `git mktree` makes of `entries`
 * (`<mode> <type> <object>\t<name>` lines), for trees that a work tree cannot hold.
 */
export function treeBundle(
  root: string,
  entries: (repository: string) => readonly string[],
): RepoHeadFixture {
  const repository = emptyRepository(root)
  const tree = fixtureGit(
    repository,
    ["mktree", "--missing"],
    `${entries(repository).join("\n")}\n`,
  ).trim()
  const commit = fixtureGit(repository, ["commit-tree", "-m", "crafted", tree]).trim()
  fixtureGit(repository, ["update-ref", "HEAD", commit])
  return bundleHead(repository)
}

/** The object ID of a blob with this content, written into the repository. */
export function blob(repository: string, content: string | Buffer): string {
  return fixtureGit(repository, ["hash-object", "-w", "--stdin"], content).trim()
}
