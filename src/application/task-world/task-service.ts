import { existsSync, lstatSync, realpathSync } from "node:fs"
import { isAbsolute, join, resolve, sep } from "node:path"

import { z } from "zod"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import type { TaskWorldCandidateWorkspaceReceipt } from "../../contracts/task-world-candidate-workspace.js"
import {
  createTaskWorldTaskFileManifest,
  sealTaskWorldTaskCreated,
  sealTaskWorldTaskFileReview,
  sealTaskWorldTaskIntent,
  sealTaskWorldTaskList,
  sealTaskWorldTaskView,
  type TaskWorldTaskCreated,
  type TaskWorldTaskFileManifest,
  type TaskWorldTaskFileReview,
  TaskWorldTaskIdSchema,
  type TaskWorldTaskIntent,
  type TaskWorldTaskList,
  type TaskWorldTaskView,
} from "../../contracts/task-world-task.js"
import { findTrustedGitExecutable } from "../../evalset/git-executable.js"
import {
  canonicalizeGitRepositoryPath,
  createInventoryGitReadSession,
  readGitTopLevel,
} from "../../evalset/git-read-runtime.js"
import { printableJsonString, printableText, shellSingleQuote } from "../../project/display-text.js"
import type { DockerAttemptSnapshot } from "../../runtime/docker-store.js"
import {
  hasTaskWorldTaskState,
  listTaskWorldTaskIds,
  openTaskWorldTaskStore,
} from "../../runtime/task-world-task-store.js"
import { scanTaskWorldWorkspace } from "../../runtime/task-world-workspace-reader.js"
import {
  readTaskWorldAcceptanceState,
  type TaskWorldAcceptanceTaskStatus,
} from "./acceptance-service.js"
import {
  createTaskWorldCandidateScope,
  TaskWorldCandidateScopeRequestSchema,
} from "./candidate-scope.js"
import {
  inspectTaskWorldCandidateWorkspace,
  inspectTaskWorldCandidateWorkspaceFromIntent,
  materializeTaskWorldCandidateWorkspace,
  verifyTaskWorldIndexedBlobs,
} from "./candidate-workspace.js"
import { createTaskWorldDraft } from "./draft.js"
import {
  readTaskWorldExecutionAttemptJournal,
  type TaskWorldExecutionAttemptState,
  type TaskWorldExecutionReadOptions,
  type TaskWorldTaskDockerRead,
  taskWorldAttemptEvaluationNextAction,
} from "./execution-attempt.js"
import { inspectTaskWorldWorkspaceGit, taskWorldObjectFormat } from "./workspace-git.js"

const Digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u)
export const TaskWorldTaskCreateRequestSchema = z
  .object({
    schema: z.literal("goppi.task_world_task_create_request.v1"),
    task_id: TaskWorldTaskIdSchema,
    project_root: z.string().min(1),
    workspace_root: z.string().min(1),
    selection: TaskWorldCandidateScopeRequestSchema,
    expected_scope_digest: Digest,
  })
  .strict()
  .readonly()

export class TaskWorldTaskError extends Error {
  readonly code:
    | "roots_invalid"
    | "scope_mismatch"
    | "task_conflict"
    | "preparation_incomplete"
    | "manifest_mismatch"
    | "workspace_not_ready"
    | "review_conflict"
  readonly taskId: string | undefined
  readonly underlyingCode: string | undefined

  constructor(code: TaskWorldTaskError["code"], taskId?: string, underlyingCode?: string) {
    super(code)
    this.name = "TaskWorldTaskError"
    this.code = code
    this.taskId = taskId
    this.underlyingCode = underlyingCode
  }
}

