import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import {
  runTaskWorldDockerFixture,
  type TaskWorldDockerFixtureInput,
} from "../../src/application/task-world/docker-fixture.js"
import { createDockerAttemptStore } from "../../src/runtime/docker-store.js"
import { type FolderMove, moveFolderDuring } from "../runtime/move-folder-fixture.js"

const roots = new Set<string>()
let move: FolderMove | undefined
const nonRootHost = (process.getuid?.() ?? 0) > 0 && (process.getgid?.() ?? 0) > 0

afterEach(async () => {
  move?.restore()
  move = undefined
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.clear()
})

describe.skipIf(!nonRootHost)("Goppi-owned model-free task-world preparation", () => {
  it("materializes the exact base before reporting Docker unavailability", async () => {
    const fixture = await createFixture()
    const before = git(fixture.source, ["status", "--porcelain=v1"])

    const result = await runTaskWorldDockerFixture(fixture.input)

    expect(result).toMatchObject({
      kind: "unavailable",
      code: "DOCKER_UNAVAILABLE",
      attempt_id: "fixture-one",
      next_action: "start_new_attempt",
    })
    const workspace = join(fixture.workspaceRoot, "fixture-one", "workspace")
    expect(await readFile(join(workspace, "README.md"), "utf8")).toBe("before\n")
    expect(await readdir(join(workspace, ".git"))).not.toEqual([])
    expect(git(workspace, ["remote"])).toBe("")
    expect(git(workspace, ["rev-parse", "HEAD^{tree}"])).toBe(
      git(fixture.source, ["rev-parse", `${fixture.base}^{tree}`]),
    )
    expect(git(fixture.source, ["status", "--porcelain=v1"])).toBe(before)
    await expect(runTaskWorldDockerFixture(fixture.input)).rejects.toMatchObject({
      code: "fixture_attempt_exists",
      nextAction: "start_new_attempt",
    })
  })

  it("rejects invalid edit paths before creating a workspace", async () => {
    const fixture = await createFixture()
    await expect(
      runTaskWorldDockerFixture({ ...fixture.input, existing_path: ".git/config" }),
    ).rejects.toMatchObject({ code: "fixture_paths_invalid" })
    expect(await readdir(fixture.workspaceRoot)).toEqual([])
  })

  it("rejects an added file below an existing file before modifying anything", async () => {
    const fixture = await createFixture()
    await expect(
      runTaskWorldDockerFixture({ ...fixture.input, added_path: "README.md/new.txt" }),
    ).rejects.toMatchObject({ code: "fixture_paths_invalid" })
    expect(await readdir(fixture.workspaceRoot)).toEqual([])
  })

  it("rejects an added file that would replace an existing base directory", async () => {
    const fixture = await createFixture(true)
    await expect(
      runTaskWorldDockerFixture({ ...fixture.input, added_path: "docs" }),
    ).rejects.toMatchObject({ code: "fixture_paths_invalid" })
    expect(await readdir(fixture.workspaceRoot)).toEqual([])
  })

  it("rejects invalid Docker identity and limits before creating a workspace", async () => {
    const fixture = await createFixture()
    await expect(
      runTaskWorldDockerFixture({ ...fixture.input, image_repo_digest: "node:latest" }),
    ).rejects.toMatchObject({ code: "fixture_request_invalid" })
    await expect(
      runTaskWorldDockerFixture({
        ...fixture.input,
        limits: { ...fixture.input.limits, memory_bytes: 0 },
      }),
    ).rejects.toMatchObject({ code: "fixture_request_invalid" })
    expect(await readdir(fixture.workspaceRoot)).toEqual([])
  })

  it("does not create a workspace for an already cancelled probe", async () => {
    const fixture = await createFixture()
    const controller = new AbortController()
    controller.abort()
    await expect(
      runTaskWorldDockerFixture(fixture.input, { signal: controller.signal }),
    ).rejects.toMatchObject({ code: "fixture_aborted" })
    expect(await readdir(fixture.workspaceRoot)).toEqual([])
  })

  it("rejects an existing project attempt before creating a second workspace", async () => {
    const fixture = await createFixture()
    const store = await createDockerAttemptStore(fixture.input.project_root)
    await store.reserve({
      attempt_id: "fixture-one",
      request_digest: `sha256:${"1".repeat(64)}`,
      image_repo_digest: `node@sha256:${"2".repeat(64)}`,
      image_id: `sha256:${"3".repeat(64)}`,
      platform: "linux",
      architecture: "amd64",
      container_name: "existing-attempt",
      project_scope_id: store.projectScopeId,
    })
    await expect(runTaskWorldDockerFixture(fixture.input)).rejects.toMatchObject({
      code: "fixture_attempt_exists",
      nextAction: "start_new_attempt",
    })
    expect(await readdir(fixture.workspaceRoot)).toEqual([])
  })

  it("asks to run again when the attempt folder is away for a moment at the first lookup", async () => {
    const fixture = await createFixture()
    const store = await createDockerAttemptStore(fixture.input.project_root)
    const attempt = join(fixture.input.project_root, ".goppi/docker-attempts/fixture-one")
    await store.reserve({
      attempt_id: "fixture-one",
      request_digest: `sha256:${"1".repeat(64)}`,
      image_repo_digest: `node@sha256:${"2".repeat(64)}`,
      image_id: `sha256:${"3".repeat(64)}`,
      platform: "linux",
      architecture: "amd64",
      container_name: "existing-attempt",
      project_scope_id: store.projectScopeId,
    })
    move = moveFolderDuring({ folder: attempt, when: ({ path }) => path === attempt, span: 1 })
    await expect(runTaskWorldDockerFixture(fixture.input)).rejects.toMatchObject({
      code: "fixture_attempt_changed",
      nextAction: undefined,
    })
    expect([move.moved(), move.inPlace()]).toEqual([true, true])
    expect(await readdir(fixture.workspaceRoot)).toEqual([])
    move.restore()
    await expect(runTaskWorldDockerFixture(fixture.input)).rejects.toMatchObject({
      code: "fixture_attempt_exists",
    })
  })

  it("points to a recorded attempt whose folder is away for a moment at the last lookup", async () => {
    const fixture = await createFixture()
    const docker = join(fixture.workspaceRoot, "..", "docker")
    // It accepts the image and refuses the container, so the attempt is recorded and then fails.
    await writeFile(
      docker,
      [
        "#!/bin/sh",
        '[ "$1" = --context ] && shift 2',
        'case "$1 $2" in',
        '"context show") echo default ;;',
        '"version --format") echo 29.9.2 ;;',
        '"info --format") case "$3" in *Security*) echo "[]" ;; *) echo \'"ENGINE"\' ;; esac ;;',
        `"image inspect") echo '[{"Id":"sha256:${"b".repeat(64)}","Os":"linux","Architecture":"amd64","RepoDigests":["${fixture.input.image_repo_digest}"]}]' ;;`,
        "*) exit 125 ;;",
        "esac",
        "",
      ].join("\n"),
    )
    await chmod(docker, 0o700)
    const attempt = join(fixture.input.project_root, ".goppi/docker-attempts/fixture-one")
    move = moveFolderDuring({
      folder: attempt,
      when: ({ path, stack }) =>
        path === attempt &&
        existsSync(join(attempt, "00-reserved.json")) &&
        stack().includes("hasDockerAttemptState"),
      span: 1,
    })
    const outcome = await runTaskWorldDockerFixture({ ...fixture.input, docker_executable: docker })
    expect([move.moved(), move.inPlace()]).toEqual([true, true])
    expect(outcome).toMatchObject({ kind: "unavailable", next_action: "inspect_docker_attempt" })
  }, 30_000)

  it("refuses a base file whose diagnostic edit would exceed the scan limit", async () => {
    const fixture = await createFixture(false, 8 * 1024 * 1024)
    await expect(runTaskWorldDockerFixture(fixture.input)).rejects.toMatchObject({
      code: "fixture_resource_limit",
    })
    expect(await readdir(fixture.workspaceRoot)).toEqual([])
  })

  it("rejects a workspace root within the source before writing", async () => {
    const fixture = await createFixture()
    await expect(
      runTaskWorldDockerFixture({ ...fixture.input, workspace_root: fixture.source }),
    ).rejects.toMatchObject({ code: "fixture_roots_invalid" })
    expect(await readdir(fixture.workspaceRoot)).toEqual([])
  })

  it("preserves an existing attempt directory and refuses to replace it", async () => {
    const fixture = await createFixture()
    const attempt = join(fixture.workspaceRoot, "fixture-one")
    await mkdir(attempt)
    await writeFile(join(attempt, "owner.txt"), "other owner")
    await expect(runTaskWorldDockerFixture(fixture.input)).rejects.toMatchObject({
      code: "fixture_attempt_exists",
      nextAction: "start_new_attempt",
    })
    expect(await readFile(join(attempt, "owner.txt"), "utf8")).toBe("other owner")
  })
})

