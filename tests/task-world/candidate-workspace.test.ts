import { execFileSync, spawnSync } from "node:child_process"
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"
import { createTaskWorldCandidateScope } from "../../src/application/task-world/candidate-scope.js"
import { materializeTaskWorldCandidateWorkspace } from "../../src/application/task-world/candidate-workspace.js"
import { runWorldMakeWorkspaceCli } from "../../src/cli/world-make-workspace.js"
import { verifyTaskWorldCandidateWorkspaceReceipt } from "../../src/contracts/task-world-candidate-workspace.js"
import { scanTaskWorldWorkspace } from "../../src/runtime/task-world-workspace-reader.js"

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("selected base Git workspace", () => {
  it("contains only selected verified blobs and a derived history without held material", async () => {
    const fixture = await repositoryFixture()
    const selection = selectionRequest(fixture.source, fixture.fix)
    const scope = createTaskWorldCandidateScope(selection)
    const before = git(fixture.source, ["status", "--porcelain=v1"])
    const output = join(fixture.root, "candidate-workspace")

    const receipt = materializeTaskWorldCandidateWorkspace({
      schema: "goppi.task_world_candidate_workspace_request.v1",
      selection,
      expected_scope_digest: scope.content_digest,
      output_directory: output,
    })

    expect(receipt).toMatchObject({
      schema: "goppi.task_world_candidate_workspace_receipt.v1",
      workspace_path: await realpath(output),
      source_base_commit: fixture.base,
      source_base_tree_oid: scope.base_tree_oid,
      scope_digest: scope.content_digest,
      exposure_digest: scope.exposure_digest,
      file_count: 4,
      byte_count: scope.candidate_byte_count,
      workspace_type: "selected_base_tree",
      reference_fix_object: "absent",
      source_remote: "none",
      content_review: "required",
      answer_leakage_review: "not_performed",
      host_filesystem_scope: "not_assessed",
      candidate_access: "not_authorized",
      agent_execution: "not_started",
    })
    expect(verifyTaskWorldCandidateWorkspaceReceipt(receipt)).toEqual(receipt)
    expect(() =>
      verifyTaskWorldCandidateWorkspaceReceipt({
        ...receipt,
        workspace_path: join(fixture.root, "somewhere-else"),
      }),
    ).toThrow("TASK_WORLD_CANDIDATE_WORKSPACE_LOCATION_MISMATCH")
    const second = materializeTaskWorldCandidateWorkspace({
      schema: "goppi.task_world_candidate_workspace_request.v1",
      selection,
      expected_scope_digest: scope.content_digest,
      output_directory: join(fixture.root, "second-workspace"),
    })
    expect(second.content_digest).toBe(receipt.content_digest)
    expect(second.workspace_binding_digest).not.toBe(receipt.workspace_binding_digest)
    expect(second.derived_tree_oid).toBe(receipt.derived_tree_oid)
    expect(receipt.derived_tree_oid).not.toBe(scope.base_tree_oid)
    expect(git(output, ["rev-parse", "HEAD^{tree}"])).toBe(receipt.derived_tree_oid)
    expect(git(output, ["status", "--porcelain=v1"])).toBe("")
    expect(git(output, ["remote"])).toBe("")
    expect(git(output, ["ls-files"])).toBe(
      ["assets/bytes.bin", "package.json", "scripts/run.sh", "src/assessment.ts"].join("\n"),
    )
    expect(await readFile(join(output, "assets/bytes.bin"))).toEqual(Buffer.from([0xff, 0, 0xfe]))
    expect((await stat(join(output, "scripts/run.sh"))).mode & 0o111).toBe(0o111)
    expect(await readFile(join(output, "src/assessment.ts"), "utf8")).toBe(
      "export const assessment = 'damaged'\n",
    )
    for (const held of [
      ".gitignore",
      ".goppi/held.txt",
      "src/assessment.test.ts",
      "src/private/secret.ts",
      "src/．private/secret.ts",
    ]) {
      await expect(readFile(join(output, held))).rejects.toMatchObject({ code: "ENOENT" })
    }
    expect(
      spawnSync("git", ["-C", output, "cat-file", "-e", `${fixture.fix}^{commit}`]).status,
    ).not.toBe(0)
    expect(await scanTaskWorldWorkspace(output)).toMatchObject({
      files: scope.files.map(({ path, mode, sha256, size_bytes }) => ({
        path,
        mode,
        sha256,
        size_bytes,
      })),
    })
    expect(JSON.stringify(receipt)).not.toContain(fixture.fix)
    expect(JSON.stringify(receipt)).not.toContain("HELD_SECRET")
    expect(git(fixture.source, ["status", "--porcelain=v1"])).toBe(before)
  })

  it("refuses a stale digest, existing output and source overlap without replacing files", async () => {
    const fixture = await repositoryFixture()
    const selection = selectionRequest(fixture.source, fixture.fix)
    const scope = createTaskWorldCandidateScope(selection)
    const stale = join(fixture.root, "stale")
    expect(() =>
      materializeTaskWorldCandidateWorkspace({
        schema: "goppi.task_world_candidate_workspace_request.v1",
        selection,
        expected_scope_digest: `sha256:${"0".repeat(64)}`,
        output_directory: stale,
      }),
    ).toThrowError(expect.objectContaining({ code: "scope_mismatch" }))
    await expect(stat(stale)).rejects.toMatchObject({ code: "ENOENT" })

    const existing = join(fixture.root, "existing")
    await mkdir(existing)
    await writeFile(join(existing, "marker.txt"), "keep\n")
    expect(() =>
      materializeTaskWorldCandidateWorkspace({
        schema: "goppi.task_world_candidate_workspace_request.v1",
        selection,
        expected_scope_digest: scope.content_digest,
        output_directory: existing,
      }),
    ).toThrowError(expect.objectContaining({ code: "output_invalid" }))
    expect(await readFile(join(existing, "marker.txt"), "utf8")).toBe("keep\n")
    expect(() =>
      materializeTaskWorldCandidateWorkspace({
        schema: "goppi.task_world_candidate_workspace_request.v1",
        selection,
        expected_scope_digest: scope.content_digest,
        output_directory: join(fixture.source, "nested"),
      }),
    ).toThrowError(expect.objectContaining({ code: "output_invalid" }))
  })

  it("uses one clear CLI receipt and names unmet content review in human mode", async () => {
    const fixture = await repositoryFixture()
    const selection = selectionRequest(fixture.source, fixture.fix)
    const scope = createTaskWorldCandidateScope(selection)
    const args = [
      "--repo",
      fixture.source,
      "--fix",
      fixture.fix,
      "--problem",
      selection.draft.problem,
      "--action",
      selection.draft.action,
      "--expected",
      selection.draft.expected,
      "--include",
      "src/",
      "--include",
      "package.json",
      "--include",
      "scripts/run.sh",
      "--include",
      "assets/bytes.bin",
      "--scope-digest",
      scope.content_digest,
      "--output",
      join(fixture.root, "cli-workspace"),
    ]
    const stdout: string[] = []
    const stderr: string[] = []
    const context = {
      cwd: fixture.source,
      stdout: (text: string) => stdout.push(text),
      stderr: (text: string) => stderr.push(text),
    }
    expect(runWorldMakeWorkspaceCli(args, context)).toBe(0)
    expect(stderr).toEqual([])
    expect(JSON.parse(stdout.join(""))).toMatchObject({
      scope_digest: scope.content_digest,
      candidate_access: "not_authorized",
    })
    stdout.length = 0
    expect(
      runWorldMakeWorkspaceCli(
        [...args.slice(0, -1), join(fixture.root, "human-workspace"), "--human"],
        context,
      ),
    ).toBe(0)
    expect(stdout.join("")).toContain("Review included contents and host access")
    expect(stdout.join("")).toContain("Candidate access is not authorized")
    stderr.length = 0
    expect(runWorldMakeWorkspaceCli(args.slice(0, -2), context)).toBe(3)
    expect(stderr.join("")).toContain("world_workspace_usage_invalid")
    stderr.length = 0
    const staleArgs = [...args]
    staleArgs[staleArgs.indexOf("--scope-digest") + 1] = `sha256:${"0".repeat(64)}`
    staleArgs[staleArgs.indexOf("--output") + 1] = join(fixture.root, "stale-cli")
    expect(runWorldMakeWorkspaceCli(staleArgs, context)).toBe(3)
    expect(JSON.parse(stderr.join(""))).toMatchObject({
      error: { code: "scope_mismatch", next_action: "review_file_selection" },
    })
    await expect(stat(join(fixture.root, "stale-cli"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("rejects a linked base tree before creating the candidate output", async () => {
    const fixture = await repositoryFixture(true)
    const output = join(fixture.root, "unsafe")
    expect(() =>
      materializeTaskWorldCandidateWorkspace({
        schema: "goppi.task_world_candidate_workspace_request.v1",
        selection: selectionRequest(fixture.source, fixture.fix),
        expected_scope_digest: `sha256:${"0".repeat(64)}`,
        output_directory: output,
      }),
    ).toThrowError(expect.objectContaining({ code: "unsupported_tree_entry" }))
    await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" })
  })
})

function selectionRequest(source: string, fix: string) {
  return {
    schema: "goppi.task_world_candidate_scope_request.v1",
    draft: {
      schema: "goppi.task_world_draft_request.v1",
      repository_path: source,
      fix_commit: fix,
      problem: "assessment show misclassifies pending evidence",
      action: "run assessment show",
      expected: "show pending evidence correctly",
    },
    include: ["src/", "package.json", "scripts/run.sh", "assets/bytes.bin"],
  }
}

async function repositoryFixture(withSymlink = false) {
  const root = await mkdtemp(join(tmpdir(), "goppi-candidate-workspace-"))
  roots.push(root)
  const source = join(root, "source")
  await mkdir(source)
  const gitSource = (args: readonly string[]) => git(source, args)
  gitSource(["init", "-q"])
  gitSource(["config", "user.name", "Candidate Workspace Test"])
  gitSource(["config", "user.email", "task-world@example.invalid"])
  await mkdir(join(source, "src/private"), { recursive: true })
  await mkdir(join(source, "src/．private"), { recursive: true })
  await mkdir(join(source, ".goppi"))
  await mkdir(join(source, "scripts"))
  await mkdir(join(source, "assets"))
  await writeFile(join(source, ".gitignore"), ".goppi/\n")
  await writeFile(join(source, ".goppi/held.txt"), "HELD_SECRET\n")
  await writeFile(join(source, "src/assessment.test.ts"), "HELD_SECRET\n")
  await writeFile(join(source, "src/private/secret.ts"), "HELD_SECRET\n")
  await writeFile(join(source, "src/．private/secret.ts"), "HELD_SECRET\n")
  await writeFile(join(source, "src/assessment.ts"), "export const assessment = 'damaged'\n")
  await writeFile(join(source, "package.json"), '{"name":"candidate"}\n')
  await writeFile(join(source, "scripts/run.sh"), "#!/bin/sh\nexit 0\n")
  await chmod(join(source, "scripts/run.sh"), 0o755)
  await writeFile(join(source, "assets/bytes.bin"), Buffer.from([0xff, 0, 0xfe]))
  if (withSymlink) await symlink("assessment.ts", join(source, "src/link.ts"))
  gitSource(["add", "-f", "."])
  gitSource(["commit", "-qm", "base"])
  const base = gitSource(["rev-parse", "HEAD"])
  await writeFile(
    join(source, "src/assessment.ts"),
    "export const assessment = 'fixed' // HELD_SECRET\n",
  )
  gitSource(["add", "src/assessment.ts"])
  gitSource(["commit", "-qm", "fix"])
  return { root, source, base, fix: gitSource(["rev-parse", "HEAD"]) }
}

function git(root: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim()
}
