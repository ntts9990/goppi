import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"
import {
  createTaskWorldAcceptanceCandidate,
  listTaskWorldAcceptance,
  readTaskWorldAcceptance,
  reviewTaskWorldAcceptanceCandidate,
  sealTaskWorldAcceptance,
} from "../../src/application/task-world/acceptance-service.js"
import { calibrateTaskWorldAcceptance } from "../../src/application/task-world/calibration-service.js"
import { createTaskWorldCandidateScope } from "../../src/application/task-world/candidate-scope.js"
import {
  createTaskWorldTask,
  readTaskWorldFileManifest,
  readTaskWorldTask,
  recordTaskWorldFileReview,
} from "../../src/application/task-world/task-service.js"
import { runTaskCli } from "../../src/cli/task.js"
import {
  sealTaskWorldAcceptanceCandidateV1,
  sealTaskWorldAcceptanceReviewV1,
  sealTaskWorldAcceptanceSeal,
  TASK_WORLD_ACCEPTANCE_RUNTIME_PROFILE,
  taskWorldAcceptanceScriptSha256,
} from "../../src/contracts/task-world-acceptance.js"
import { openTaskWorldAcceptanceStore } from "../../src/runtime/task-world-acceptance-store.js"
import { openTaskWorldTaskStore } from "../../src/runtime/task-world-task-store.js"

const roots: string[] = []
/** The hidden judge: only the evaluator sees it. */
const script =
  "process.stdout.write(JSON.stringify({schema:'goppi.task_world_acceptance_verdict.v1',verdict:'accept'}))"