/** Reserves an inspectable private intent before constructing the selected workspace. */
export async function createTaskWorldTask(input: unknown): Promise<TaskWorldTaskView> {
  const request = TaskWorldTaskCreateRequestSchema.parse(input)
  const scope = createTaskWorldCandidateScope(request.selection)
  if (scope.content_digest !== request.expected_scope_digest)
    throw new TaskWorldTaskError("scope_mismatch", request.task_id)
  const draft = createTaskWorldDraft(request.selection.draft)
  const taskId = request.task_id
  const sourceRoot = canonicalizeGitRepositoryPath(
    readGitTopLevel(
      canonicalizeGitRepositoryPath(request.selection.draft.repository_path),
      createInventoryGitReadSession(),
    ),
  )
  const projectRoot = canonicalDirectory(request.project_root)
  const workspaceRoot = canonicalDirectory(request.workspace_root)
  if (
    overlaps(projectRoot, sourceRoot) ||
    overlaps(projectRoot, workspaceRoot) ||
    overlaps(workspaceRoot, sourceRoot)
  )
    throw new TaskWorldTaskError("roots_invalid", taskId)
  const workspacePath = join(workspaceRoot, taskId)
  const intent = sealTaskWorldTaskIntent({
    schema: "goppi.task_world_task_intent.v1",
    task_id: taskId,
    repository_path: sourceRoot,
    reference_fix_commit: draft.review.reference_fix_commit,
    source_base_commit: scope.base_commit,
    source_base_tree_oid: scope.base_tree_oid,
    scope_digest: scope.content_digest,
    exposure_digest: scope.exposure_digest,
    selected_files: scope.files,
    workspace_path: workspacePath,
    problem: request.selection.draft.problem,
    action: request.selection.draft.action,
    expected: request.selection.draft.expected,
  })
  const store = await openTaskWorldTaskStore(projectRoot, taskId)
  const existing = await store.inspect()
  if (existing !== null) {
    if (existing.intent.content_digest !== intent.content_digest)
      throw new TaskWorldTaskError("task_conflict", taskId)
    if (existing.created !== null)
      return (
        await snapshot(
          projectRoot,
          existing.intent,
          existing.created,
          existing.fileReview,
          "not_checked",
        )
      ).view
  }
  if (existing === null) await store.reserveIntent(intent)
  try {
    const workspace =
      existing !== null && existsSync(workspacePath)
        ? inspectTaskWorldCandidateWorkspace(
            scope,
            workspacePath,
            draft.review.reference_fix_commit,
          )
        : materializeTaskWorldCandidateWorkspace({
            schema: "goppi.task_world_candidate_workspace_request.v1",
            selection: request.selection,
            expected_scope_digest: scope.content_digest,
            output_directory: workspacePath,
          })
    const created = sealCreated(intent, workspace)
    await store.publishCreated(created)
    return (await snapshot(projectRoot, intent, created, null, "matches_record")).view
  } catch (cause) {
    throw new TaskWorldTaskError("preparation_incomplete", taskId, knownCode(cause))
  }
}

/** Recovers an intact workspace from a private intent without reopening the source repository. */
export async function resumeTaskWorldTask(
  projectRoot: string,
  taskIdInput: string,
): Promise<TaskWorldTaskView | null> {
  const taskId = TaskWorldTaskIdSchema.parse(taskIdInput)
  const store = await openTaskWorldTaskStore(projectRoot, taskId)
  const stored = await store.inspect()
  if (stored === null) return null
  if (stored.created !== null)
    return (
      await snapshot(projectRoot, stored.intent, stored.created, stored.fileReview, "not_checked")
    ).view
  if (!existsSync(stored.intent.workspace_path))
    throw new TaskWorldTaskError("preparation_incomplete", taskId, "workspace_missing")
  const canonicalProject = canonicalDirectory(projectRoot)
  if (overlaps(canonicalProject, stored.intent.workspace_path))
    throw new TaskWorldTaskError("roots_invalid", taskId)
  try {
    const workspace = inspectTaskWorldCandidateWorkspaceFromIntent(stored.intent)
    const created = sealCreated(stored.intent, workspace)
    await store.publishCreated(created)
    return (await snapshot(projectRoot, stored.intent, created, null, "matches_record")).view
  } catch (cause) {
    throw new TaskWorldTaskError("preparation_incomplete", taskId, knownCode(cause))
  }
}

function sealCreated(
  intent: TaskWorldTaskIntent,
  workspace: TaskWorldCandidateWorkspaceReceipt,
): TaskWorldTaskCreated {
  return sealTaskWorldTaskCreated({
    schema: "goppi.task_world_task_created.v1",
    task_id: intent.task_id,
    intent_digest: intent.content_digest,
    scope_digest: intent.scope_digest,
    workspace,
    problem: intent.problem,
    action: intent.action,
    expected: intent.expected,
    content_review: "not_recorded",
    independent_acceptance: "not_authored",
    execution_policy: "not_sealed",
    candidate_access: "not_authorized",
    agent_execution: "not_started",
    producer_authenticity: "project_local_not_established",
  })
}

/**
 * Whether the task has any stored state, without reading or verifying a record, so recovery is not
 * blocked by a corrupt record elsewhere.
 */
