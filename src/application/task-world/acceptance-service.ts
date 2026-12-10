import { z } from "zod"

import {
  sealTaskWorldAcceptanceCandidate,
  sealTaskWorldAcceptanceReview,
  sealTaskWorldAcceptanceSeal,
  TASK_WORLD_EXERCISE_OBSERVATION_PROTOCOL,
  TASK_WORLD_ISOLATED_JUDGE_PROFILE,
  type TaskWorldAcceptanceStored,
  TaskWorldTestIdSchema,
  type TaskWorldVerdictIntegrity,
  taskWorldAcceptanceProfileRetired,
  taskWorldAcceptanceScriptSha256,
  taskWorldAcceptanceState,
} from "../../contracts/task-world-acceptance.js"
import { TaskWorldTaskIdSchema } from "../../contracts/task-world-task.js"
import {
  listTaskWorldTestIds,
  openTaskWorldAcceptanceStore,
} from "../../runtime/task-world-acceptance-store.js"
import {
  openTaskWorldCalibrationStore,
  type TaskWorldCalibrationPublicStored,
} from "../../runtime/task-world-calibration-store.js"
import { openTaskWorldTaskStore } from "../../runtime/task-world-task-store.js"
import { inspectTaskWorldCandidateWorkspaceFromIntent } from "./candidate-workspace.js"

const ProjectAndTest = z
  .object({
    project_root: z.string().min(1),
    task_id: TaskWorldTaskIdSchema,
    test_id: TaskWorldTestIdSchema,
  })
  .strict()

const CreateInput = ProjectAndTest.extend({
  requirement: z.string().trim().min(1).max(4_000),
  /** Runs the candidate's code and prints an observation; the candidate's code can steer it. */
  exercise_script: z.string().min(1).max(32_768),
  /** The hidden test: reads only the observation and prints the verdict line. */
  judge_script: z.string().min(1).max(32_768),
  image_repo_digest: z.string().min(1).max(512),
  timeout_ms: z.number().int().min(1_000).max(600_000),
  author_label: z.string().trim().min(1).max(200),
}).strict()

const ReviewInput = ProjectAndTest.extend({
  reviewer_label: z.string().trim().min(1).max(200),
  decision: z.enum(["approve", "hold"]),
  reason: z.string().trim().min(1).max(2_000),
  requirement_and_source_reviewed: z.literal(true),
  target_patch_seen: z.literal(false),
  reference_fix_seen: z.literal(false),
  exercise_reports_observations_only: z.literal(true),
}).strict()

export type TaskWorldAcceptancePublicSummary = Readonly<{
  schema: "goppi.task_world_acceptance_public_summary.v1"
  task_id: string
  test_id: string
  state:
    | ReturnType<typeof taskWorldAcceptanceState>
    | "calibration_pending"
    | "calibration_repair_required"
    | "controls_match_local_unverified"
    | "controls_failed"
    | "calibration_unknown"
    | "profile_retired"
  reviewer_separation: "not_established" | "distinct_labels_unverified"
  calibration:
    | "not_run"
    | "in_progress"
    | "repair_required"
    | "controls_match_local_unverified"
    | "controls_failed"
    | "unknown"
  execution_authority: "none"
  next_action:
    | "retry_test_create"
    | "review_test"
    | "create_new_test"
    | "seal_test"
    | "calibrate_test"
    | "retry_calibration"
    | "repair_evidence"
    | "review_calibration"
    | "inspect_calibration"
}>

/**
 * The task's acceptance status. `profile_retired`: a test under the retired profile decides it,
 * either sealed or with no other test to act on; the task's evidence is read, and a new task
 * replaces it.
 */
export type TaskWorldAcceptanceTaskStatus = Readonly<{
  status:
    | "not_authored"
    | "creation_incomplete"
    | "candidate_unreviewed"
    | "review_held"
    | "reviewed_unsealed"
    | "sealed_uncalibrated"
    | "multiple_seals"
    | "limit_exceeded"
    | "calibration_pending"
    | "calibration_repair_required"
    | "controls_match_local_unverified"
    | "controls_failed"
    | "calibration_unknown"
    | "profile_retired"
  test_count: number
}>