const exercise = "process.stdout.write(JSON.stringify({observed:'exercise-observation'}))"
const image = `node@sha256:${"a".repeat(64)}`

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("task-owned acceptance candidate before calibration", () => {
  it("keeps test source private and a distinct reviewer seal uncalibrated after source removal", async () => {
    const fixture = await readyTask()
    await rm(fixture.source, { recursive: true })
    const testId = `test-${randomBytes(16).toString("hex")}`
    const candidate = await createTaskWorldAcceptanceCandidate(candidateInput(fixture, testId))
    expect(candidate).toMatchObject({
      schema: "goppi.task_world_acceptance_public_summary.v1",
      task_id: fixture.taskId,
      test_id: testId,
      state: "candidate_unreviewed",
      reviewer_separation: "not_established",
      calibration: "not_run",
      execution_authority: "none",
      next_action: "review_test",
    })
    expect(JSON.stringify(candidate)).not.toContain(script)
    expect(JSON.stringify(candidate)).not.toContain(fixture.fix)
    const view = await readTaskWorldTask(fixture.projectRoot, fixture.taskId, true)
    expect(view).toMatchObject({
      independent_acceptance: "candidate_unreviewed",
      acceptance_test_count: 1,
      readiness: "blocked",
      missing: ["independent_acceptance", "execution_policy"],
      next_action: "review_test",
    })
    expect(JSON.stringify(view)).not.toContain(script)
    const testRoot = join(fixture.projectRoot, ".goppi/task-world-tests", fixture.taskId, testId)
    expect(await readFile(join(testRoot, "00-candidate.json"), "utf8")).toContain(script)
    await expect(
      reviewTaskWorldAcceptanceCandidate({
        ...reviewInput(fixture, testId),
        reviewer_label: "test-author",
      }),
    ).rejects.toMatchObject({ code: "reviewer_not_distinct" })
    const reviewed = await reviewTaskWorldAcceptanceCandidate(reviewInput(fixture, testId))
    expect(reviewed).toMatchObject({
      state: "reviewed_unsealed",
      reviewer_separation: "distinct_labels_unverified",
      next_action: "seal_test",
    })
    const workspaceFile = join(fixture.workspaceRoot, fixture.taskId, "src/state.js")
    await writeFile(workspaceFile, "export const state = 'unexpected'\n")
    await expect(
      sealTaskWorldAcceptance(fixture.projectRoot, fixture.taskId, testId),
    ).rejects.toMatchObject({ code: "workspace_not_ready" })
    await writeFile(workspaceFile, "export const state = 'damaged'\n")
    const sealed = await sealTaskWorldAcceptance(fixture.projectRoot, fixture.taskId, testId)
    expect(sealed).toMatchObject({
      state: "sealed_uncalibrated",
      calibration: "not_run",
      execution_authority: "none",
      next_action: "calibrate_test",
    })
    expect(await readTaskWorldTask(fixture.projectRoot, fixture.taskId, true)).toMatchObject({
      independent_acceptance: "sealed_uncalibrated",
      acceptance_test_count: 1,
      readiness: "blocked",
      missing: ["independent_acceptance", "execution_policy"],
      next_action: "calibrate_test",
    })
    expect(await readdir(testRoot)).toEqual(["00-candidate.json", "10-review.json", "20-seal.json"])
    expect(
      (await readTaskWorldAcceptance(fixture.projectRoot, fixture.taskId, testId)).seal,
    ).toMatchObject({
      calibration: "not_run",
      authority: "not_execution_authority",
    })
  })

  it("keeps a held test immutable and gives a revised source a new test ID", async () => {
    const fixture = await readyTask()
    const oldId = `test-${randomBytes(16).toString("hex")}`
    const first = candidateInput(fixture, oldId)
    await createTaskWorldAcceptanceCandidate(first)
    await expect(
      createTaskWorldAcceptanceCandidate({ ...first, requirement: "different requirement" }),
    ).rejects.toMatchObject({ code: "test_conflict" })
    const held = await reviewTaskWorldAcceptanceCandidate({
      ...reviewInput(fixture, oldId),
      decision: "hold",
      reason: "Test can accept an unrelated answer",
    })
    expect(held).toMatchObject({ state: "review_held", next_action: "create_new_test" })
    await expect(
      sealTaskWorldAcceptance(fixture.projectRoot, fixture.taskId, oldId),
    ).rejects.toMatchObject({
      code: "review_held",
    })
    const newId = `test-${randomBytes(16).toString("hex")}`
    const revised = await createTaskWorldAcceptanceCandidate({
      ...candidateInput(fixture, newId),
      judge_script: `${script}\n// revised`,
    })
    expect(revised.state).toBe("candidate_unreviewed")
    expect(
      (await listTaskWorldAcceptance(fixture.projectRoot, fixture.taskId)).map(
        (item) => item.test_id,
      ),
    ).toEqual([oldId, newId].sort())
    expect(await readTaskWorldTask(fixture.projectRoot, fixture.taskId, true)).toMatchObject({
      acceptance_test_count: 2,
      independent_acceptance: "candidate_unreviewed",
    })
  })

  it("requires a current file-review declaration before writing a hidden test", async () => {
    const fixture = await readyTask(false)
    const testId = `test-${randomBytes(16).toString("hex")}`
    await expect(
      createTaskWorldAcceptanceCandidate(candidateInput(fixture, testId)),
    ).rejects.toMatchObject({
      code: "file_review_required",
    })
    expect(await readdir(join(fixture.projectRoot, ".goppi"))).not.toContain("task-world-tests")
  })

  it("blocks an implicit choice when two independently sealed test IDs exist", async () => {
    const fixture = await readyTask()
    for (let index = 0; index < 2; index += 1) {
      const testId = `test-${randomBytes(16).toString("hex")}`
      await createTaskWorldAcceptanceCandidate({
        ...candidateInput(fixture, testId),
        requirement: `Requirement revision ${index}`,
      })
      await reviewTaskWorldAcceptanceCandidate(reviewInput(fixture, testId))
      await sealTaskWorldAcceptance(fixture.projectRoot, fixture.taskId, testId)
    }
    expect(await readTaskWorldTask(fixture.projectRoot, fixture.taskId, true)).toMatchObject({
      independent_acceptance: "multiple_seals",
      acceptance_test_count: 2,
      next_action: "resolve_multiple_seals",
      readiness: "blocked",
    })
  })

  it("lists an interrupted candidate ID and rejects tampered private source", async () => {
    const fixture = await readyTask()
    const testId = `test-${randomBytes(16).toString("hex")}`
    const testRoot = join(fixture.projectRoot, ".goppi/task-world-tests", fixture.taskId, testId)
    await mkdir(testRoot, { recursive: true, mode: 0o700 })
    expect(await listTaskWorldAcceptance(fixture.projectRoot, fixture.taskId)).toMatchObject([
      { test_id: testId, state: "creation_incomplete", next_action: "retry_test_create" },
    ])
    expect(await readTaskWorldTask(fixture.projectRoot, fixture.taskId, true)).toMatchObject({
      independent_acceptance: "creation_incomplete",
      next_action: "retry_test_create",
    })
    await createTaskWorldAcceptanceCandidate(candidateInput(fixture, testId))
    const candidatePath = join(testRoot, "00-candidate.json")
    await writeFile(
      candidatePath,
      (await readFile(candidatePath, "utf8")).replace("test-author", "fake-author"),
    )
    await expect(
      readTaskWorldAcceptance(fixture.projectRoot, fixture.taskId, testId),
    ).rejects.toThrow()
    await expect(readTaskWorldTask(fixture.projectRoot, fixture.taskId)).rejects.toThrow()
  })

  it("keeps task reads available if concurrent creates cross the 64-test admission limit", async () => {
    const fixture = await readyTask()
    const namespace = join(fixture.projectRoot, ".goppi/task-world-tests", fixture.taskId)
    await mkdir(namespace, { recursive: true, mode: 0o700 })
    for (let index = 0; index < 63; index += 1) {
      await mkdir(join(namespace, `test-${index.toString(16).padStart(32, "0")}`), { mode: 0o700 })
    }
    const leftId = `test-${randomBytes(16).toString("hex")}`
    const rightId = `test-${randomBytes(16).toString("hex")}`
    const outcomes = await Promise.allSettled([
      createTaskWorldAcceptanceCandidate(candidateInput(fixture, leftId)),
      createTaskWorldAcceptanceCandidate(candidateInput(fixture, rightId)),
    ])
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled").length).toBeGreaterThan(0)
    const listed = await listTaskWorldAcceptance(fixture.projectRoot, fixture.taskId)
    expect(listed.length).toBeGreaterThanOrEqual(64)
    const task = await readTaskWorldTask(fixture.projectRoot, fixture.taskId, true)
    expect(task?.acceptance_test_count).toBe(listed.length)
    expect(task?.independent_acceptance).toBe(
      listed.length > 64 ? "limit_exceeded" : "candidate_unreviewed",
    )
    expect(task?.readiness).toBe("blocked")
  }, 30_000)

  it("refuses a genuine orphan review rather than treating it as a candidate", async () => {
    const fixture = await readyTask()
    const testId = `test-${randomBytes(16).toString("hex")}`
    await createTaskWorldAcceptanceCandidate(candidateInput(fixture, testId))
    await reviewTaskWorldAcceptanceCandidate(reviewInput(fixture, testId))
    const testRoot = join(fixture.projectRoot, ".goppi/task-world-tests", fixture.taskId, testId)
    await rm(join(testRoot, "00-candidate.json"))
    await expect(
      readTaskWorldAcceptance(fixture.projectRoot, fixture.taskId, testId),
    ).rejects.toThrow("TASK_WORLD_ACCEPTANCE_ORPHAN_RECORD")
  })

  it("CLI keeps source and review notes private unless explicitly requested", async () => {
    const fixture = await readyTask()
    const authorFile = join(fixture.root, "acceptance-input.json")
    const reviewerFile = join(fixture.root, "acceptance-review.json")
    await writeFile(
      authorFile,
      JSON.stringify({
        schema: "goppi.task_world_acceptance_input.v2",
        requirement: "Report pending review for damaged state",
        exercise_script: exercise,
        judge_script: script,
        image_repo_digest: image,
        timeout_ms: 10_000,
        author_label: "test-author",
      }),
      { mode: 0o600 },
    )
    const stdout: string[] = []
    const stderr: string[] = []
    const context = {
      cwd: fixture.root,
      stdout: (text: string) => stdout.push(text),
      stderr: (text: string) => stderr.push(text),
    }
    expect(
      await runTaskCli(
        [
          "test",
          "create",
          "--project",
          fixture.projectRoot,
          "--task",
          fixture.taskId,
          "--file",
          authorFile,
        ],
        context,
      ),
    ).toBe(0)
    const publicResult = JSON.parse(stdout.join("")) as { test_id: string; state: string }
    expect(publicResult).toMatchObject({ state: "candidate_unreviewed" })
    expect(publicResult.test_id).toMatch(/^test-[a-f0-9]{32}$/u)
    expect(stdout.join("")).not.toContain(script)
    expect(stdout.join("")).not.toContain(exercise)
    stdout.length = 0
    expect(
      await runTaskCli(
        [
          "test",
          "show",
          "--project",
          fixture.projectRoot,
          "--task",
          fixture.taskId,
          "--test",
          publicResult.test_id,
        ],
        context,
      ),
    ).toBe(0)
    expect(stdout.join("")).not.toContain(script)
    stdout.length = 0
    expect(
      await runTaskCli(
        [
          "test",
          "show",
          "--project",
          fixture.projectRoot,
          "--task",
          fixture.taskId,
          "--test",
          publicResult.test_id,
          "--private",
        ],
        context,
      ),
    ).toBe(0)
    expect(stdout.join("")).toContain(script)
    stdout.length = 0
    await writeFile(
      reviewerFile,
      JSON.stringify({
        schema: "goppi.task_world_acceptance_review_input.v2",
        reviewer_label: "test-reviewer",
        decision: "approve",
        reason: "Requirement and exact script reviewed",
        requirement_and_source_reviewed: true,
        target_patch_seen: false,
        reference_fix_seen: false,
        exercise_reports_observations_only: true,
      }),
      { mode: 0o600 },
    )
    expect(
      await runTaskCli(
        [
          "test",
          "review",
          "--project",
          fixture.projectRoot,
          "--task",
          fixture.taskId,
          "--test",
          publicResult.test_id,
          "--file",
          reviewerFile,
        ],
        context,
      ),
    ).toBe(0)
    expect(stdout.join("")).not.toContain("Requirement and exact script reviewed")
    stdout.length = 0
    expect(
      await runTaskCli(
        [
          "test",
          "seal",
          "--project",
          fixture.projectRoot,
          "--task",
          fixture.taskId,
          "--test",
          publicResult.test_id,
        ],
        context,
      ),
    ).toBe(0)
    expect(JSON.parse(stdout.join(""))).toMatchObject({
      state: "sealed_uncalibrated",
      calibration: "not_run",
      execution_authority: "none",
    })
    expect(stderr).toEqual([])
  })
})

