import {
  type TaskWorldAttemptEvaluationResult,
  type TaskWorldAttemptEvaluationStatus,
  taskWorldAttemptEvaluationStatus,
} from "../../contracts/task-world-attempt-evaluation.js"
import { TaskWorldTaskIdSchema } from "../../contracts/task-world-task.js"
import type { TaskWorldTaskPrivateResult } from "../../contracts/task-world-task-private-result.js"
import type { TaskWorldTaskResult } from "../../contracts/task-world-task-result.js"
import { canonicalProjectRoot } from "../../project/private-filesystem.js"
import { TASK_WORLD_EXECUTION_GRANT_V2_MAX_BYTES } from "../../runtime/task-world-execution-store.js"
import type { TaskWorldHostAuthorizationStore } from "../../runtime/task-world-host-authorization-store.js"
import { evaluateTaskWorldPiAttempt } from "../task-world/attempt-evaluation.js"
import {
  prepareTaskWorldLiveExecutionPolicy,
  sealTaskWorldLiveExecutionGrant,
  TASK_WORLD_LIVE_AUTHORIZATION_INPUT_MAX_BYTES,
  TASK_WORLD_LIVE_POLICY_INPUT_MAX_BYTES,
  type TaskWorldLiveInputRead,
  type TaskWorldLivePolicyDependencies,
  type TaskWorldLiveViewStep,
} from "../task-world/execution-policy-live.js"
import {
  type TaskWorldLiveReport,
  taskWorldLiveFailureReport,
  taskWorldLiveGrantReport,
  taskWorldLivePolicyReport,
} from "../task-world/execution-policy-live-report.js"
import { recoverTaskWorldPiAttempt } from "../task-world/execution-run.js"
import {
  recoverTaskWorldLiveAttempt,
  runTaskWorldLiveAttempt,
  type TaskWorldLiveRunDependencies,
} from "../task-world/execution-run-live.js"
import {
  type TaskWorldLiveRunReport,
  taskWorldLiveRecoveryReport,
  taskWorldLiveRunFailureReport,
  taskWorldLiveRunReport,
} from "../task-world/execution-run-live-report.js"
import {
  submitTaskWorldExternalPatch,
  type TaskWorldExternalSubmissionReport,
  taskWorldExternalSubmissionFailureReport,
  taskWorldExternalSubmissionReport,
} from "../task-world/external-submission.js"
import {
  describeTaskWorldAttemptEvaluationResult,
  describeTaskWorldTaskResult,
  readTaskWorldTaskPrivateResult,
  readTaskWorldTaskResult,
} from "../task-world/task-result.js"
import {
  describeTaskWorldExecution,
  describeTaskWorldTaskLookupFailure,
  hasTaskWorldTask,
  readTaskWorldTaskSnapshot,
} from "../task-world/task-service.js"

/**
 * A task result as the hosts serve it: the read model with its one text and the canonical project
 * path that text names; or a lookup failure with its one text, and the canonical path once known.
 */
export type TaskWorldTaskResultRead =
  | Readonly<{ state: "found"; result: TaskWorldTaskResult; text: string; project: string }>
  | Readonly<{ state: "not_found" | "read_failed"; text: string; project?: string }>

/**
 * The CLI's and MCP's one entry to a task's result, so neither host reads, judges or words it
 * again. New host paths reach task-world features through this assembly (C0-e Q4). A malformed ID
 * names no stored task, so it is not found and never read. The project path is the stores' own
 * canonical one, so both hosts word a task alike whatever path named it; a path the stores refuse,
 * such as a symbolic link to the project, fails the read like a damaged record.
 */
export async function readTaskWorldTaskResultForHosts(
  projectRoot: string,
  taskId: string,
  checkWorkspace: boolean,
  options: Readonly<{ live?: TaskWorldLiveHostDependencies }> = {},
): Promise<TaskWorldTaskResultRead> {
  const hostStore = options.live?.hostStore
  const read = await readTaskWorldResultForHost(projectRoot, taskId, (project) =>
    readTaskWorldTaskResult(
      project,
      taskId,
      checkWorkspace,
      hostStore === undefined ? {} : { hostStore },
    ),
  )
  return read.state === "found"
    ? { ...read, text: describeTaskWorldTaskResult(read.result, read.project) }
    : read
}