export function hasTaskWorldTask(projectRoot: string, taskIdInput: string): Promise<boolean> {
  return hasTaskWorldTaskState(projectRoot, taskIdInput)
}

/** Same application view for CLI and MCP; check performs bounded read-only workspace inspection. */
export async function readTaskWorldTask(
  projectRoot: string,
  taskIdInput: string,
  checkWorkspace = false,
): Promise<TaskWorldTaskView | null> {
  return (await readTaskWorldTaskSnapshot(projectRoot, taskIdInput, checkWorkspace))?.view ?? null
}

/**
 * A task view and the one classification of its policy attempt that view was built from, with the
 * fixture attempt's journal as that classification read it (null without one).
 */
export type TaskWorldTaskSnapshot = Readonly<{
  view: TaskWorldTaskView
  execution: TaskWorldExecutionAttemptState
  journal: DockerAttemptSnapshot | null
  /** Present only for a result read that projects trace data from this exact Docker session. */
  dockerRead?: TaskWorldTaskDockerRead | null
}>

/**
 * The view and the attempt classification of one read, so a result built from both cannot mix two
 * states; `readTaskWorldTask` returns its view. Null when the task does not exist.
 */
export async function readTaskWorldTaskSnapshot(
  projectRoot: string,
  taskIdInput: string,
  checkWorkspace = false,
  options: TaskWorldExecutionReadOptions = {},
): Promise<TaskWorldTaskSnapshot | null> {
  const taskId = TaskWorldTaskIdSchema.parse(taskIdInput)
  const stored = await (await openTaskWorldTaskStore(projectRoot, taskId)).inspect()
  if (stored === null) return null
  if (stored.created === null)
    return snapshot(projectRoot, stored.intent, null, null, "unavailable", options)
  return snapshot(
    projectRoot,
    stored.intent,
    stored.created,
    stored.fileReview,
    checkWorkspace ? inspectWorkspace(stored.intent, stored.created) : "not_checked",
    options,
  )
}

/** Operator-only selected-file roster, read from the sealed task rather than the source repo. */
export async function readTaskWorldFileManifest(
  projectRoot: string,
  taskIdInput: string,
): Promise<TaskWorldTaskFileManifest | null> {
  const taskId = TaskWorldTaskIdSchema.parse(taskIdInput)
  const stored = await (await openTaskWorldTaskStore(projectRoot, taskId)).inspect()
  if (stored === null) return null
  if (stored.created === null) throw new TaskWorldTaskError("preparation_incomplete", taskId)
  if (inspectWorkspace(stored.intent, stored.created) !== "matches_record")
    throw new TaskWorldTaskError("workspace_not_ready", taskId)
  return createTaskWorldTaskFileManifest(stored.intent, stored.created)
}

const FileReviewRequestSchema = z
  .object({
    project_root: z.string().min(1),
    task_id: TaskWorldTaskIdSchema,
    manifest_digest: Digest,
    decision: z.enum(["acceptable", "hold"]),
    reviewer_label: z.string().trim().min(1).max(200),
    reason: z.string().trim().min(1).max(2_000),
  })
  .strict()

/** Stores one caller-declared decision; this never proves reviewer identity or grants execution. */
export async function recordTaskWorldFileReview(input: unknown): Promise<TaskWorldTaskView> {
  const request = FileReviewRequestSchema.parse(input)
  const store = await openTaskWorldTaskStore(request.project_root, request.task_id)
  const stored = await store.inspect()
  if (stored === null || stored.created === null)
    throw new TaskWorldTaskError("preparation_incomplete", request.task_id)
  const manifest = createTaskWorldTaskFileManifest(stored.intent, stored.created)
  if (manifest.content_digest !== request.manifest_digest)
    throw new TaskWorldTaskError("manifest_mismatch", request.task_id)
  if (inspectWorkspace(stored.intent, stored.created) !== "matches_record")
    throw new TaskWorldTaskError("workspace_not_ready", request.task_id)
  const review = sealTaskWorldTaskFileReview({
    schema: "goppi.task_world_task_file_review.v1",
    task_id: request.task_id,
    created_digest: stored.created.content_digest,
    manifest_digest: manifest.content_digest,
    decision: request.decision,
    reviewer_label: request.reviewer_label,
    reason: request.reason,
    provenance: "operator_declared_unverified",
  })
  if (stored.fileReview !== null && stored.fileReview.content_digest !== review.content_digest)
    throw new TaskWorldTaskError("review_conflict", request.task_id)
  try {
    await store.publishFileReview(review)
  } catch (cause) {
    const latest = await store.inspect()
    if (latest?.fileReview && latest.fileReview.content_digest !== review.content_digest)
      throw new TaskWorldTaskError("review_conflict", request.task_id)
    throw cause
  }
  return (
    await snapshot(
      request.project_root,
      stored.intent,
      stored.created,
      review,
      inspectWorkspace(stored.intent, stored.created),
    )
  ).view
}