export class TaskWorldAcceptanceError extends Error {
  readonly code:
    | "task_missing"
    | "workspace_not_ready"
    | "file_review_required"
    | "test_limit"
    | "test_conflict"
    | "test_not_found"
    | "review_conflict"
    | "reviewer_not_distinct"
    | "review_held"
    | "seal_conflict"
    | "test_profile_retired"
    /** The exercise and the judge are one script, which the candidate's code could read. */
    | "test_scripts_identical"

  constructor(code: TaskWorldAcceptanceError["code"]) {
    super(code)
    this.name = "TaskWorldAcceptanceError"
    this.code = code
  }
}

export async function createTaskWorldAcceptanceCandidate(
  input: unknown,
): Promise<TaskWorldAcceptancePublicSummary> {
  const request = CreateInput.parse(input)
  if (request.exercise_script === request.judge_script)
    throw new TaskWorldAcceptanceError("test_scripts_identical")
  const task = await preparedTask(request.project_root, request.task_id)
  const ids = await listTaskWorldTestIds(request.project_root, request.task_id)
  if (ids.length >= 64 && !ids.includes(request.test_id))
    throw new TaskWorldAcceptanceError("test_limit")
  const candidate = sealTaskWorldAcceptanceCandidate({
    schema: "goppi.task_world_acceptance_candidate.v2",
    task_id: request.task_id,
    test_id: request.test_id,
    task_intent_digest: task.intent.content_digest,
    task_created_digest: task.created.content_digest,
    requirement: request.requirement,
    exercise_script: request.exercise_script,
    exercise_script_sha256: taskWorldAcceptanceScriptSha256(request.exercise_script),
    judge_script: request.judge_script,
    judge_script_sha256: taskWorldAcceptanceScriptSha256(request.judge_script),
    runtime_profile: TASK_WORLD_ISOLATED_JUDGE_PROFILE,
    observation_protocol: TASK_WORLD_EXERCISE_OBSERVATION_PROTOCOL,
    verdict_protocol: "goppi.task_world_acceptance_verdict.v1",
    image_repo_digest: request.image_repo_digest,
    timeout_ms: request.timeout_ms,
    limits: {
      memory_bytes: 512 * 1024 * 1024,
      cpu_count: 1,
      pids: 64,
      tmpfs_bytes: 64 * 1024 * 1024,
      output_bytes: 1024 * 1024,
      docker_cli_timeout_ms: 30_000,
    },
    author_label: request.author_label,
    author_exposure: "base_only_declared_unverified",
    audience: "private_evaluator_only",
  })
  const store = await openTaskWorldAcceptanceStore(
    request.project_root,
    request.task_id,
    request.test_id,
  )
  const before = await store.inspect()
  if (before.candidate !== null && before.candidate.content_digest !== candidate.content_digest)
    throw new TaskWorldAcceptanceError("test_conflict")
  try {
    await store.publishCandidate(candidate)
  } catch (cause) {
    const latest = await store.inspect()
    if (latest.candidate !== null && latest.candidate.content_digest !== candidate.content_digest)
      throw new TaskWorldAcceptanceError("test_conflict")
    throw cause
  }
  return readTaskWorldAcceptanceSummary(request.project_root, request.task_id, request.test_id)
}

