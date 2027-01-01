import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createTaskWorldCandidateScope } from "../../src/application/task-world/candidate-scope.js"
import {
  createTaskWorldTask,
  listTaskWorldTasks,
  readTaskWorldFileManifest,
  readTaskWorldTask,
  recordTaskWorldFileReview,
  resumeTaskWorldTask,
} from "../../src/application/task-world/task-service.js"
import { runTaskCli } from "../../src/cli/task.js"
import { ownTemporaryRoot } from "../support/temporary-directory.js"

const roots: string[] = []

beforeEach(ownTemporaryRoot)
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("one durable coding-task owner", () => {
  it("lists an empty project without creating task state", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-task-empty-list-"))
    roots.push(root)
    expect(await listTaskWorldTasks(root)).toMatchObject({ task_ids: [], count: 0 })
    expect(await readdir(root)).toEqual([])
  })

  it("paginates more than 100 task IDs without losing an interrupted creation", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-task-list-pages-"))
    roots.push(root)
    const namespace = join(root, ".goppi/task-world-tasks")
    await mkdir(namespace, { recursive: true, mode: 0o700 })
    for (let index = 0; index < 105; index += 1) {
      await mkdir(join(namespace, `task-${index.toString(16).padStart(32, "0")}`), { mode: 0o700 })
    }
    const first = await listTaskWorldTasks(root)
    expect(first).toMatchObject({ count: 100 })
    expect(first.next_cursor).toBe(first.task_ids.at(-1))
    if (first.next_cursor === null) throw new TypeError("TASK_LIST_CURSOR_MISSING")
    const second = await listTaskWorldTasks(root, { cursor: first.next_cursor })
    expect(second).toMatchObject({ count: 5, next_cursor: null })
    expect(new Set([...first.task_ids, ...second.task_ids]).size).toBe(105)
  })

  it("keeps the reference private and reports exact missing gates without running anything", async () => {
    const fixture = await repositoryFixture()
    const request = createRequest(fixture)
    const before = git(fixture.source, ["status", "--porcelain=v1"])
    const created = await createTaskWorldTask(request)
    expect(await listTaskWorldTasks(fixture.projectRoot)).toMatchObject({
      schema: "goppi.task_world_task_list.v1",
      task_ids: [request.task_id],
      count: 1,
    })
    expect(created).toMatchObject({
      schema: "goppi.task_world_task_view.v1",
      task_id: request.task_id,
      state: "workspace_ready",
      workspace_integrity: "matches_record",
      selected_file_count: 1,
      content_review: "not_recorded",
      independent_acceptance: "not_authored",
      execution_gate: "not_prepared",
      attempt_outcome: null,
      policy_attempt: "not_prepared",
      candidate_access: "not_authorized",
      agent_execution: "not_started",
      model_execution: "not_started",
      patch_receipt: "not_applicable",
      acceptance_run: "not_applicable",
      readiness: "blocked",
      missing: ["content_review", "independent_acceptance", "execution_policy"],
      next_action: "review_files",
    })
    expect(created).not.toHaveProperty("execution_policy")
    expect(created.workspace_path).toBe(
      await realpath(join(fixture.workspaceRoot, created.task_id)),
    )
    expect(await readFile(join(created.workspace_path ?? "", "src/assessment.ts"), "utf8")).toBe(
      "export const assessment = 'damaged'\n",
    )
    await expect(
      readFile(join(created.workspace_path ?? "", "src/assessment.test.ts")),
    ).rejects.toMatchObject({
      code: "ENOENT",
    })
    const projectTask = join(fixture.projectRoot, ".goppi/task-world-tasks", created.task_id)
    const privateIntent = await readFile(join(projectTask, "00-intent.json"), "utf8")
    const publicCreated = await readFile(join(projectTask, "10-created.json"), "utf8")
    expect(privateIntent).toContain(fixture.fix)
    expect(publicCreated).not.toContain(fixture.fix)
    expect(JSON.stringify(created)).not.toContain(fixture.fix)
    expect(JSON.stringify(created)).not.toContain("HELD_SECRET")
    expect(git(fixture.source, ["status", "--porcelain=v1"])).toBe(before)

    const shown = await readTaskWorldTask(fixture.projectRoot, created.task_id)
    expect(shown).toMatchObject({
      workspace_integrity: "not_checked",
      next_action: "check_task",
      missing: [
        "content_review",
        "independent_acceptance",
        "execution_policy",
        "workspace_integrity",
      ],
    })
    const checked = await readTaskWorldTask(fixture.projectRoot, created.task_id, true)
    expect(checked).toMatchObject({
      workspace_integrity: "matches_record",
      next_action: "review_files",
    })
    const existing = await createTaskWorldTask(request)
    expect(existing?.task_id).toBe(created.task_id)
    expect(await readdir(projectTask)).toEqual(["00-intent.json", "10-created.json"])

    await rm(fixture.source, { recursive: true })
    expect(await readTaskWorldTask(fixture.projectRoot, created.task_id, true)).toMatchObject({
      workspace_integrity: "matches_record",
    })

    await writeFile(join(created.workspace_path ?? "", "src/assessment.ts"), "changed\n")
    expect(await readTaskWorldTask(fixture.projectRoot, created.task_id, true)).toMatchObject({
      workspace_integrity: "changed",
      next_action: "repair_workspace",
      readiness: "blocked",
    })
  })

  it("binds an operator declaration to selected bytes after source removal and marks drift stale", async () => {
    const fixture = await repositoryFixture()
    const created = await createTaskWorldTask(createRequest(fixture))
    const manifest = await readTaskWorldFileManifest(fixture.projectRoot, created.task_id)
    expect(manifest).toMatchObject({
      schema: "goppi.task_world_task_file_manifest.v1",
      task_id: created.task_id,
      audience: "operator_only",
    })
    expect(manifest?.files.map((file) => file.path)).toEqual(["src/assessment.ts"])
    expect(JSON.stringify(manifest)).not.toContain(fixture.fix)
    expect(JSON.stringify(manifest)).not.toContain("HELD_SECRET")
    await rm(fixture.source, { recursive: true })
    const reason = "Reviewed the selected source for answer, verifier, and secret leakage"
    const reviewed = await recordTaskWorldFileReview({
      project_root: fixture.projectRoot,
      task_id: created.task_id,
      manifest_digest: manifest?.content_digest,
      decision: "acceptable",
      reviewer_label: "operator-one",
      reason,
    })
    expect(reviewed).toMatchObject({
      content_review: "declared_acceptable_current",
      file_review_provenance: "operator_declared_unverified",
      readiness: "blocked",
      missing: ["independent_acceptance", "execution_policy"],
      next_action: "prepare_independent_acceptance",
    })
    expect(JSON.stringify(reviewed)).not.toContain(reason)
    expect(JSON.stringify(reviewed)).not.toContain("operator-one")
    const reviewPath = join(
      fixture.projectRoot,
      ".goppi/task-world-tasks",
      created.task_id,
      "20-file-review.json",
    )
    expect(await readFile(reviewPath, "utf8")).toContain(reason)
    expect(await readTaskWorldTask(fixture.projectRoot, created.task_id)).toMatchObject({
      content_review: "declared_acceptable_unchecked",
      next_action: "check_task",
    })
    expect(await readTaskWorldTask(fixture.projectRoot, created.task_id, true)).toMatchObject({
      content_review: "declared_acceptable_current",
      next_action: "prepare_independent_acceptance",
    })
    await writeFile(join(created.workspace_path ?? "", "src/assessment.ts"), "changed\n")
    expect(await readTaskWorldTask(fixture.projectRoot, created.task_id, true)).toMatchObject({
      content_review: "declared_stale",
      workspace_integrity: "changed",
      missing: [
        "content_review",
        "independent_acceptance",
        "execution_policy",
        "workspace_integrity",
      ],
      next_action: "repair_workspace",
    })
    const human: string[] = []
    expect(
      await runTaskCli(
        ["check", "--project", fixture.projectRoot, "--task", created.task_id, "--human"],
        { cwd: fixture.root, stdout: (text) => human.push(text), stderr: () => undefined },
      ),
    ).toBe(3)
    expect(human.join("").trimEnd().split("\n")).toHaveLength(3)
    const firstRecord = human.join("").match(/^Record: (.+)$/mu)?.[1] ?? ""
    const firstLog = JSON.parse(await readFile(firstRecord, "utf8"))
    expect(firstLog.stdout).toContain("declared_stale")
    expect(firstLog.full_text).toContain("identity and content safety are unverified")
  })

  it("keeps one record per result when check, evaluate and run repeat with --human", async () => {
    const fixture = await repositoryFixture()
    const created = await createTaskWorldTask(createRequest(fixture))
    const task = ["--project", fixture.projectRoot, "--task", created.task_id]
    const evaluate = ["evaluate", ...task, "--workspace-root", join(fixture.root, "evaluator")]
    const run = ["run", ...task, "--workspace-root", join(fixture.root, "attempts")]
    const recordOf = async (argv: readonly string[]): Promise<string> => {
      let output = ""
      const print = (text: string) => {
        output += text
      }
      const context = { cwd: fixture.root, stdout: print, stderr: print }
      expect(await runTaskCli([...argv, "--human"], context)).toBe(3)
      return output.match(/^Record: (.+)$/mu)?.[1] ?? ""
    }
    const records = async () => {
      const directories = (await readdir(tmpdir())).filter((name) =>
        name.startsWith("goppi-task-output-"),
      )
      expect(directories).toHaveLength(1)
      return readdir(join(tmpdir(), directories[0] ?? ""))
    }

    const paths = new Set<string>()
    for (let round = 0; round < 10; round += 1)
      for (const argv of [["check", ...task], evaluate, [...run, "--grant-file", "/absent.json"]])
        paths.add(await recordOf(argv))
    expect(paths.size).toBe(3)
    expect(await records()).toHaveLength(3)

    // A changed task is another result: its record is added and no earlier record changes or goes.
    const earlier = await Promise.all([...paths].map((path) => readFile(path, "utf8")))
    await writeFile(join(created.workspace_path ?? "", "src/assessment.ts"), "changed\n")
    const changed = await recordOf(["check", ...task])
    expect(JSON.parse(JSON.parse(await readFile(changed, "utf8")).stdout)).toMatchObject({
      workspace_integrity: "changed",
    })
    expect(await records()).toHaveLength(4)
    expect(await Promise.all([...paths].map((path) => readFile(path, "utf8")))).toEqual(earlier)
  })

  it("refuses a wrong manifest and changed workspace, and keeps a hold immutable", async () => {
    const fixture = await repositoryFixture()
    const created = await createTaskWorldTask(createRequest(fixture))
    const manifest = await readTaskWorldFileManifest(fixture.projectRoot, created.task_id)
    const input = {
      project_root: fixture.projectRoot,
      task_id: created.task_id,
      manifest_digest: manifest?.content_digest,
      decision: "hold",
      reviewer_label: "operator-one",
      reason: "Possible answer leakage needs a new task selection",
    }
    await expect(
      recordTaskWorldFileReview({ ...input, manifest_digest: `sha256:${"0".repeat(64)}` }),
    ).rejects.toMatchObject({ code: "manifest_mismatch" })
    await writeFile(join(created.workspace_path ?? "", "src/assessment.ts"), "changed\n")
    await expect(
      readTaskWorldFileManifest(fixture.projectRoot, created.task_id),
    ).rejects.toMatchObject({
      code: "workspace_not_ready",
    })
    await expect(recordTaskWorldFileReview(input)).rejects.toMatchObject({
      code: "workspace_not_ready",
    })
    const taskDir = join(fixture.projectRoot, ".goppi/task-world-tasks", created.task_id)
    expect(await readdir(taskDir)).toEqual(["00-intent.json", "10-created.json"])
    await writeFile(
      join(created.workspace_path ?? "", "src/assessment.ts"),
      "export const assessment = 'damaged'\n",
    )
    const held = await recordTaskWorldFileReview(input)
    expect(held).toMatchObject({
      content_review: "declared_hold",
      missing: ["content_review", "independent_acceptance", "execution_policy"],
      next_action: "revise_task",
    })
    const human: string[] = []
    expect(
      await runTaskCli(
        ["check", "--project", fixture.projectRoot, "--task", created.task_id, "--human"],
        { cwd: fixture.root, stdout: (text) => human.push(text), stderr: () => undefined },
      ),
    ).toBe(3)
    expect(human.join("").trimEnd().split("\n")).toHaveLength(3)
    const secondRecord = human.join("").match(/^Record: (.+)$/mu)?.[1] ?? ""
    const secondLog = JSON.parse(await readFile(secondRecord, "utf8"))
    expect(secondLog.stdout).toContain("declared_hold")
    expect(secondLog.full_text).toContain("identity and content safety are unverified")
    expect((await recordTaskWorldFileReview(input)).content_review).toBe(held.content_review)
    await expect(
      recordTaskWorldFileReview({ ...input, decision: "acceptable" }),
    ).rejects.toMatchObject({ code: "review_conflict" })
    expect(await readdir(taskDir)).toEqual([
      "00-intent.json",
      "10-created.json",
      "20-file-review.json",
    ])
    const reviewPath = join(taskDir, "20-file-review.json")
    await writeFile(
      reviewPath,
      (await readFile(reviewPath, "utf8")).replace("operator-one", "forged-label"),
    )
    await expect(readTaskWorldTask(fixture.projectRoot, created.task_id)).rejects.toThrow()
  })

  it("publishes only one decision when two operators race on the same manifest", async () => {
    const fixture = await repositoryFixture()
    const created = await createTaskWorldTask(createRequest(fixture))
    const manifest = await readTaskWorldFileManifest(fixture.projectRoot, created.task_id)
    const common = {
      project_root: fixture.projectRoot,
      task_id: created.task_id,
      manifest_digest: manifest?.content_digest,
      reviewer_label: "fixture-operator",
      reason: "Checked the selected source content",
    }
    const outcomes = await Promise.allSettled([
      recordTaskWorldFileReview({ ...common, decision: "acceptable" }),
      recordTaskWorldFileReview({ ...common, decision: "hold" }),
    ])
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1)
    expect(outcomes.filter((outcome) => outcome.status === "rejected")).toHaveLength(1)
    expect(outcomes.find((outcome) => outcome.status === "rejected")).toMatchObject({
      reason: { code: "review_conflict" },
    })
    const stored = await readTaskWorldTask(fixture.projectRoot, created.task_id, true)
    expect(stored?.content_review).toMatch(/^declared_/u)
    expect(
      await readdir(join(fixture.projectRoot, ".goppi/task-world-tasks", created.task_id)),
    ).toEqual(["00-intent.json", "10-created.json", "20-file-review.json"])
  })

  it("uses the same operator manifest and review state through the CLI", async () => {
    const fixture = await repositoryFixture()
    const created = await createTaskWorldTask(createRequest(fixture))
    const stdout: string[] = []
    const stderr: string[] = []
    const context = {
      cwd: fixture.root,
      stdout: (text: string) => stdout.push(text),
      stderr: (text: string) => stderr.push(text),
    }
    expect(
      await runTaskCli(
        ["files", "--project", fixture.projectRoot, "--task", created.task_id],
        context,
      ),
    ).toBe(0)
    const manifest = JSON.parse(stdout.join("")) as { content_digest: string; files: unknown[] }
    expect(manifest.files).toHaveLength(1)
    stdout.length = 0
    const reason = "Inspected every selected file for a hidden answer"
    const reviewInputPath = join(fixture.root, "review-input.json")
    await writeFile(
      reviewInputPath,
      JSON.stringify({
        schema: "goppi.task_world_file_review_input.v1",
        reviewer_label: "operator-one",
        reason,
      }),
      { mode: 0o600 },
    )
    expect(
      await runTaskCli(
        [
          "review",
          "--project",
          fixture.projectRoot,
          "--task",
          created.task_id,
          "--manifest",
          `sha256:${"0".repeat(64)}`,
          "--decision",
          "acceptable",
          "--review-file",
          reviewInputPath,
        ],
        context,
      ),
    ).toBe(3)
    expect(JSON.parse(stderr.pop() ?? "{}")).toMatchObject({
      error: { code: "manifest_mismatch", next_action: "list_task_files" },
    })
    expect(
      await runTaskCli(
        [
          "review",
          "--project",
          fixture.projectRoot,
          "--task",
          created.task_id,
          "--manifest",
          manifest.content_digest,
          "--decision",
          "acceptable",
          "--review-file",
          reviewInputPath,
        ],
        context,
      ),
    ).toBe(0)
    expect(JSON.parse(stdout.join(""))).toMatchObject({
      content_review: "declared_acceptable_current",
      readiness: "blocked",
    })
    expect(stdout.join("")).not.toContain(reason)
    stdout.length = 0
    expect(
      await runTaskCli(
        ["check", "--project", fixture.projectRoot, "--task", created.task_id],
        context,
      ),
    ).toBe(3)
    expect(JSON.parse(stdout.join(""))).toMatchObject({
      content_review: "declared_acceptable_current",
      missing: ["independent_acceptance", "execution_policy"],
    })
    stdout.length = 0
    expect(
      await runTaskCli(
        ["show", "--project", fixture.projectRoot, "--task", created.task_id, "--human"],
        context,
      ),
    ).toBe(0)
    expect(stdout.join("")).toContain("declared_acceptable_unchecked")
    expect(stdout.join("")).toContain("operator_declared_unverified")
    expect(stdout.join("")).toContain("identity and content safety are unverified")
    expect(stderr).toEqual([])
  })

  it("rejects exposed or linked review input without publishing a decision", async () => {
    const fixture = await repositoryFixture()
    const created = await createTaskWorldTask(createRequest(fixture))
    const manifest = await readTaskWorldFileManifest(fixture.projectRoot, created.task_id)
    const reviewFile = join(fixture.root, "unsafe-review.json")
    const linkedFile = join(fixture.root, "linked-review.json")
    await writeFile(
      reviewFile,
      JSON.stringify({
        schema: "goppi.task_world_file_review_input.v1",
        reviewer_label: "operator-one",
        reason: "Checked all selected files",
      }),
      { mode: 0o600 },
    )
    const stderr: string[] = []
    const context = {
      cwd: fixture.root,
      stdout: () => undefined,
      stderr: (text: string) => stderr.push(text),
    }
    const args = (path: string) => [
      "review",
      "--project",
      fixture.projectRoot,
      "--task",
      created.task_id,
      "--manifest",
      manifest?.content_digest ?? "",
      "--decision",
      "acceptable",
      "--review-file",
      path,
    ]
    await chmod(reviewFile, 0o644)
    expect(await runTaskCli(args(reviewFile), context)).toBe(3)
    expect(JSON.parse(stderr.pop() ?? "{}")).toMatchObject({
      error: { code: "review_input_invalid" },
    })
    await chmod(reviewFile, 0o600)
    await symlink(reviewFile, linkedFile)
    expect(await runTaskCli(args(linkedFile), context)).toBe(3)
    expect(JSON.parse(stderr.pop() ?? "{}")).toMatchObject({
      error: { code: "review_input_invalid" },
    })
    expect(
      await readdir(join(fixture.projectRoot, ".goppi/task-world-tasks", created.task_id)),
    ).toEqual(["00-intent.json", "10-created.json"])
  })

  it("rejects extra Git history even when the selected file bytes are unchanged", async () => {
    const fixture = await repositoryFixture()
    const created = await createTaskWorldTask(createRequest(fixture))
    const workspace = created.workspace_path ?? ""
    git(workspace, [
      "-c",
      "user.name=Task Owner Test",
      "-c",
      "user.email=task-world@example.invalid",
      "commit",
      "--allow-empty",
      "-qm",
      "injected history",
    ])
    expect(await readTaskWorldTask(fixture.projectRoot, created.task_id, true)).toMatchObject({
      workspace_integrity: "changed",
      readiness: "blocked",
      next_action: "repair_workspace",
    })
  })

  it("keeps distinct reference fixes on the same base under distinct task IDs", async () => {
    const fixture = await repositoryFixture()
    const first = createRequest(fixture)
    git(fixture.source, ["switch", "-qc", "alternate", fixture.base])
    await writeFile(
      join(fixture.source, "src/assessment.ts"),
      "export const assessment = 'other'\n",
    )
    git(fixture.source, ["add", "src/assessment.ts"])
    git(fixture.source, ["commit", "-qm", "alternate fix"])
    const alternateFix = git(fixture.source, ["rev-parse", "HEAD"])
    const second = createRequest({ ...fixture, fix: alternateFix })
    expect(second.expected_scope_digest).toBe(first.expected_scope_digest)
    const firstTask = await createTaskWorldTask(first)
    const secondTask = await createTaskWorldTask(second)
    expect(firstTask.task_id).not.toBe(secondTask.task_id)
    expect(firstTask.workspace_path).not.toBe(secondTask.workspace_path)
    await expect(createTaskWorldTask({ ...second, task_id: first.task_id })).rejects.toMatchObject({
      code: "task_conflict",
    })
  })

  it("keeps a failed creation inspectable without replacing an occupied workspace", async () => {
    const fixture = await repositoryFixture()
    const request = createRequest(fixture)
    const taskId = request.task_id
    const existing = join(fixture.workspaceRoot, taskId)
    await mkdir(existing)
    await writeFile(join(existing, "marker.txt"), "other owner\n")
    await expect(createTaskWorldTask(request)).rejects.toMatchObject({
      code: "preparation_incomplete",
      taskId,
      underlyingCode: "output_invalid",
    })
    expect((await listTaskWorldTasks(fixture.projectRoot)).task_ids).toEqual([taskId])
    expect(await readFile(join(existing, "marker.txt"), "utf8")).toBe("other owner\n")
    expect(await readTaskWorldTask(fixture.projectRoot, taskId)).toMatchObject({
      state: "preparation_incomplete",
      readiness: "blocked",
      next_action: "inspect_partial_workspace",
      candidate_access: "not_authorized",
    })
    await expect(createTaskWorldTask(request)).rejects.toMatchObject({
      code: "preparation_incomplete",
      taskId,
    })
    await expect(resumeTaskWorldTask(fixture.projectRoot, taskId)).rejects.toMatchObject({
      code: "preparation_incomplete",
      taskId,
    })
    expect(await readFile(join(existing, "marker.txt"), "utf8")).toBe("other owner\n")
    await rm(existing, { recursive: true })
    const recovered = await createTaskWorldTask(request)
    expect(recovered).toMatchObject({ task_id: taskId, state: "workspace_ready" })
  })

  it("publishes a missing created record after verifying an intact workspace", async () => {
    const fixture = await repositoryFixture()
    const request = createRequest(fixture)
    const first = await createTaskWorldTask(request)
    const workspace = first.workspace_path ?? ""
    const originalHead = git(workspace, ["rev-parse", "HEAD"])
    const createdPath = join(
      fixture.projectRoot,
      ".goppi/task-world-tasks",
      first.task_id,
      "10-created.json",
    )
    await rm(createdPath)
    await rm(fixture.source, { recursive: true })
    expect(await readTaskWorldTask(fixture.projectRoot, first.task_id)).toMatchObject({
      state: "preparation_incomplete",
    })
    const stdout: string[] = []
    const stderr: string[] = []
    expect(
      await runTaskCli(["resume", "--project", fixture.projectRoot, "--task", first.task_id], {
        cwd: fixture.root,
        stdout: (text) => stdout.push(text),
        stderr: (text) => stderr.push(text),
      }),
    ).toBe(0)
    expect(stderr).toEqual([])
    expect(JSON.parse(stdout.join(""))).toMatchObject({
      task_id: first.task_id,
      state: "workspace_ready",
    })
    expect(git(workspace, ["rev-parse", "HEAD"])).toBe(originalHead)
  })

  it("keeps a missing workspace blocked when the source is also gone", async () => {
    const fixture = await repositoryFixture()
    const request = createRequest(fixture)
    const taskId = request.task_id
    const occupied = join(fixture.workspaceRoot, taskId)
    await mkdir(occupied)
    await expect(createTaskWorldTask(request)).rejects.toMatchObject({
      code: "preparation_incomplete",
    })
    await rm(occupied, { recursive: true })
    await rm(fixture.source, { recursive: true })
    await expect(resumeTaskWorldTask(fixture.projectRoot, taskId)).rejects.toMatchObject({
      code: "preparation_incomplete",
      underlyingCode: "workspace_missing",
    })
    expect(await readTaskWorldTask(fixture.projectRoot, taskId)).toMatchObject({
      state: "preparation_incomplete",
      readiness: "blocked",
    })
  })

  it("refuses overlapping roots before creating task evidence", async () => {
    const fixture = await repositoryFixture()
    await expect(
      createTaskWorldTask({ ...createRequest(fixture), project_root: fixture.source }),
    ).rejects.toMatchObject({ code: "roots_invalid" })
    expect(await readdir(fixture.source)).not.toContain(".goppi")
  })

  it("refuses an unsafe task namespace entry instead of returning a partial list", async () => {
    const fixture = await repositoryFixture()
    const created = await createTaskWorldTask(createRequest(fixture))
    await symlink(
      join(fixture.workspaceRoot, created.task_id),
      join(fixture.projectRoot, ".goppi/task-world-tasks", "task-ffffffffffffffffffffffffffffffff"),
    )
    await expect(listTaskWorldTasks(fixture.projectRoot)).rejects.toThrow()
  })

  it("routes create, show and blocked check through concise CLI states", async () => {
    const fixture = await repositoryFixture()
    const request = createRequest(fixture)
    const stdout: string[] = []
    const stderr: string[] = []
    const context = {
      cwd: fixture.source,
      stdout: (text: string) => stdout.push(text),
      stderr: (text: string) => stderr.push(text),
    }
    const createArgs = [
      "create",
      "--project",
      fixture.projectRoot,
      "--workspace-root",
      fixture.workspaceRoot,
      "--fix",
      fixture.fix,
      "--problem",
      request.selection.draft.problem,
      "--action",
      request.selection.draft.action,
      "--expected",
      request.selection.draft.expected,
      "--include",
      "src/",
      "--scope-digest",
      request.expected_scope_digest,
    ]
    expect(await runTaskCli(createArgs, context)).toBe(0)
    const created = JSON.parse(stdout.join("")) as { task_id: string }
    expect(created.task_id).toMatch(/^task-[a-f0-9]{32}$/u)
    expect(stdout.join("")).not.toContain(fixture.fix)
    stdout.length = 0
    expect(await runTaskCli(createArgs, context)).toBe(0)
    const second = JSON.parse(stdout.join("")) as { task_id: string }
    expect(second.task_id).not.toBe(created.task_id)
    stdout.length = 0
    expect(await runTaskCli([...createArgs, "--task", created.task_id], context)).toBe(0)
    expect(JSON.parse(stdout.join(""))).toMatchObject({ task_id: created.task_id })
    stdout.length = 0
    stderr.length = 0
    expect(
      await runTaskCli(
        [...createArgs, "--task", `task-${randomBytes(16).toString("hex")}`],
        context,
      ),
    ).toBe(3)
    expect(JSON.parse(stderr.join(""))).toMatchObject({
      error: { code: "task_retry_id_not_found", next_action: "create_task" },
    })
    stderr.length = 0
    expect(
      await runTaskCli(
        ["show", "--project", fixture.projectRoot, "--task", created.task_id],
        context,
      ),
    ).toBe(0)
    expect(JSON.parse(stdout.join(""))).toMatchObject({ next_action: "check_task" })
    stdout.length = 0
    expect(
      await runTaskCli(
        ["check", "--project", fixture.projectRoot, "--task", created.task_id],
        context,
      ),
    ).toBe(3)
    expect(JSON.parse(stdout.join(""))).toMatchObject({
      workspace_integrity: "matches_record",
      readiness: "blocked",
      next_action: "review_files",
    })
    expect(stderr).toEqual([])
  })
})