export async function listTaskWorldTasks(
  projectRoot: string,
  options: Readonly<{ limit?: number; cursor?: string }> = {},
): Promise<TaskWorldTaskList> {
  const page = await listTaskWorldTaskIds(projectRoot, options)
  return sealTaskWorldTaskList({
    schema: "goppi.task_world_task_list.v1",
    task_ids: page.ids,
    count: page.ids.length,
    next_cursor: page.next_cursor,
    source: "project_local",
  })
}

function inspectWorkspace(
  intent: TaskWorldTaskIntent,
  created: TaskWorldTaskCreated,
): TaskWorldTaskView["workspace_integrity"] {
  try {
    const observed = scanTaskWorldWorkspace(intent.workspace_path)
    const expected = intent.selected_files.map(({ path, mode, sha256, size_bytes }) => ({
      path,
      mode,
      sha256,
      size_bytes,
    }))
    if (canonicalJson(observed.files) !== canonicalJson(expected)) return "changed"
    const git = findTrustedGitExecutable()
    if (git === undefined) return "unavailable"
    const inspection = inspectTaskWorldWorkspaceGit(
      git,
      intent.workspace_path,
      taskWorldObjectFormat(intent.source_base_tree_oid),
      (repository) => {
        if (
          repository.headTree() !== created.workspace.derived_tree_oid ||
          repository.configReferencesSource() ||
          repository.commitCount() !== "1" ||
          repository.unreachableObjects() !== "" ||
          repository.hasCommit(intent.reference_fix_commit)
        )
          return "changed"
        verifyTaskWorldIndexedBlobs(repository, intent.selected_files)
        return "matches_record"
      },
    )
    return inspection.borrowsObjects ? "changed" : inspection.value
  } catch {
    return "unavailable"
  }
}

async function snapshot(
  projectRoot: string,
  intent: TaskWorldTaskIntent,
  created: TaskWorldTaskCreated | null,
  fileReview: TaskWorldTaskFileReview | null,
  integrity: TaskWorldTaskView["workspace_integrity"],
  options: TaskWorldExecutionReadOptions = {},
): Promise<TaskWorldTaskSnapshot> {
  // The attempt's acceptance record is checked against the calibrations the status just verified.
  const { status: acceptance, calibrations } = await readTaskWorldAcceptanceState(
    projectRoot,
    intent.task_id,
  )
  const {
    state: execution,
    journal,
    dockerRead,
  } = await readTaskWorldExecutionAttemptJournal(projectRoot, intent.task_id, Date.now(), {
    ...options,
    calibrations,
  })
  const state = created === null ? "preparation_incomplete" : "workspace_ready"
  const contentReview: TaskWorldTaskView["content_review"] =
    fileReview === null
      ? "not_recorded"
      : fileReview.decision === "hold"
        ? "declared_hold"
        : integrity === "matches_record"
          ? "declared_acceptable_current"
          : integrity === "not_checked"
            ? "declared_acceptable_unchecked"
            : "declared_stale"
  const missing: TaskWorldTaskView["missing"][number][] = ["independent_acceptance"]
  if (execution.gate === "not_prepared" || execution.gate === "execution_evidence_invalid")
    missing.push("execution_policy")
  if (contentReview !== "declared_acceptable_current") missing.unshift("content_review")
  if (integrity !== "matches_record") missing.push("workspace_integrity")
  const view = sealTaskWorldTaskView({
    schema: "goppi.task_world_task_view.v1",
    task_id: intent.task_id,
    state,
    problem: intent.problem,
    action: intent.action,
    expected: intent.expected,
    source_base_commit: intent.source_base_commit,
    source_base_tree_oid: intent.source_base_tree_oid,
    derived_tree_oid: created?.workspace.derived_tree_oid ?? null,
    selected_file_count: intent.selected_files.length,
    workspace_path: created?.workspace.workspace_path ?? intent.workspace_path,
    scope_digest: intent.scope_digest,
    workspace_integrity: integrity,
    content_review: contentReview,
    file_review_provenance: fileReview === null ? "not_recorded" : "operator_declared_unverified",
    independent_acceptance: acceptance.status,
    acceptance_test_count: acceptance.test_count,
    execution_gate: execution.gate,
    ...(execution.gateway_cleanup_unconfirmed ? { gateway_cleanup_unconfirmed: true } : {}),
    attempt_outcome: execution.outcome,
    policy_attempt: execution.policy_attempt,
    candidate_access: "not_authorized",
    agent_execution: execution.agent_execution,
    model_execution: execution.model_execution,
    patch_receipt: execution.patch_receipt,
    acceptance_run: execution.acceptance_run,
    readiness: "blocked",
    missing,
    next_action: taskNextAction({ created, integrity, contentReview, acceptance, execution }),
  })
  return { view, execution, journal, ...(dockerRead === undefined ? {} : { dockerRead }) }
}