export async function reviewTaskWorldAcceptanceCandidate(
  input: unknown,
): Promise<TaskWorldAcceptancePublicSummary> {
  const request = ReviewInput.parse(input)
  await preparedTask(request.project_root, request.task_id)
  const store = await openTaskWorldAcceptanceStore(
    request.project_root,
    request.task_id,
    request.test_id,
  )
  const before = await store.inspect()
  if (before.candidate === null) throw new TaskWorldAcceptanceError("test_not_found")
  if (taskWorldAcceptanceProfileRetired(before.candidate))
    throw new TaskWorldAcceptanceError("test_profile_retired")
  if (request.reviewer_label === before.candidate.author_label)
    throw new TaskWorldAcceptanceError("reviewer_not_distinct")
  const review = sealTaskWorldAcceptanceReview({
    schema: "goppi.task_world_acceptance_review.v2",
    task_id: request.task_id,
    test_id: request.test_id,
    candidate_digest: before.candidate.content_digest,
    author_label: before.candidate.author_label,
    reviewer_label: request.reviewer_label,
    decision: request.decision,
    reason: request.reason,
    requirement_and_source_reviewed: true,
    target_patch_seen: false,
    reference_fix_seen: false,
    provenance: "separate_labels_unverified",
    exercise_reports_observations_only: true,
  })
  if (before.review !== null && before.review.content_digest !== review.content_digest)
    throw new TaskWorldAcceptanceError("review_conflict")
  try {
    await store.publishReview(review)
  } catch (cause) {
    const latest = await store.inspect()
    if (latest.review !== null && latest.review.content_digest !== review.content_digest)
      throw new TaskWorldAcceptanceError("review_conflict")
    throw cause
  }
  return readTaskWorldAcceptanceSummary(request.project_root, request.task_id, request.test_id)
}

export async function sealTaskWorldAcceptance(
  projectRoot: string,
  taskIdInput: string,
  testIdInput: string,
): Promise<TaskWorldAcceptancePublicSummary> {
  const taskId = TaskWorldTaskIdSchema.parse(taskIdInput)
  const testId = TaskWorldTestIdSchema.parse(testIdInput)
  await preparedTask(projectRoot, taskId)
  const store = await openTaskWorldAcceptanceStore(projectRoot, taskId, testId)
  const before = await store.inspect()
  if (before.candidate === null || before.review === null)
    throw new TaskWorldAcceptanceError("test_not_found")
  // A retired test is never sealed, so it cannot retire its task by accident.
  if (taskWorldAcceptanceProfileRetired(before.candidate))
    throw new TaskWorldAcceptanceError("test_profile_retired")
  if (before.review.decision !== "approve") throw new TaskWorldAcceptanceError("review_held")
  const seal = sealTaskWorldAcceptanceSeal({
    schema: "goppi.task_world_acceptance_seal.v1",
    task_id: taskId,
    test_id: testId,
    candidate_digest: before.candidate.content_digest,
    review_digest: before.review.content_digest,
    calibration: "not_run",
    target_patch_admission: "none_in_task_store",
    authority: "not_execution_authority",
  })
  if (before.seal !== null && before.seal.content_digest !== seal.content_digest)
    throw new TaskWorldAcceptanceError("seal_conflict")
  await store.publishSeal(seal)
  return readTaskWorldAcceptanceSummary(projectRoot, taskId, testId)
}

export async function readTaskWorldAcceptance(
  projectRoot: string,
  taskIdInput: string,
  testIdInput: string,
): Promise<TaskWorldAcceptanceStored> {
  const taskId = TaskWorldTaskIdSchema.parse(taskIdInput)
  const testId = TaskWorldTestIdSchema.parse(testIdInput)
  const ids = await listTaskWorldTestIds(projectRoot, taskId)
  if (!ids.includes(testId)) throw new TaskWorldAcceptanceError("test_not_found")
  return (await openTaskWorldAcceptanceStore(projectRoot, taskId, testId)).inspect()
}

export async function readTaskWorldAcceptanceSummary(
  projectRoot: string,
  taskId: string,
  testId: string,
): Promise<TaskWorldAcceptancePublicSummary> {
  const stored = await readTaskWorldAcceptance(projectRoot, taskId, testId)
  const calibration = await (
    await openTaskWorldCalibrationStore(projectRoot, taskId, testId)
  ).inspectPublic()
  return summarizeTaskWorldAcceptance(taskId, testId, stored, calibration)
}