async function createFixture(
  withNestedBase = false,
  baseBytes?: number,
): Promise<
  Readonly<{
    source: string
    base: string
    workspaceRoot: string
    input: TaskWorldDockerFixtureInput
  }>
> {
  const temporary = await mkdtemp(join(tmpdir(), "goppi-world-fixture-service-"))
  roots.add(temporary)
  const root = await realpath(temporary)
  const source = join(root, "source")
  const projectRoot = join(root, "project")
  const workspaceRoot = join(root, "workspaces")
  await mkdir(source)
  await mkdir(projectRoot)
  await mkdir(workspaceRoot)
  git(source, ["init", "-q"])
  git(source, ["config", "user.name", "Task World Test"])
  git(source, ["config", "user.email", "task-world@example.invalid"])
  await writeFile(
    join(source, "README.md"),
    baseBytes === undefined ? "before\n" : Buffer.alloc(baseBytes, 0x61),
  )
  if (withNestedBase) {
    await mkdir(join(source, "docs"))
    await writeFile(join(source, "docs", "notes.md"), "notes\n")
  }
  git(source, ["add", "-A"])
  git(source, ["commit", "-qm", "base"])
  const base = git(source, ["rev-parse", "HEAD"])
  await writeFile(join(source, "README.md"), "reference fix\n")
  git(source, ["add", "README.md"])
  git(source, ["commit", "-qm", "fix"])
  return {
    source,
    base,
    workspaceRoot,
    input: {
      draft: {
        schema: "goppi.task_world_draft_request.v1",
        repository_path: source,
        fix_commit: git(source, ["rev-parse", "HEAD"]),
        problem: "README contains the previous behavior",
        action: "edit README to reflect the behavior",
        expected: "README describes the corrected behavior",
      },
      project_root: projectRoot,
      workspace_root: workspaceRoot,
      attempt_id: "fixture-one",
      image_repo_digest: `node@sha256:${"a".repeat(64)}`,
      docker_executable: "/missing/docker",
      existing_path: "README.md",
      added_path: "new.txt",
      limits: {
        workload_timeout_ms: 10_000,
        docker_cli_timeout_ms: 10_000,
        output_bytes: 64 * 1_024,
        memory_bytes: 128 * 1_024 * 1_024,
        cpu_count: 1,
        pids: 64,
        tmpfs_bytes: 16 * 1_024 * 1_024,
      },
    },
  }
}

function git(repository: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", repository, ...args], { encoding: "utf8" }).trim()
}