/** The CLI-only evaluator view; no MCP or agent envelope consumes this private result. */
export type TaskWorldTaskPrivateResultRead =
  | Readonly<{ state: "found"; result: TaskWorldTaskPrivateResult; project: string }>
  | Readonly<{ state: "not_found" | "read_failed"; text: string; project?: string }>

export async function readTaskWorldTaskPrivateResultForHosts(
  projectRoot: string,
  taskId: string,
  options: Readonly<{ live?: Pick<TaskWorldLiveHostDependencies, "hostStore"> }> = {},
): Promise<TaskWorldTaskPrivateResultRead> {
  const hostStore = options.live?.hostStore
  return readTaskWorldResultForHost(projectRoot, taskId, (project) =>
    readTaskWorldTaskPrivateResult(project, taskId, hostStore === undefined ? {} : { hostStore }),
  )
}

/** The shared host lookup boundary for public and evaluator-only projections. */
async function readTaskWorldResultForHost<R>(
  projectRoot: string,
  taskId: string,
  reader: (project: string) => Promise<R | null>,
): Promise<
  | Readonly<{ state: "found"; result: R; project: string }>
  | Readonly<{ state: "not_found" | "read_failed"; text: string; project?: string }>
> {
  if (!TaskWorldTaskIdSchema.safeParse(taskId).success)
    return { state: "not_found", text: describeTaskWorldTaskLookupFailure(taskId, "not_found") }
  let project: string
  let result: R | null
  try {
    project = await canonicalProjectRoot(projectRoot)
    result = await reader(project)
  } catch {
    return { state: "read_failed", text: describeTaskWorldTaskLookupFailure(taskId, "read_failed") }
  }
  if (result === null)
    return {
      state: "not_found",
      text: describeTaskWorldTaskLookupFailure(taskId, "not_found"),
      project,
    }
  return { state: "found", result, project }
}

/**
 * One evaluation call as the CLI serves it: no such task, an interruption that arrived before the
 * call and so sealed and ran nothing, or the public result with the shared status reading and its
 * one text.
 */
export type TaskWorldEvaluationRun =
  | Readonly<{ state: "not_found"; text: string }>
  | Readonly<{ state: "interrupted" }>
  | Readonly<{
      state: "evaluated"
      result: TaskWorldAttemptEvaluationResult
      status: TaskWorldAttemptEvaluationStatus
      text: string
    }>

/**
 * The CLI's one evaluation entry. Only the task's presence is checked here, so an unrelated
 * damaged record cannot block the call; every other judgment is the evaluation's own. The project
 * path is the stores' own canonical one, and a path they refuse throws their error before anything
 * is checked, sealed or run.
 */
export async function evaluateTaskWorldAttemptForHosts(
  input: Readonly<{
    project_root: string
    task_id: string
    workspace_root: string
    docker_executable: string
  }>,
  options: Readonly<{ signal: AbortSignal }>,
): Promise<TaskWorldEvaluationRun> {
  if (!TaskWorldTaskIdSchema.safeParse(input.task_id).success)
    return {
      state: "not_found",
      text: describeTaskWorldTaskLookupFailure(input.task_id, "not_found"),
    }
  const project = await canonicalProjectRoot(input.project_root)
  if (!(await hasTaskWorldTask(project, input.task_id)))
    return {
      state: "not_found",
      text: describeTaskWorldTaskLookupFailure(input.task_id, "not_found"),
    }
  if (options.signal.aborted) return { state: "interrupted" }
  const result = await evaluateTaskWorldPiAttempt({ ...input, project_root: project }, options)
  return {
    state: "evaluated",
    result,
    status: taskWorldAttemptEvaluationStatus(result),
    text: describeTaskWorldAttemptEvaluationResult(result, project),
  }
}

/** How long a run that lost the claim waits for the winner's attempt, as the run help words it. */
export { TASK_WORLD_CLAIM_SETTLE_MS } from "../task-world/execution-run-live.js"

/** The one reason the short task output names for an evaluation that did not conclude. */
export { taskEvaluationReason } from "../task-world/task-evaluation-reason.js"