/** In priority order: a partial workspace, then a claimed or journaled attempt, then preparation. */
function taskNextAction(
  input: Readonly<{
    created: TaskWorldTaskCreated | null
    integrity: TaskWorldTaskView["workspace_integrity"]
    contentReview: TaskWorldTaskView["content_review"]
    acceptance: TaskWorldAcceptanceTaskStatus
    execution: TaskWorldExecutionAttemptState
  }>,
): TaskWorldTaskView["next_action"] {
  if (input.created === null) return "inspect_partial_workspace"
  const executionAction = executionNextAction(input.execution)
  // A task workspace known to differ from its record blocks sealing until it is repaired; a sealed
  // patch is evaluated from the task's base blobs and never reads the task workspace.
  if (
    executionAction === "evaluate_attempt" &&
    input.execution.patch_receipt === "not_sealed" &&
    input.integrity !== "matches_record" &&
    input.integrity !== "not_checked"
  )
    return "repair_workspace"
  if (executionAction !== null) return executionAction
  if (input.acceptance.status === "calibration_repair_required") return "repair_evidence"
  if (input.integrity === "not_checked") return "check_task"
  if (input.integrity !== "matches_record") return "repair_workspace"
  if (input.contentReview === "declared_hold") return "revise_task"
  if (input.contentReview === "declared_acceptable_current")
    return acceptanceNextAction(input.acceptance, input.execution)
  return "review_files"
}

/** A started, claimed or unverifiable attempt outranks preparation: recovery stops spending first. */
function executionNextAction(
  execution: TaskWorldExecutionAttemptState,
): TaskWorldTaskView["next_action"] | null {
  if (execution.gateway_cleanup_unconfirmed) return "create_new_task"
  switch (execution.gate) {
    case "execution_evidence_invalid":
      return "preserve_evidence"
    case "attempt_recovery_needed":
      return "recover_attempt"
    case "attempt_owner_other_host":
      return "recover_on_owner_host"
    case "attempt_in_progress":
      return "wait_for_attempt"
    // No journal shows whether a run is still preparing or died before reserving: a person decides.
    case "grant_claimed_not_started":
      return "resolve_unstarted_claim"
    // The host consumed the grant but the project never recorded the claim: nothing may run.
    case "grant_consumed_claim_unrecorded":
      return "preserve_evidence"
    // A sealable or unrecorded sealed patch is evaluated next; a concluded one is inspected.
    case "attempt_recorded":
      return taskWorldAttemptEvaluationNextAction(execution) ?? "inspect_attempt_result"
    // No grant can claim an attempt pinned to a grant that has expired.
    case "policy_prepared":
      return execution.policy_attempt === "recorded_grant_expired" ||
        execution.policy_attempt === "model_retired"
        ? "create_new_task"
        : null
    case "not_prepared":
      return null
  }
}

const NO_POLICY_COMMAND =
  "Submit a locally prepared external patch without a model key using goppi task submit, or prepare an optional direct live attempt with goppi task policy (see goppi task --help)."
const NO_RUN_COMMAND =
  "For a live policy, goppi task run starts it with its sealed grant file; a fixture policy's rehearsal exists only in the application API used by tests, and MCP starts nothing."
const UNFINISHED =
  "the attempt journal is unfinished (no receipt, a pending cleanup, or a delta not yet derived)"