export async function listTaskWorldAcceptance(
  projectRoot: string,
  taskIdInput: string,
): Promise<TaskWorldAcceptancePublicSummary[]> {
  return (await readTaskWorldTests(projectRoot, taskIdInput)).map((test) => test.summary)
}

/** One test as the task's status reads it: its stored records, summary and calibration. */
type TaskWorldTestRead = Readonly<{
  stored: TaskWorldAcceptanceStored
  summary: TaskWorldAcceptancePublicSummary
  calibration: TaskWorldCalibrationPublicStored
}>

/** Each of the task's tests: its stored records, its public summary and its calibration. */
async function readTaskWorldTests(
  projectRoot: string,
  taskIdInput: string,
): Promise<TaskWorldTestRead[]> {
  const taskId = TaskWorldTaskIdSchema.parse(taskIdInput)
  const task = await (await openTaskWorldTaskStore(projectRoot, taskId)).inspect()
  if (task === null) throw new TaskWorldAcceptanceError("task_missing")
  const ids = await listTaskWorldTestIds(projectRoot, taskId)
  const tests: TaskWorldTestRead[] = []
  for (const testId of ids) {
    const stored = await (await openTaskWorldAcceptanceStore(projectRoot, taskId, testId)).inspect()
    const calibration = await (
      await openTaskWorldCalibrationStore(projectRoot, taskId, testId)
    ).inspectPublic()
    tests.push({
      stored,
      summary: summarizeTaskWorldAcceptance(taskId, testId, stored, calibration),
      calibration,
    })
  }
  return tests
}

/**
 * The task's acceptance status. A sealed test under the retired profile retires the task, whatever
 * else it holds: its stored records say so, as its summary says `profile_retired` sealed or not.
 */
export async function readTaskWorldAcceptanceStatus(
  projectRoot: string,
  taskId: string,
): Promise<TaskWorldAcceptanceTaskStatus> {
  return (await readTaskWorldAcceptanceState(projectRoot, taskId)).status
}

/**
 * The task's acceptance status with each test's calibration as the status read it, by test ID, so
 * a reader of the same task in the same operation checks against them instead of reading them again.
 */
export async function readTaskWorldAcceptanceState(
  projectRoot: string,
  taskId: string,
): Promise<
  Readonly<{
    status: TaskWorldAcceptanceTaskStatus
    calibrations: ReadonlyMap<string, TaskWorldCalibrationPublicStored>
  }>
> {
  const tests = await readTaskWorldTests(projectRoot, taskId)
  return {
    status: acceptanceTaskStatus(tests),
    calibrations: new Map(tests.map(({ summary, calibration }) => [summary.test_id, calibration])),
  }
}

function acceptanceTaskStatus(tests: readonly TaskWorldTestRead[]): TaskWorldAcceptanceTaskStatus {
  const summaries = tests.map((test) => test.summary)
  if (summaries.length === 0) return { status: "not_authored", test_count: 0 }
  // Before the test limit: a retired task's verdicts are the retired profile's however many tests
  // it holds.
  if (
    tests.some(
      ({ stored }) =>
        stored.seal !== null &&
        stored.candidate !== null &&
        taskWorldAcceptanceProfileRetired(stored.candidate),
    )
  )
    return { status: "profile_retired", test_count: summaries.length }
  if (summaries.length > 64) return { status: "limit_exceeded", test_count: summaries.length }
  const sealed = summaries.filter((item) =>
    [
      "sealed_uncalibrated",
      "calibration_pending",
      "calibration_repair_required",
      "controls_match_local_unverified",
      "controls_failed",
      "calibration_unknown",
    ].includes(item.state),
  )
  if (sealed.length > 1) return { status: "multiple_seals", test_count: summaries.length }
  if (sealed.length === 1)
    return {
      status: sealed[0]?.state as TaskWorldAcceptanceTaskStatus["status"],
      test_count: summaries.length,
    }
  const preference: TaskWorldAcceptanceTaskStatus["status"][] = [
    "reviewed_unsealed",
    "candidate_unreviewed",
    "creation_incomplete",
    "review_held",
    "profile_retired",
  ]
  const status = preference.find((state) => summaries.some((item) => item.state === state))
  return { status: status ?? "review_held", test_count: summaries.length }
}

