import { z } from "zod"

import { TaskWorldAttemptObservationSchema } from "../../contracts/task-world-attempt-observation.js"
import {
  isTaskWorldLiveBudget,
  taskWorldLiveWorkloadTimeoutReached,
} from "../../contracts/task-world-live-attempt.js"
import type { TaskWorldTaskResult } from "../../contracts/task-world-task-result.js"
import { printableText } from "../../project/display-text.js"
import { canonicalProjectRoot } from "../../project/private-filesystem.js"
import {
  type AgentLimitCode,
  type AgentNextAction,
  type AgentResult,
  agentAttemptOutcomeReason,
} from "../agent-result.js"
import {
  readTaskWorldTaskResultForHosts,
  type TaskWorldLiveHostDependencies,
} from "../assembly/task-world.js"
import { pageTaskWorldTaskResult, taskWorldTaskResultPathTotal } from "../task-result-page.js"
import { inspectTaskWorldAttemptObservation } from "../task-world/attempt-observation-query.js"
import {
  describeTaskWorldDockerFixtureAttempt,
  describeTaskWorldDockerFixtureLookupFailure,
  inspectTaskWorldDockerFixtureAttempt,
  TaskWorldDockerFixtureInspectionSchema,
  taskWorldDockerFixtureReadFailure,
} from "../task-world/docker-fixture-query.js"
import { describeTaskWorldTaskResultHeadline } from "../task-world/task-result.js"
import {
  describeTaskWorldTaskList,
  describeTaskWorldTaskListFailure,
  listTaskWorldTasks,
} from "../task-world/task-service.js"
import {
  AgentArgumentError,
  agentError,
  agentNextAction,
  agentResult,
  agentSurfaceProfile,
  type JsonValue,
} from "./envelope.js"

/** Actions whose run or read can produce evaluator-only output, such as hidden test material. */
const EVALUATOR_ONLY: ReadonlySet<AgentNextAction["action"]> = new Set([
  "calibrate_test",
  "evaluate_attempt",
  "inspect_calibration",
  "retry_calibration",
])

/**
 * The operator's step after the view's own, if the result calls for one: a spent gateway budget or
 * an explicitly recorded workload deadline ended the task's one attempt, so a new task follows, as
 * the result's human text says. A generic timeout outcome does not identify which limit ended it.
 */
export function taskResultFollowUp(result: TaskWorldTaskResult): "create_new_task" | null {
  const workloadDeadline =
    result.attempt.live !== undefined &&
    taskWorldLiveWorkloadTimeoutReached(result.attempt.live.model_completion)
  return (isTaskWorldLiveBudget(result.attempt.reason_code) || workloadDeadline) &&
    result.view.next_action !== "create_new_task"
    ? "create_new_task"
    : null
}

/**
 * One task's result as an agent result (`goppi_get_task`, `goppi task show|check|result
 * --json-envelope`). The verdict is the sealed acceptance run's, with its reason code and, for an
 * attempt that did not complete, its outcome, and the limits are the result's own: an accept stays
 * local and unverified, the candidate's code shares the test's process, the delta is unattributed
 * and no world prediction is bound. Its subject is the sealed read model `goppi task result`
 * prints, unless its path lists exceed one page (100 paths or 16,000 escaped characters): then it
 * is the page from the offset, `goppi.task_world_task_result_page.v1`, which names the whole as
 * its `paged_result`, with the next page as a next action. An offset past the last path is
 * invalid input, except 0 for a delta with no path.
 */
export async function taskResultEnvelope(
  projectRoot: string,
  taskId: string,
  options: Readonly<{
    checkWorkspace: boolean
    pathsOffset: number
    executionTools: boolean
    live?: Pick<TaskWorldLiveHostDependencies, "hostStore">
  }>,
): Promise<AgentResult> {
  const read = await readTaskWorldTaskResultForHosts(
    projectRoot,
    taskId,
    options.checkWorkspace,
    options.live === undefined ? {} : { live: options.live },
  )
  const profile = agentSurfaceProfile(options.executionTools, read.project)
  if (read.state !== "found")
    return agentError(
      "task.result",
      read.state === "not_found" ? "task_not_found" : "task_read_failed",
      profile,
      { summary: read.text },
    )
  const { result } = read
  const total = taskWorldTaskResultPathTotal(result)
  if (options.pathsOffset > 0 && options.pathsOffset >= total)
    throw new AgentArgumentError("paths_offset", `past the last of ${total} paths`)
  const page = pageTaskWorldTaskResult(result, options.pathsOffset)
  const next = [agentNextAction(result.view.next_action, profile, { task_id: result.view.task_id })]
  const followUp = taskResultFollowUp(result)
  if (followUp !== null) next.push(agentNextAction(followUp, profile))
  if (page !== null && page.next_paths_offset !== null)
    next.push(
      agentNextAction(options.checkWorkspace ? "check_task" : "get_task", profile, {
        task_id: result.view.task_id,
        paths_offset: page.next_paths_offset,
      }),
    )
  const limits: AgentLimitCode[] = [
    "acceptance_local_unverified",
    "delta_unattributed",
    "producer_origin_not_established",
    "world_prediction_not_bound",
  ]
  if (result.limits.verdict_integrity === "candidate_code_shares_test_process")
    limits.push("candidate_code_shares_test_process")
  if (result.view.file_review_provenance === "operator_declared_unverified")
    limits.push("file_review_unverified")
  if (page !== null) limits.push("subject_paged")
  if (next.some((action) => EVALUATOR_ONLY.has(action.action))) limits.push("evaluator_only_output")
  return agentResult({
    operation: "task.result",
    status: "complete",
    verdict: taskResultVerdict(result),
    limits,
    next_actions: next,
    sealed_refs:
      page === null
        ? [{ role: "subject", schema: result.schema, digest: result.content_digest }]
        : [
            { role: "subject", schema: page.schema, digest: page.content_digest },
            { role: "paged_result", schema: result.schema, digest: result.content_digest },
          ],
    summary: describeTaskWorldTaskResultHeadline(result),
    subject: (page ?? result) as unknown as JsonValue,
  })
}