const PROFILE_RETIRED =
  "A test under the retired profile decides it: that profile's test shares a process with the candidate's code, so none of its tests is reviewed, sealed, calibrated or started again and a journaled run is only resumed; a new task with a new test replaces this one."

/**
 * The task view in one line, shared by every CLI view and by the task result text that the CLI
 * and MCP print: its gates, the execution gate and the next action, from Goppi values only.
 */
export function describeTaskWorldTaskView(view: TaskWorldTaskView, project: string): string {
  return `Task ${printableText(view.task_id)}: ${view.state}; workspace ${view.workspace_integrity}. File review: ${view.content_review} (${view.file_review_provenance}). ${view.file_review_provenance === "not_recorded" ? "No review is recorded." : "This is a caller declaration; reviewer identity and content safety are unverified."} Acceptance: ${view.independent_acceptance} (${view.acceptance_test_count} test IDs).${view.independent_acceptance === "profile_retired" ? ` ${PROFILE_RETIRED}` : ""} ${describeTaskWorldExecution(view, project)} Readiness: ${view.readiness}; candidate access is ${view.candidate_access}. Missing: ${view.missing.join(", ")}. Next: ${view.next_action}. Use goppi task test result for any observed control details.`
}

/** A malformed ID a sentence shows is cut to this many characters before it is escaped. */
const SHOWN_ID_CHARS = 64

/**
 * A task ID as a sentence shows it: a well-formed ID as it is, and any other input as an escaped
 * JSON string of at most 64 escaped characters with its full length, so no input reaches a terminal
 * or a reader as controls, bidi or line breaks, or makes a sentence longer than a headline. The cut
 * counts escapes, which take up to six characters each, and never splits a character.
 */
export function displayTaskWorldTaskId(taskId: string): string {
  if (TaskWorldTaskIdSchema.safeParse(taskId).success) return taskId
  const whole = printableJsonString(taskId)
  if (whole.length <= SHOWN_ID_CHARS + 2) return whole
  let shown = ""
  for (const character of taskId) {
    if (printableJsonString(shown + character).length > SHOWN_ID_CHARS + 2) break
    shown += character
  }
  return `${printableJsonString(shown)}… (${taskId.length} characters)`
}

/**
 * The one text for a task that cannot be read, which the CLI prints on standard error and the
 * agent result of a lookup carries as its summary: the result's status, code and next action as
 * tokens first. A malformed ID names no stored task, so it is not found.
 */
export function describeTaskWorldTaskLookupFailure(
  taskId: string,
  failure: "not_found" | "read_failed",
): string {
  const task = displayTaskWorldTaskId(taskId)
  return failure === "not_found"
    ? `status=not_found code=task_not_found next_action=list_tasks. No task ${task} in this project; goppi task list or MCP goppi_list_tasks lists the stored task IDs.`
    : `status=unavailable code=task_read_failed next_action=preserve_evidence. Could not read task ${task}: its stored records could not be read or verified. Preserve the project directory for diagnosis.`
}

/**
 * One page of task IDs as `goppi task list --human` prints it; its first line is the headline the
 * agent result envelope carries. A next page names the command that continues it.
 */
export function describeTaskWorldTaskList(
  list: TaskWorldTaskList,
  project: string,
  limit: number,
): string {
  return `Tasks in this page (${list.count}):${list.count === 0 ? " none" : `\n${list.task_ids.map((id) => `  ${id}`).join("\n")}`}${list.next_cursor === null ? "" : `\nNext page: goppi task list --project ${shellSingleQuote(project)} --cursor ${shellSingleQuote(list.next_cursor)} --limit ${limit}`}`
}

/** The text for a task list that cannot be read or verified. */
export function describeTaskWorldTaskListFailure(): string {
  return "Could not list tasks. Preserve the project directory for diagnosis."
}

/** The command that seals and evaluates the task's attempt; the evaluator chooses its root. */
export function taskWorldEvaluateCommand(taskId: string, project: string): string {
  return `goppi task evaluate --project ${shellSingleQuote(project)} --task ${printableText(taskId)} --workspace-root <evaluator-only-directory>`
}

/** The command that prints the task's result read model without starting anything. */
export function taskWorldResultCommand(taskId: string, project: string): string {
  return `goppi task result --project ${shellSingleQuote(project)} --task ${printableText(taskId)}`
}