async function preparedTask(projectRoot: string, taskId: string) {
  const stored = await (await openTaskWorldTaskStore(projectRoot, taskId)).inspect()
  if (stored === null || stored.created === null) throw new TaskWorldAcceptanceError("task_missing")
  if (stored.fileReview?.decision !== "acceptable")
    throw new TaskWorldAcceptanceError("file_review_required")
  try {
    inspectTaskWorldCandidateWorkspaceFromIntent(stored.intent)
  } catch {
    throw new TaskWorldAcceptanceError("workspace_not_ready")
  }
  return { intent: stored.intent, created: stored.created }
}

/**
 * Where a task's verdicts come from, and the one owner of the public `verdict_integrity`. A retired
 * task's one runnable test is the retired profile's, as the policy that binds it predates the
 * retirement; any other task runs only isolated-judge tests.
 */
export function taskWorldTaskVerdictIntegrity(
  status: TaskWorldAcceptanceTaskStatus["status"],
): TaskWorldVerdictIntegrity {
  return status === "profile_retired"
    ? "candidate_code_shares_test_process"
    : "candidate_code_outside_judge_container"
}

/**
 * One test's public summary. A test under the retired profile is `profile_retired` whatever its
 * records hold: it is never reviewed, sealed, calibrated or run again, and a new test replaces it.
 */
export function summarizeTaskWorldAcceptance(
  taskId: string,
  testId: string,
  stored: TaskWorldAcceptanceStored,
  calibration?: TaskWorldCalibrationPublicStored,
): TaskWorldAcceptancePublicSummary {
  const retired = stored.candidate !== null && taskWorldAcceptanceProfileRetired(stored.candidate)
  const baseState = taskWorldAcceptanceState(stored)
  const calibrationStatus =
    calibration === undefined || calibration.intent === null
      ? "not_run"
      : calibration.repairRequired !== undefined
        ? "repair_required"
        : calibration.result_state === "invalid_result"
          ? "unknown"
          : (calibration.result?.status ?? "in_progress")
  const state = retired
    ? "profile_retired"
    : baseState !== "sealed_uncalibrated" || calibrationStatus === "not_run"
      ? baseState
      : calibrationStatus === "repair_required"
        ? "calibration_repair_required"
        : calibrationStatus === "in_progress"
          ? "calibration_pending"
          : calibrationStatus === "unknown"
            ? "calibration_unknown"
            : calibrationStatus
  return Object.freeze({
    schema: "goppi.task_world_acceptance_public_summary.v1",
    task_id: taskId,
    test_id: testId,
    state,
    reviewer_separation: stored.review === null ? "not_established" : "distinct_labels_unverified",
    calibration: calibrationStatus,
    execution_authority: "none",
    next_action:
      state === "profile_retired"
        ? "create_new_test"
        : state === "creation_incomplete"
          ? "retry_test_create"
          : state === "candidate_unreviewed"
            ? "review_test"
            : state === "review_held"
              ? "create_new_test"
              : state === "reviewed_unsealed"
                ? "seal_test"
                : state === "calibration_pending"
                  ? "retry_calibration"
                  : state === "calibration_repair_required"
                    ? "repair_evidence"
                    : state === "controls_match_local_unverified"
                      ? "review_calibration"
                      : state === "controls_failed"
                        ? "create_new_test"
                        : state === "calibration_unknown"
                          ? "inspect_calibration"
                          : "calibrate_test",
  })
}