describe("tests under the retired profile", () => {
  it("refuses a create input with one test script by naming the retired profile", async () => {
    const fixture = await readyTask()
    const file = join(fixture.root, "retired-input.json")
    await writeFile(
      file,
      JSON.stringify({
        schema: "goppi.task_world_acceptance_input.v1",
        requirement: "Report pending review for damaged state",
        test_script: script,
        image_repo_digest: image,
        timeout_ms: 10_000,
        author_label: "test-author",
      }),
      { mode: 0o600 },
    )
    const stderr: string[] = []
    expect(
      await runTaskCli(
        [
          "test",
          "create",
          "--project",
          fixture.projectRoot,
          "--task",
          fixture.taskId,
          "--file",
          file,
        ],
        { cwd: fixture.root, stdout: () => undefined, stderr: (text) => stderr.push(text) },
      ),
    ).toBe(3)
    expect(JSON.parse(stderr.join(""))).toMatchObject({ error: { code: "test_profile_retired" } })
    expect(await listTaskWorldAcceptance(fixture.projectRoot, fixture.taskId)).toEqual([])
  })

  it("never reviews, seals or calibrates a retired test, and a new test replaces it", async () => {
    const fixture = await readyTask()
    const testId = `test-${randomBytes(16).toString("hex")}`
    await publishRetiredTest(fixture, testId, { reviewed: false, sealed: false })
    expect(await listTaskWorldAcceptance(fixture.projectRoot, fixture.taskId)).toMatchObject([
      { test_id: testId, state: "profile_retired", next_action: "create_new_test" },
    ])
    await expect(
      reviewTaskWorldAcceptanceCandidate(reviewInput(fixture, testId)),
    ).rejects.toMatchObject({ code: "test_profile_retired" })
    // A review the retired profile's own build wrote still cannot seal the test.
    await publishRetiredTest(fixture, testId, { reviewed: true, sealed: false })
    await expect(
      sealTaskWorldAcceptance(fixture.projectRoot, fixture.taskId, testId),
    ).rejects.toMatchObject({ code: "test_profile_retired" })
    // An unsealed retired test decides the task only while no other test can be acted on.
    expect(await readTaskWorldTask(fixture.projectRoot, fixture.taskId, true)).toMatchObject({
      independent_acceptance: "profile_retired",
      next_action: "create_new_task",
    })
    const newId = `test-${randomBytes(16).toString("hex")}`
    await createTaskWorldAcceptanceCandidate(candidateInput(fixture, newId))
    expect(await readTaskWorldTask(fixture.projectRoot, fixture.taskId, true)).toMatchObject({
      independent_acceptance: "candidate_unreviewed",
      next_action: "review_test",
    })
    // A seal the retired profile's own build wrote: calibration refuses the test, and the task is
    // retired whatever else it holds.
    await publishRetiredTest(fixture, testId, { reviewed: true, sealed: true })
    await expect(
      calibrateTaskWorldAcceptance({
        project_root: fixture.projectRoot,
        workspace_root: fixture.root,
        task_id: fixture.taskId,
        test_id: testId,
        docker_executable: "/missing-goppi-docker",
        input: {
          schema: "goppi.task_world_calibration_input.v1",
          known_wrong_commit: fixture.fix,
          known_wrong_reason: "Plausible partial patch",
          alternative: {
            kind: "not_available",
            reason: "No reviewed alternative",
            reviewer_label: "alternative-reviewer",
            reviewed_before_candidate: true,
          },
        },
      }),
    ).rejects.toMatchObject({ code: "test_profile_retired" })
    expect(await readTaskWorldTask(fixture.projectRoot, fixture.taskId, true)).toMatchObject({
      independent_acceptance: "profile_retired",
      next_action: "create_new_task",
    })
  })

  it("retires the whole task once a retired test is sealed, whatever else it holds", async () => {
    const fixture = await readyTask()
    const newId = `test-${randomBytes(16).toString("hex")}`
    await createTaskWorldAcceptanceCandidate(candidateInput(fixture, newId))
    await reviewTaskWorldAcceptanceCandidate(reviewInput(fixture, newId))
    await sealTaskWorldAcceptance(fixture.projectRoot, fixture.taskId, newId)
    const retiredId = `test-${randomBytes(16).toString("hex")}`
    await publishRetiredTest(fixture, retiredId, { reviewed: true, sealed: true })
    // The sealed retired test is its summary's `profile_retired`, which no seal count includes:
    // the task reads it from the stored records.
    expect(
      (await listTaskWorldAcceptance(fixture.projectRoot, fixture.taskId)).find(
        (item) => item.test_id === retiredId,
      ),
    ).toMatchObject({ state: "profile_retired" })
    const view = await readTaskWorldTask(fixture.projectRoot, fixture.taskId, true)
    expect(view).toMatchObject({
      independent_acceptance: "profile_retired",
      acceptance_test_count: 2,
      readiness: "blocked",
      next_action: "create_new_task",
    })
    const stdout: string[] = []
    await runTaskCli(
      ["show", "--project", fixture.projectRoot, "--task", fixture.taskId, "--human"],
      { cwd: fixture.root, stdout: (text) => stdout.push(text), stderr: () => undefined },
    )
    expect(stdout.join("")).toContain("A test under the retired profile decides it")
  })

  it("names a task retired by a sealed retired test even past the test limit", async () => {
    const fixture = await readyTask()
    const namespace = join(fixture.projectRoot, ".goppi/task-world-tests", fixture.taskId)
    await mkdir(namespace, { recursive: true, mode: 0o700 })
    for (let index = 0; index < 64; index += 1)
      await mkdir(join(namespace, `test-${index.toString(16).padStart(32, "0")}`), { mode: 0o700 })
    await publishRetiredTest(fixture, `test-${randomBytes(16).toString("hex")}`, {
      reviewed: true,
      sealed: true,
    })
    expect(await readTaskWorldTask(fixture.projectRoot, fixture.taskId, true)).toMatchObject({
      independent_acceptance: "profile_retired",
      acceptance_test_count: 65,
      next_action: "create_new_task",
    })
  })

  it("refuses a test whose exercise and judge are one script, which the candidate could read", async () => {
    const fixture = await readyTask()
    await expect(
      createTaskWorldAcceptanceCandidate({
        ...candidateInput(fixture, `test-${randomBytes(16).toString("hex")}`),
        exercise_script: script,
        judge_script: script,
      }),
    ).rejects.toMatchObject({ code: "test_scripts_identical" })
    expect(await listTaskWorldAcceptance(fixture.projectRoot, fixture.taskId)).toEqual([])
  })

  it("refuses a review written for the other test version", async () => {
    const fixture = await readyTask()
    const testId = `test-${randomBytes(16).toString("hex")}`
    await createTaskWorldAcceptanceCandidate(candidateInput(fixture, testId))
    const store = await openTaskWorldAcceptanceStore(fixture.projectRoot, fixture.taskId, testId)
    const { candidate } = await store.inspect()
    if (candidate === null) throw new Error("candidate missing")
    // A retired-profile review carries no declaration that the exercise only observes.
    await expect(
      store.publishReview(
        sealTaskWorldAcceptanceReviewV1({
          schema: "goppi.task_world_acceptance_review.v1",
          task_id: fixture.taskId,
          test_id: testId,
          candidate_digest: candidate.content_digest,
          author_label: candidate.author_label,
          reviewer_label: "test-reviewer",
          decision: "approve",
          reason: "Requirement and exact script reviewed",
          requirement_and_source_reviewed: true,
          target_patch_seen: false,
          reference_fix_seen: false,
          provenance: "separate_labels_unverified",
        }),
      ),
    ).rejects.toThrow("TASK_WORLD_ACCEPTANCE_REVIEW_BINDING_INVALID")
  })
})