/** One human sentence about the execution gate, shared by the CLI and MCP projections. */
export function describeTaskWorldExecution(view: TaskWorldTaskView, project: string): string {
  const gate = `Execution gate ${view.execution_gate}${view.attempt_outcome === null ? "" : ` (${view.attempt_outcome})`}`
  if (view.gateway_cleanup_unconfirmed)
    return `${gate}. Goppi could not confirm whether a gateway container holding the API key remains. To check again, run goppi task recover --project ${shellSingleQuote(project)} --task ${view.task_id} on the host that started this attempt. You can create a new task.`
  switch (view.execution_gate) {
    case "not_prepared":
      return `${gate}: no execution policy is stored, so no attempt can start. ${NO_POLICY_COMMAND}`
    case "execution_evidence_invalid":
      return `${gate}: the stored execution policy, grant, claim or Docker journal could not be verified against this task and this build, so nothing can start from it and the attempt's state is unknown. Preserve the project directory for diagnosis.`
    case "policy_prepared":
      if (view.policy_attempt === "model_retired")
        return `${gate}: this stored live policy uses a retired provider and cannot start another attempt. Preserve its evidence; create a new task for a new policy.`
      if (view.policy_attempt === "recorded_grant_expired")
        return `${gate}: a grant was recorded for the policy's single attempt without a claim and has expired, so no grant can claim this attempt; only a new task can try again.`
      if (view.policy_attempt === "decided_on_policy_host")
        return `${gate}: the project records no claim, but only the host authorization records of the account, host and host key that sealed the live policy can show whether its single attempt is still available, and none of them is read here. Check it and run it only there, where goppi task run refuses a consumed grant while those records survive; MCP starts nothing.`
      return `${gate}: ${view.policy_attempt === "available_to_recorded_grant" ? "a grant is recorded without a claim, so only that grant can claim the policy's single attempt, and only until it expires" : "the policy admits one fresh attempt, still available"}. ${NO_RUN_COMMAND}`
    case "grant_claimed_not_started":
      return `${gate}: the claim consumed the policy's single attempt, but no Docker attempt is recorded. Unless a run is still preparing it, the attempt can never start: a person must decide, and only a new task can try again.`
    case "grant_consumed_claim_unrecorded":
      return `${gate}: this account's host authorization records consumed the live policy's single attempt, but the project holds no claim, so no dispatch is recorded and none can follow. Treat the grant as consumed and never reuse it; preserve the project and the host state for diagnosis, and only a new task can try again.`
    case "attempt_in_progress":
      return `${gate}: ${UNFINISHED}, and a process with the owner PID recorded on this host still exists. It may still be running or finishing its record and cleanup, so do not recover it now.`
    case "attempt_owner_other_host":
      return `${gate}: ${UNFINISHED}, and its owner was recorded on another host, whose processes this host cannot observe. Recover it on that host; recovery here refuses.`
    case "attempt_recovery_needed":
      return `${gate}: ${UNFINISHED}, its owner was recorded on this host, and no process with the recorded owner PID exists. Run goppi task recover --project ${shellSingleQuote(project)} --task ${view.task_id}; recovery stops and records the attempt and never restarts it.`
    case "attempt_recorded":
      return `${gate}: the policy's single attempt is consumed. ${describeTaskWorldAttemptLimits(view, project)} ${taskWorldResultCommand(view.task_id, project)} and MCP goppi_get_task show its evidence and verdict without starting anything.`
  }
}

/**
 * What a journaled attempt establishes and does not, in the view and the recovery projections:
 * the delta stays unattributed, and an accept is local, unverified and grants no merge.
 */
export function describeTaskWorldAttemptLimits(
  attempt: Pick<
    TaskWorldTaskView,
    "task_id" | "execution_gate" | "model_execution" | "patch_receipt" | "acceptance_run"
  >,
  project: string,
): string {
  const limits = `Any delta is unattributed. ${describeTaskWorldAttemptEvaluation(attempt, project)}`
  return attempt.model_execution === "not_performed_fixture_provider"
    ? `Fixture provider: no model was called. ${limits}`
    : limits
}