/** The one remedy the short task output prints for an error, in the operator's language. */
export { type TaskFailure, taskRemedy, taskRemedyLine } from "../task-world/task-remedy.js"

export type { TaskWorldExternalSubmissionReport }

/** The CLI's one `task submit` entry: seals an externally prepared local patch without any LLM. */
export async function submitTaskWorldExternalPatchForHosts(
  input: Readonly<{
    project_root: string
    task_id: string
    test_id: string
    workspace_path: string
    allowed_new_paths: readonly string[]
    producer_label?: string
  }>,
): Promise<TaskWorldExternalSubmissionReport> {
  if (!TaskWorldTaskIdSchema.safeParse(input.task_id).success)
    return taskWorldExternalSubmissionReport(
      { state: "refused", refusal: "task_not_found" },
      input.task_id,
      input.project_root,
    )
  try {
    const project = await canonicalProjectRoot(input.project_root)
    const result = await submitTaskWorldExternalPatch({
      ...input,
      project_root: project,
    })
    return taskWorldExternalSubmissionReport(result, input.task_id, project)
  } catch {
    return taskWorldExternalSubmissionFailureReport(input.task_id)
  }
}

/** The largest private policy and authorization files the live task commands read. */
export const TASK_WORLD_LIVE_INPUT_MAX_BYTES = Object.freeze({
  policy: TASK_WORLD_LIVE_POLICY_INPUT_MAX_BYTES,
  authorization: TASK_WORLD_LIVE_AUTHORIZATION_INPUT_MAX_BYTES,
  grant: TASK_WORLD_EXECUTION_GRANT_V2_MAX_BYTES,
})

export type { TaskWorldLiveInputRead }

/**
 * @internal Test replacements for the account's host store, the host probe, the clock, the private
 * credential port and the live pod's test profile. Production wiring passes none of them.
 */
export type TaskWorldLiveHostDependencies = Omit<TaskWorldLivePolicyDependencies, "signal"> &
  Readonly<{ nowMs?: number }> &
  Pick<TaskWorldLiveRunDependencies, "resolveCredential" | "testPrograms" | "claimSettleMs">

export type { TaskWorldLiveReport }

/** The CLI's one `task policy` entry: prepares the live policy and words its one result. */
export async function prepareTaskWorldLivePolicyForHosts(
  input: Readonly<{
    project_root: string
    task_id: string
    docker_executable: string
    policy: TaskWorldLiveInputRead
  }>,
  options: Readonly<{ signal: AbortSignal; live?: TaskWorldLiveHostDependencies }>,
): Promise<TaskWorldLiveReport> {
  const notChecked = { state: "not_checked", duration_ms: null, cleanup: "not_needed" } as const
  if (input.policy.state === "invalid")
    return taskWorldLivePolicyReport(
      {
        state: "refused",
        refusal: "policy_input_invalid",
        cause: input.policy.cause,
        host_capability: notChecked,
      },
      input.task_id,
      null,
    )
  if (!TaskWorldTaskIdSchema.safeParse(input.task_id).success)
    return taskWorldLivePolicyReport(
      { state: "refused", refusal: "task_not_found", host_capability: notChecked },
      input.task_id,
      null,
    )
  try {
    const project = await canonicalProjectRoot(input.project_root)
    const result = await prepareTaskWorldLiveExecutionPolicy(
      {
        project_root: project,
        task_id: input.task_id,
        docker_executable: input.docker_executable,
        policy: input.policy.value,
      },
      { ...options.live, signal: options.signal },
    )
    return taskWorldLivePolicyReport(result, input.task_id, null)
  } catch {
    return taskWorldLiveFailureReport("policy", input.task_id)
  }
}