async function repositoryFixture() {
  const root = await mkdtemp(join(tmpdir(), "goppi-task-owner-"))
  roots.push(root)
  const source = join(root, "source")
  const projectRoot = join(root, "project")
  const workspaceRoot = join(root, "workspaces")
  await mkdir(source)
  await mkdir(projectRoot)
  await mkdir(workspaceRoot)
  git(source, ["init", "-q"])
  git(source, ["config", "user.name", "Task Owner Test"])
  git(source, ["config", "user.email", "task-world@example.invalid"])
  await mkdir(join(source, "src"))
  await writeFile(join(source, "src/assessment.ts"), "export const assessment = 'damaged'\n")
  await writeFile(join(source, "src/assessment.test.ts"), "HELD_SECRET\n")
  git(source, ["add", "."])
  git(source, ["commit", "-qm", "base"])
  const base = git(source, ["rev-parse", "HEAD"])
  await writeFile(join(source, "src/assessment.ts"), "export const assessment = 'fixed'\n")
  git(source, ["add", "src/assessment.ts"])
  git(source, ["commit", "-qm", "fix"])
  return { root, source, projectRoot, workspaceRoot, base, fix: git(source, ["rev-parse", "HEAD"]) }
}

function createRequest(fixture: Awaited<ReturnType<typeof repositoryFixture>>) {
  const selection = {
    schema: "goppi.task_world_candidate_scope_request.v1",
    draft: {
      schema: "goppi.task_world_draft_request.v1",
      repository_path: fixture.source,
      fix_commit: fixture.fix,
      problem: "assessment show reports pending as damaged",
      action: "run assessment show",
      expected: "report pending review",
    },
    include: ["src/"],
  }
  return {
    schema: "goppi.task_world_task_create_request.v1",
    task_id: `task-${randomBytes(16).toString("hex")}`,
    project_root: fixture.projectRoot,
    workspace_root: fixture.workspaceRoot,
    selection,
    expected_scope_digest: createTaskWorldCandidateScope(selection).content_digest,
  }
}

function git(root: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim()
}