function describeTaskWorldAttemptEvaluation(
  attempt: Pick<
    TaskWorldTaskView,
    "task_id" | "execution_gate" | "patch_receipt" | "acceptance_run"
  >,
  project: string,
): string {
  const evaluate = `${taskWorldEvaluateCommand(attempt.task_id, project)} does it in local Docker without a model, a provider or a grant; MCP cannot evaluate in this build.`
  switch (attempt.patch_receipt) {
    case "not_applicable":
      return "No concluded attempt has a patch to seal."
    case "not_eligible":
      return "Its delta cannot be sealed: either the attempt did not complete with exit 0 and a removed cleanup, with a delta inside the allowed paths and the seal's size cap derived from an unchanged workspace, or its stopped copy, `.git` placeholder or Pi controls changed afterwards and that refusal is recorded. No acceptance test runs for it."
    case "not_sealed":
      return `Its delta is eligible: while its attempt copy, its Pi controls and the task workspace stay unchanged it can be sealed and, unless its test is under the retired profile, run once against the sealed acceptance test. ${evaluate}`
    case "unknown":
      return attempt.execution_gate === "execution_evidence_invalid"
        ? "Its execution evidence could not be verified, so its patch and acceptance state are unknown."
        : "Its patch seal, its sealing refusal, its acceptance record or the claim they bind could not be verified, so its patch and acceptance state are unknown. Preserve the project directory for diagnosis."
    case "sealed":
      switch (attempt.acceptance_run) {
        case "not_run":
        case "not_applicable":
          return `Its patch is sealed; no acceptance test run with an observed start has concluded (a run whose start Docker did not observe is retried, at most three runs in all). ${evaluate}`
        case "in_progress":
          return `Its patch is sealed and an acceptance test run is journaled without a record. Evaluating again resumes that run without rerunning a started test: for a concluded exercise it runs or retries the judge (at most three tries) and records the verdict; an unfinished run stays in progress while a process with its owner's PID exists on this host, is recovered and recorded once no such process exists, and never finishes on this host when its owner was recorded on another host. ${evaluate}`
        case "observed_accept_local_unverified":
          return "Its sealed patch was accepted by the sealed acceptance test in a local run. This is unverified: the candidate's code can steer what the test observes, and under the retired profile it shared the test's process and could forge or disable the verdict; the accept grants no merge authority."
        case "observed_reject":
          return "Its sealed patch was rejected by the sealed acceptance test in a local run."
        case "apply_failed":
          return "Its sealed patch left no file to test, so the acceptance test did not run."
        case "unknown":
          return "Its patch is sealed, but the acceptance test established no verdict (a run that ended without its output or without an observation for its judge, or no observed start in three start attempts), or its record could not be verified."
      }
  }
}

function acceptanceNextAction(
  acceptance: TaskWorldAcceptanceTaskStatus,
  execution: TaskWorldExecutionAttemptState,
): TaskWorldTaskView["next_action"] {
  switch (acceptance.status) {
    case "not_authored":
      return "prepare_independent_acceptance"
    case "creation_incomplete":
      return "retry_test_create"
    case "candidate_unreviewed":
      return "review_test"
    case "review_held":
      return "create_new_test"
    case "reviewed_unsealed":
      return "seal_test"
    case "sealed_uncalibrated":
      return "calibrate_test"
    case "multiple_seals":
      return "resolve_multiple_seals"
    case "limit_exceeded":
      return "inspect_test_limit"
    case "calibration_pending":
      return "retry_calibration"
    case "calibration_repair_required":
      return "repair_evidence"
    // As goppi task test result says: review the local matrix; no command prepares a policy yet.
    case "controls_match_local_unverified":
      return execution.gate === "not_prepared"
        ? "review_calibration"
        : execution.policy_attempt === "decided_on_policy_host"
          ? "run_on_policy_host"
          : "run_attempt"
    case "controls_failed":
      return "create_new_test"
    case "calibration_unknown":
      return "inspect_calibration"
    case "profile_retired":
      return "create_new_task"
  }
}

function canonicalDirectory(path: string): string {
  if (!isAbsolute(path) || resolve(path) !== path) throw new TaskWorldTaskError("roots_invalid")
  try {
    const stats = lstatSync(path)
    if (!stats.isDirectory() || stats.isSymbolicLink()) throw new TypeError()
    return realpathSync(path)
  } catch {
    throw new TaskWorldTaskError("roots_invalid")
  }
}

function overlaps(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right}${sep}`) || right.startsWith(`${left}${sep}`)
}

function knownCode(cause: unknown): string | undefined {
  if (typeof cause !== "object" || cause === null) return undefined
  const code = Reflect.get(cause, "code")
  return typeof code === "string" && /^[A-Za-z][A-Za-z0-9_]{0,127}$/u.test(code) ? code : undefined
}