/** The CLI's one `task grant` entry: seals the operator's grant and words its one result. */
export async function sealTaskWorldLiveGrantForHosts(
  input: Readonly<{
    project_root: string
    task_id: string
    grant_out: string
    authorization: TaskWorldLiveInputRead
  }>,
  options: Readonly<{ live?: TaskWorldLiveHostDependencies }> = {},
): Promise<TaskWorldLiveReport> {
  if (input.authorization.state === "invalid")
    return taskWorldLiveGrantReport(
      {
        state: "refused",
        refusal: "authorization_input_invalid",
        cause: input.authorization.cause,
      },
      input.task_id,
      null,
    )
  if (!TaskWorldTaskIdSchema.safeParse(input.task_id).success)
    return taskWorldLiveGrantReport(
      { state: "refused", refusal: "task_not_found" },
      input.task_id,
      null,
    )
  try {
    const project = await canonicalProjectRoot(input.project_root)
    const result = await sealTaskWorldLiveExecutionGrant(
      {
        project_root: project,
        task_id: input.task_id,
        grant_out: input.grant_out,
        authorization: input.authorization.value,
      },
      options.live ?? {},
    )
    return taskWorldLiveGrantReport(result, input.task_id, null)
  } catch {
    return taskWorldLiveFailureReport("grant", input.task_id)
  }
}

export type { TaskWorldLiveRunReport }

/**
 * The CLI's one `task run` entry: runs the task's live attempt under the operator's grant file and
 * words its one result. For a consumed grant or a retired model's policy the next action is the task
 * view's own, read after the run, so `task run`, `task show`, `task result` and MCP
 * `goppi_get_task` name the same step.
 */
export async function runTaskWorldLiveAttemptForHosts(
  input: Readonly<{
    project_root: string
    task_id: string
    workspace_root: string
    docker_executable: string
    grant: TaskWorldLiveInputRead
  }>,
  options: Readonly<{ signal: AbortSignal; live?: TaskWorldLiveHostDependencies }>,
): Promise<TaskWorldLiveRunReport> {
  const { nowMs: _nowMs, ...live } = options.live ?? {}
  let project: string
  let result: Awaited<ReturnType<typeof runTaskWorldLiveAttempt>>
  try {
    project = await canonicalProjectRoot(input.project_root)
    result = await runTaskWorldLiveAttempt(
      { ...input, project_root: project },
      { ...live, signal: options.signal },
    )
  } catch {
    // Unreachable by design: every step answers with a result. Consumption is then unknown.
    return taskWorldLiveRunFailureReport(input.task_id)
  }
  const view =
    result.grant_consumption === "consumed"
      ? await viewStep(project, input.task_id, options.live?.hostStore)
      : null
  return taskWorldLiveRunReport(result, view)
}

/**
 * The CLI's one `task recover` entry: a live attempt's recovery with its one report, or a fixture
 * attempt's recovery result, which the CLI words as before.
 */
export async function recoverTaskWorldAttemptForHosts(
  input: Readonly<{ project_root: string; task_id: string; docker_executable: string }>,
  options: Readonly<{ live?: TaskWorldLiveHostDependencies }> = {},
): Promise<
  | Readonly<{ kind: "fixture"; result: Awaited<ReturnType<typeof recoverTaskWorldPiAttempt>> }>
  | Readonly<{ kind: "live"; report: TaskWorldLiveRunReport }>
> {
  const project = await canonicalProjectRoot(input.project_root)
  const hostStore = options.live?.hostStore
  const live = await recoverTaskWorldLiveAttempt(
    { ...input, project_root: project },
    ...(hostStore === undefined ? [] : [hostStore]),
  )
  if (live === null)
    return {
      kind: "fixture",
      result: await recoverTaskWorldPiAttempt({ ...input, project_root: project }),
    }
  return {
    kind: "live",
    report: taskWorldLiveRecoveryReport(live, await viewStep(project, input.task_id, hostStore)),
  }
}

/**
 * The task view's next step, which every surface names for a consumed or journaled attempt and
 * for a retired model's policy, with the view's own sentence for it.
 */
async function viewStep(
  project: string,
  taskId: string,
  hostStore: TaskWorldHostAuthorizationStore | undefined,
): Promise<TaskWorldLiveViewStep | null> {
  try {
    const view = (
      await readTaskWorldTaskSnapshot(
        project,
        taskId,
        false,
        hostStore === undefined ? {} : { hostStore },
      )
    )?.view
    return view === undefined
      ? null
      : { next_action: view.next_action, sentence: describeTaskWorldExecution(view, project) }
  } catch {
    return null
  }
}
