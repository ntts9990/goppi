import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach } from "vitest"
import { initializeProject } from "../../src/application/init.js"

const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })),
  )
})

export async function createInventoryFixture(): Promise<
  Readonly<{ readonly project: string; readonly repository: string }>
> {
  const project = await mkdtemp(join(tmpdir(), "goppi-inventory-project-"))
  const repository = await mkdtemp(join(tmpdir(), "goppi-inventory-source-"))
  temporaryDirectories.push(project, repository)
  await mkdir(join(project, "harness"))
  await initializeProject(project, "./harness")
  git(repository, ["init", "--quiet"])
  git(repository, ["config", "user.name", "goppi test"])
  git(repository, ["config", "user.email", "goppi@example.invalid"])
  await commit(repository, "first.txt", "first\n", "feat: first candidate")
  await commit(repository, "second.txt", "second\n", "fix: second candidate")
  return { project, repository }
}

export async function createInventoryFixtureWithRepositorySuffix(
  suffix: string,
): Promise<Readonly<{ readonly project: string; readonly repository: string }>> {
  const fixture = await createInventoryFixture()
  const renamedRepository = `${fixture.repository}${suffix}`
  await rename(fixture.repository, renamedRepository)
  const repositoryIndex = temporaryDirectories.indexOf(fixture.repository)
  if (repositoryIndex < 0) throw new Error("temporary repository was not tracked")
  temporaryDirectories[repositoryIndex] = renamedRepository
  return { project: fixture.project, repository: renamedRepository }
}

export async function createProjectRepositoryFixture(): Promise<
  Readonly<{ readonly project: string; readonly repository: string }>
> {
  const project = await mkdtemp(join(tmpdir(), "goppi-inventory-project-source-"))
  temporaryDirectories.push(project)
  await mkdir(join(project, "harness"))
  await initializeProject(project, "./harness")
  await initializeRepository(project)
  await commit(project, "candidate.txt", "candidate\n", "feat: project candidate")
  return { project, repository: project }
}

export async function createNestedProjectRepositoryFixture(): Promise<
  Readonly<{ readonly project: string; readonly repositorySubdirectory: string }>
> {
  const repository = await mkdtemp(join(tmpdir(), "goppi-inventory-source-project-"))
  const project = join(repository, "goppi-project")
  temporaryDirectories.push(repository)
  await initializeRepository(repository)
  await commit(repository, "candidate.txt", "candidate\n", "feat: source candidate")
  await mkdir(join(project, "harness"), { recursive: true })
  await initializeProject(project, "./harness")
  return { project, repositorySubdirectory: join(project, "harness") }
}

export function fingerprintRepository(repository: string): string {
  return [
    git(repository, ["rev-parse", "HEAD"]),
    git(repository, ["status", "--porcelain=v2", "--untracked-files=all"]),
    git(repository, ["for-each-ref", "--format=%(refname):%(objectname)"]),
  ].join("\n")
}

export function commandRequest(root: string, args: readonly string[]) {
  return {
    schema: "goppi.command_request.v1" as const,
    command: "evalset" as const,
    args,
    format: "json" as const,
    host: { kind: "cli" as const, trusted: true, has_ui: false },
    system: {
      cwd: root,
      env: {},
      node_version: process.versions.node,
      platform: process.platform,
    },
  }
}

function git(repository: string, args: readonly string[]): string {
  const { PATH: executablePath } = process.env
  return execFileSync("git", ["-C", repository, ...args], {
    encoding: "utf8",
    env: { PATH: executablePath, HOME: tmpdir() },
  })
}

async function commit(
  repository: string,
  name: string,
  contents: string,
  subject: string,
): Promise<void> {
  await writeFile(join(repository, name), contents, "utf8")
  git(repository, ["add", name])
  git(repository, ["commit", "--quiet", "-m", subject])
}

async function initializeRepository(repository: string): Promise<void> {
  git(repository, ["init", "--quiet"])
  git(repository, ["config", "user.name", "goppi test"])
  git(repository, ["config", "user.email", "goppi@example.invalid"])
}