/**
 * A task result's verdict as its envelope names it: the acceptance run, its authority, and every
 * reason that explains it, the evaluation reason and the attempt's outcome. The failure meanings a
 * reader tells apart (a wrong answer, an exhausted budget or time, an evaluator that never ran, an
 * infrastructure failure without a result, a run that cannot be confirmed) differ here, except
 * where the stored result does not keep them apart yet.
 */
export function taskResultVerdict(result: TaskWorldTaskResult) {
  const outcome = agentAttemptOutcomeReason(result.view.attempt_outcome)
  return {
    kind: "task_acceptance" as const,
    value: result.view.acceptance_run,
    authority: result.limits.acceptance_authority,
    reason_codes: [
      ...new Set([
        ...(result.attempt.reason_code === null ? [] : [result.attempt.reason_code]),
        ...(outcome === null ? [] : [outcome]),
      ]),
    ].sort(),
  }
}

/**
 * One page of stored task IDs (`goppi_list_tasks`, `goppi task list --json-envelope`); a further
 * page is the next action. A store that cannot be read or verified is an error.
 */
export async function taskListEnvelope(
  projectRoot: string,
  options: Readonly<{ limit?: number; cursor?: string; executionTools: boolean }>,
): Promise<AgentResult> {
  let project: string
  let list: Awaited<ReturnType<typeof listTaskWorldTasks>>
  try {
    project = await canonicalProjectRoot(projectRoot)
    list = await listTaskWorldTasks(project, {
      ...(options.limit === undefined ? {} : { limit: options.limit }),
      ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
    })
  } catch {
    return agentError(
      "task.list",
      "task_list_failed",
      agentSurfaceProfile(options.executionTools),
      {
        summary: describeTaskWorldTaskListFailure(),
      },
    )
  }
  const profile = agentSurfaceProfile(options.executionTools, project)
  return agentResult({
    operation: "task.list",
    status: "complete",
    next_actions:
      list.next_cursor === null
        ? []
        : [
            agentNextAction("list_tasks", profile, {
              ...(options.limit === undefined ? {} : { limit: options.limit }),
              cursor: list.next_cursor,
            }),
          ],
    sealed_refs: [{ role: "subject", schema: list.schema, digest: list.content_digest }],
    summary: firstLine(describeTaskWorldTaskList(list, project, options.limit ?? 100)),
    subject: list as unknown as JsonValue,
  })
}

/** A read-only projection of the stored attempt and its separately stored observation. */
const WorldCheckSubjectSchema = z
  .object({
    schema: z.literal("goppi.world_check.v1"),
    attempt_id: z.string().min(1).max(128),
    attempt: TaskWorldDockerFixtureInspectionSchema,
    observation: z.discriminatedUnion("state", [
      z
        .object({ state: z.literal("recorded"), record: TaskWorldAttemptObservationSchema })
        .strict(),
      z.object({ state: z.literal("not_recorded"), record: z.null() }).strict(),
      z.object({ state: z.literal("unavailable"), record: z.null() }).strict(),
    ]),
  })
  .strict()

const WORLD_ATTEMPT_LIMITS = [
  "acceptance_not_established",
  "agent_execution_not_observed",
  "result_not_sealed",
  "source_provenance_unverified",
  "test_execution_not_observed",
] as const satisfies readonly AgentLimitCode[]

/**
 * One model-free Docker check (`goppi_get_world_check`, `goppi world show-check`). The stored
 * attempt says what the process did; the observation is separately recorded and can be missing or
 * unreadable. Neither one establishes an agent run, acceptance, or producer authenticity.
 */
