import { execFileSync } from "node:child_process"
import { chmod, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { inspectTaskWorldDelta } from "../../src/application/task-world/delta.js"
import { materializeTaskWorld } from "../../src/application/task-world/materialize.js"
import { runWorldCli } from "../../src/cli/world.js"

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("task-world workspace delta", () => {
  it("observes a multi-file delta without attributing an agent or tests", async () => {
    const { root, repository, fix, request } = await fixture()
    const workspace = join(root, "workspace")
    materializeTaskWorld({
      schema: "goppi.task_world_materialize_request.v1",
      draft: request,
      output_directory: workspace,
    })
    const input = deltaRequest(request, workspace)
    const original = inspectTaskWorldDelta(input)
    expect(original).toMatchObject({
      status: "no_changes_observed",
      changes: [],
      base_file_count: 3,
      observed_file_count: 3,
      producer_identity: "not_established",
      workspace_origin: "not_established",
      agent_execution: "not_observed",
      test_execution: "not_observed",
      reference_isolation: "not_established",
    })
    const sourceBefore = git(repository, ["status", "--porcelain=v1"])

    await writeFile(join(workspace, "src/a.ts"), "export const a = 'candidate'\n")
    await rm(join(workspace, "src/b.ts"))
    await writeFile(join(workspace, "src/new.ts"), "export const extra = true\n")
    await chmod(join(workspace, "scripts/run.sh"), 0o755)
    const observed = inspectTaskWorldDelta(input)

    expect(observed).toEqual(inspectTaskWorldDelta(input))
    expect(observed.status).toBe("unattributed_workspace_delta")
    expect(observed.changes.map((change) => [change.path, change.operation])).toEqual([
      ["scripts/run.sh", "modify"],
      ["src/a.ts", "modify"],
      ["src/b.ts", "delete"],
      ["src/new.ts", "add"],
    ])
    expect(observed.changes[0]).toMatchObject({
      before: { mode: "100644" },
      after: { mode: "100755" },
    })
    expect(observed.changes[1]).toMatchObject({
      before: { sha256: expect.stringMatching(/^sha256:/) },
      after: { sha256: expect.stringMatching(/^sha256:/) },
    })
    expect(observed.base_tree_oid).toBe(original.base_tree_oid)
    expect(observed.exposure_digest).toBe(original.exposure_digest)
    expect(observed.content_digest).not.toBe(original.content_digest)
    expect(JSON.stringify(observed)).not.toContain(fix)
    expect(JSON.stringify(observed)).not.toContain("REFERENCE_ONLY")
    expect(git(repository, ["status", "--porcelain=v1"])).toBe(sourceBefore)
    expect(await readFile(join(workspace, "src/a.ts"), "utf8")).toContain("candidate")
  })

  it("refuses source overlap, linked content and an oversized observed file", async () => {
    const { root, repository, request } = await fixture()
    const workspace = join(root, "workspace")
    materializeTaskWorld({
      schema: "goppi.task_world_materialize_request.v1",
      draft: request,
      output_directory: workspace,
    })
    expect(() => inspectTaskWorldDelta(deltaRequest(request, repository))).toThrowError(
      expect.objectContaining({ code: "workspace_invalid" }),
    )
    const plainDirectory = join(root, "plain")
    await mkdir(plainDirectory)
    expect(() => inspectTaskWorldDelta(deltaRequest(request, plainDirectory))).toThrowError(
      expect.objectContaining({ code: "workspace_invalid" }),
    )

    await symlink("/etc/passwd", join(workspace, "src/linked.ts"))
    expect(() => inspectTaskWorldDelta(deltaRequest(request, workspace))).toThrowError(
      expect.objectContaining({ code: "unsupported_tree_entry" }),
    )
    await rm(join(workspace, "src/linked.ts"))
    await mkdir(join(workspace, "src/.GIT"))
    await writeFile(join(workspace, "src/.GIT/config"), "[core]\n")
    expect(() => inspectTaskWorldDelta(deltaRequest(request, workspace))).toThrowError(
      expect.objectContaining({ code: "unsupported_tree_entry" }),
    )
    await rm(join(workspace, "src/.GIT"), { recursive: true })
    await link(join(workspace, "src/a.ts"), join(workspace, "src/hard.ts"))
    expect(() => inspectTaskWorldDelta(deltaRequest(request, workspace))).toThrowError(
      expect.objectContaining({ code: "unsupported_tree_entry" }),
    )
    await rm(join(workspace, "src/hard.ts"))
    await writeFile(join(workspace, "src/oversized.ts"), Buffer.alloc(8 * 1024 * 1024 + 1))
    expect(() => inspectTaskWorldDelta(deltaRequest(request, workspace))).toThrowError(
      expect.objectContaining({ code: "resource_limit" }),
    )
  })

  it("accepts a deeply nested base workspace that materialize creates", async () => {
    const nested = Array.from({ length: 33 }, (_, index) => `d${index}`).join("/")
    const { root, request } = await fixture(nested)
    const workspace = join(root, "workspace")
    materializeTaskWorld({
      schema: "goppi.task_world_materialize_request.v1",
      draft: request,
      output_directory: workspace,
    })

    expect(inspectTaskWorldDelta(deltaRequest(request, workspace))).toMatchObject({
      status: "no_changes_observed",
      changes: [],
      base_file_count: 4,
      observed_file_count: 4,
    })
  })

  it("routes the read-only delta through the CLI and refuses a missing workspace", async () => {
    const { root, repository, fix, request } = await fixture()
    const workspace = join(root, "workspace")
    materializeTaskWorld({
      schema: "goppi.task_world_materialize_request.v1",
      draft: request,
      output_directory: workspace,
    })
    await writeFile(join(workspace, "src/a.ts"), "export const a = 'candidate'\n")
    const stdout: string[] = []
    const stderr: string[] = []
    const args = [
      "delta",
      "--repo",
      repository,
      "--fix",
      fix,
      "--problem",
      request.problem,
      "--action",
      request.action,
      "--expected",
      request.expected,
    ]
    const context = {
      cwd: repository,
      stdout: (text: string) => stdout.push(text),
      stderr: (text: string) => stderr.push(text),
    }

    expect(runWorldCli([...args, "--workspace", workspace], context)).toBe(0)
    expect(JSON.parse(stdout.join(""))).toMatchObject({
      status: "unattributed_workspace_delta",
      changes: [{ path: "src/a.ts", operation: "modify" }],
    })
    expect(runWorldCli(args, context)).toBe(3)
    expect(stderr.join("")).toContain("world_usage_invalid")
  })
})

function deltaRequest(draft: ReturnType<typeof taskRequest>, workspace: string) {
  return { schema: "goppi.task_world_delta_request.v1", draft, workspace_path: workspace }
}

function taskRequest(repository: string, fix: string) {
  return {
    schema: "goppi.task_world_draft_request.v1",
    repository_path: repository,
    fix_commit: fix,
    problem: "the assessment show command misclassifies pending evidence",
    action: "run assessment show on prepared evidence",
    expected: "pending evidence is not called damaged",
  }
}

async function fixture(nested?: string): Promise<{
  root: string
  repository: string
  fix: string
  request: ReturnType<typeof taskRequest>
}> {
  const root = await mkdtemp(join(tmpdir(), "goppi-world-delta-"))
  roots.push(root)
  const repository = join(root, "source")
  await mkdir(repository)
  git(repository, ["init", "-q"])
  git(repository, ["config", "user.name", "Task World Test"])
  git(repository, ["config", "user.email", "task-world@example.invalid"])
  await mkdir(join(repository, "src"))
  await mkdir(join(repository, "scripts"))
  await writeFile(join(repository, "src/a.ts"), "export const a = 'base'\n")
  await writeFile(join(repository, "src/b.ts"), "export const b = 'base'\n")
  await writeFile(join(repository, "scripts/run.sh"), "#!/bin/sh\necho base\n")
  if (nested !== undefined) {
    await mkdir(join(repository, nested), { recursive: true })
    await writeFile(join(repository, nested, "deep.ts"), "export const deep = true\n")
  }
  git(repository, ["add", "."])
  git(repository, ["commit", "-qm", "base"])
  await writeFile(join(repository, "src/a.ts"), "export const a = 'reference'\n// REFERENCE_ONLY\n")
  git(repository, ["add", "src/a.ts"])
  git(repository, ["commit", "-qm", "fix"])
  const fix = git(repository, ["rev-parse", "HEAD"]).trim()
  return { root, repository, fix, request: taskRequest(repository, fix) }
}

function git(repository: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", repository, ...args], { encoding: "utf8" })
}