/** Writes a test as the retired profile's build stored it: one test script, its own review. */
async function publishRetiredTest(
  fixture: Awaited<ReturnType<typeof readyTask>>,
  testId: string,
  stage: Readonly<{ reviewed: boolean; sealed: boolean }>,
): Promise<void> {
  const task = await (await openTaskWorldTaskStore(fixture.projectRoot, fixture.taskId)).inspect()
  if (task === null || task.created === null) throw new Error("task missing")
  const store = await openTaskWorldAcceptanceStore(fixture.projectRoot, fixture.taskId, testId)
  const candidate = sealTaskWorldAcceptanceCandidateV1({
    schema: "goppi.task_world_acceptance_candidate.v1",
    task_id: fixture.taskId,
    test_id: testId,
    task_intent_digest: task.intent.content_digest,
    task_created_digest: task.created.content_digest,
    requirement: "Report pending review for damaged state",
    test_script: script,
    test_script_sha256: taskWorldAcceptanceScriptSha256(script),
    runtime_profile: TASK_WORLD_ACCEPTANCE_RUNTIME_PROFILE,
    verdict_protocol: "goppi.task_world_acceptance_verdict.v1",
    command: {
      executable: "/usr/local/bin/node",
      argv: ["/goppi/acceptance/test.mjs"],
      working_directory: "/work",
    },
    image_repo_digest: image,
    timeout_ms: 10_000,
    limits: {
      memory_bytes: 512 * 1024 * 1024,
      cpu_count: 1,
      pids: 64,
      tmpfs_bytes: 64 * 1024 * 1024,
      output_bytes: 1024 * 1024,
      docker_cli_timeout_ms: 30_000,
    },
    author_label: "test-author",
    author_exposure: "base_only_declared_unverified",
    audience: "private_evaluator_only",
  })
  await store.publishCandidate(candidate)
  if (!stage.reviewed) return
  const review = sealTaskWorldAcceptanceReviewV1({
    schema: "goppi.task_world_acceptance_review.v1",
    task_id: fixture.taskId,
    test_id: testId,
    candidate_digest: candidate.content_digest,
    author_label: candidate.author_label,
    reviewer_label: "test-reviewer",
    decision: "approve",
    reason: "Requirement and exact script reviewed",
    requirement_and_source_reviewed: true,
    target_patch_seen: false,
    reference_fix_seen: false,
    provenance: "separate_labels_unverified",
  })
  await store.publishReview(review)
  if (!stage.sealed) return
  await store.publishSeal(
    sealTaskWorldAcceptanceSeal({
      schema: "goppi.task_world_acceptance_seal.v1",
      task_id: fixture.taskId,
      test_id: testId,
      candidate_digest: candidate.content_digest,
      review_digest: review.content_digest,
      calibration: "not_run",
      target_patch_admission: "none_in_task_store",
      authority: "not_execution_authority",
    }),
  )
}