export async function worldCheckEnvelope(
  projectRoot: string,
  attemptId: string,
  executionTools: boolean,
): Promise<AgentResult> {
  let project: string
  let attempt: Awaited<ReturnType<typeof inspectTaskWorldDockerFixtureAttempt>>
  let observation: Awaited<ReturnType<typeof inspectTaskWorldAttemptObservation>> = null
  let observationReadFailed = false
  try {
    project = await canonicalProjectRoot(projectRoot)
  } catch {
    return agentError(
      "world.check",
      "world_attempt_read_failed",
      agentSurfaceProfile(executionTools),
      {
        summary: describeTaskWorldDockerFixtureLookupFailure(attemptId, "read_failed"),
      },
    )
  }
  const attemptChanged = (): AgentResult =>
    agentError(
      "world.check",
      "WORLD_CHECK_INCOMPLETE",
      agentSurfaceProfile(executionTools, project),
      {
        summary: describeTaskWorldDockerFixtureLookupFailure(attemptId, "changed"),
        args: { attempt_id: attemptId },
      },
    )
  // Observation is published last. Read it first so the later attempt snapshot cannot predate it.
  try {
    observation = await inspectTaskWorldAttemptObservation(project, attemptId)
  } catch (cause) {
    if (taskWorldDockerFixtureReadFailure(cause) === "changed") return attemptChanged()
    observationReadFailed = true
  }
  try {
    attempt = await inspectTaskWorldDockerFixtureAttempt(project, attemptId)
  } catch (cause) {
    if (taskWorldDockerFixtureReadFailure(cause) === "changed") return attemptChanged()
    return agentError(
      "world.check",
      "world_attempt_read_failed",
      agentSurfaceProfile(executionTools),
      { summary: describeTaskWorldDockerFixtureLookupFailure(attemptId, "read_failed") },
    )
  }
  const profile = agentSurfaceProfile(executionTools, project)
  if (attempt === null)
    return agentError(
      "world.check",
      observationReadFailed ? "world_attempt_read_failed" : "world_attempt_not_found",
      profile,
      {
        summary: describeTaskWorldDockerFixtureLookupFailure(
          attemptId,
          observationReadFailed ? "read_failed" : "not_found",
        ),
      },
    )
  const attemptRefs: AgentResult["sealed_refs"] = [
    { role: "docker_request", digest: attempt.request_digest },
    ...(attempt.mount_check_digest === null
      ? []
      : [{ role: "mount_check" as const, digest: attempt.mount_check_digest }]),
    ...(attempt.process_receipt_digest === null
      ? []
      : [{ role: "process_receipt" as const, digest: attempt.process_receipt_digest }]),
  ]
  const subject = (state: z.infer<typeof WorldCheckSubjectSchema>["observation"]): JsonValue =>
    WorldCheckSubjectSchema.parse({
      schema: "goppi.world_check.v1",
      attempt_id: attempt.attempt_id,
      attempt,
      observation: state,
    }) as unknown as JsonValue
  if (observationReadFailed) {
    return agentError("world.check", "world_observation_read_failed", profile, {
      summary: `Could not verify the observation for Docker attempt ${printableText(attemptId)}. Preserve its project directory for diagnosis.`,
      subject: subject({ state: "unavailable", record: null }),
      sealed_refs: attemptRefs,
      limits: WORLD_ATTEMPT_LIMITS,
    })
  }
  if (observation === null) {
    if (attempt.process_status === "succeeded")
      return agentError("world.check", "WORLD_CHECK_INCOMPLETE", profile, {
        summary: `Docker attempt ${printableText(attemptId)} succeeded, but its observation is not yet recorded. Recheck later; if it remains absent, preserve the project directory for diagnosis.`,
        args: { attempt_id: attemptId },
        subject: subject({ state: "unavailable", record: null }),
        sealed_refs: attemptRefs,
        limits: WORLD_ATTEMPT_LIMITS,
      })
    return agentResult({
      operation: "world.check",
      status: "complete",
      limits: WORLD_ATTEMPT_LIMITS,
      next_actions: [],
      sealed_refs: attemptRefs,
      summary: `${describeTaskWorldDockerFixtureAttempt(attempt)} No observation was recorded.`,
      subject: subject({ state: "not_recorded", record: null }),
    })
  }
  if (
    attempt.process_status !== "succeeded" ||
    observation.attempt_id !== attempt.attempt_id ||
    observation.request_digest !== attempt.request_digest ||
    observation.fixture_result.process_receipt_digest !== attempt.process_receipt_digest
  )
    return agentError("world.check", "world_observation_read_failed", profile, {
      summary: `The observation for Docker attempt ${printableText(attemptId)} does not match its stored attempt. Preserve its project directory for diagnosis.`,
      subject: subject({ state: "unavailable", record: null }),
      sealed_refs: attemptRefs,
      limits: WORLD_ATTEMPT_LIMITS,
    })
  return agentResult({
    operation: "world.check",
    status: "complete",
    limits: [...WORLD_ATTEMPT_LIMITS, "producer_origin_not_established"],
    next_actions: [],
    sealed_refs: [
      ...attemptRefs,
      { role: "world_observation", schema: observation.schema, digest: observation.content_digest },
    ],
    summary: `${describeTaskWorldDockerFixtureAttempt(attempt)} Observation recorded: ${observation.fixture_result.delta.changes.length} changed files; record ${observation.content_digest}; producer unverified.`,
    subject: subject({ state: "recorded", record: observation }),
  })
}

function firstLine(text: string): string {
  return text.split("\n", 1)[0] ?? ""
}