async function readyTask(fileReviewed = true) {
  const root = await mkdtemp(join(tmpdir(), "goppi-a2-candidate-"))
  roots.push(root)
  const source = join(root, "source")
  const projectRoot = join(root, "project")
  const workspaceRoot = join(root, "workspaces")
  await mkdir(source)
  await mkdir(projectRoot)
  await mkdir(workspaceRoot)
  git(source, ["init", "-q"])
  git(source, ["config", "user.name", "A2 Test"])
  git(source, ["config", "user.email", "a2@example.invalid"])
  await mkdir(join(source, "src"))
  await writeFile(join(source, "src/state.js"), "export const state = 'damaged'\n")
  await writeFile(join(source, "src/state.test.js"), "HELD_TEST_SOURCE\n")
  git(source, ["add", "."])
  git(source, ["commit", "-qm", "base"])
  await writeFile(join(source, "src/state.js"), "export const state = 'pending'\n")
  git(source, ["add", "."])
  git(source, ["commit", "-qm", "fix"])
  const fix = git(source, ["rev-parse", "HEAD"])
  const taskId = `task-${randomBytes(16).toString("hex")}`
  const selection = {
    schema: "goppi.task_world_candidate_scope_request.v1",
    draft: {
      schema: "goppi.task_world_draft_request.v1",
      repository_path: source,
      fix_commit: fix,
      problem: "damaged state is shown where pending review is expected",
      action: "inspect the state",
      expected: "pending review",
    },
    include: ["src/"],
  }
  await createTaskWorldTask({
    schema: "goppi.task_world_task_create_request.v1",
    task_id: taskId,
    project_root: projectRoot,
    workspace_root: workspaceRoot,
    selection,
    expected_scope_digest: createTaskWorldCandidateScope(selection).content_digest,
  })
  if (fileReviewed) {
    const manifest = await readTaskWorldFileManifest(projectRoot, taskId)
    await recordTaskWorldFileReview({
      project_root: projectRoot,
      task_id: taskId,
      manifest_digest: manifest?.content_digest,
      decision: "acceptable",
      reviewer_label: "file-operator",
      reason: "Selected source inspected for answer leakage",
    })
  }
  return { root, source, projectRoot, workspaceRoot, taskId, fix }
}

function candidateInput(fixture: Awaited<ReturnType<typeof readyTask>>, testId: string) {
  return {
    project_root: fixture.projectRoot,
    task_id: fixture.taskId,
    test_id: testId,
    requirement: "Report pending review for damaged state",
    exercise_script: exercise,
    judge_script: script,
    image_repo_digest: image,
    timeout_ms: 10_000,
    author_label: "test-author",
  }
}

function reviewInput(fixture: Awaited<ReturnType<typeof readyTask>>, testId: string) {
  return {
    project_root: fixture.projectRoot,
    task_id: fixture.taskId,
    test_id: testId,
    reviewer_label: "test-reviewer",
    decision: "approve",
    reason: "Requirement and exact script reviewed",
    requirement_and_source_reviewed: true,
    target_patch_seen: false,
    reference_fix_seen: false,
    exercise_reports_observations_only: true,
  }
}

function git(root: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim()
}
