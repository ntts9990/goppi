import { randomBytes } from "node:crypto"
import { sep } from "node:path"

import { z } from "zod"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { RelativeProjectPathSchema } from "../../contracts/relative-project-path.js"
import {
  TaskWorldTestIdSchema,
  taskWorldAcceptanceProfileRetired,
} from "../../contracts/task-world-acceptance.js"
import {
  sealTaskWorldExternalPatchSeal,
  type TaskWorldExternalPatchSeal,
  taskWorldAttemptRawSha256,
  taskWorldPatchTooLarge,
} from "../../contracts/task-world-attempt-evaluation.js"
import {
  TASK_WORLD_RESULT_PATH_LIMIT,
  taskWorldExecutionWriteRosterRefusal,
} from "../../contracts/task-world-execution.js"
import {
  sealTaskWorldExternalSubmission,
  TaskWorldExternalProducerLabelSchema,
  type TaskWorldExternalSubmission,
} from "../../contracts/task-world-external-submission.js"
import { isHeldTaskWorldPath, isSupportedTaskWorldPath } from "../../contracts/task-world-path.js"
import { TaskWorldTaskIdSchema } from "../../contracts/task-world-task.js"
import { printableJson, printableText } from "../../project/display-text.js"
import { ProjectError } from "../../project/errors.js"
import { taskWorldBaseInventoryDigest } from "../../runtime/docker-contracts.js"
import { openTaskWorldAcceptanceStore } from "../../runtime/task-world-acceptance-store.js"
import {
  isTaskWorldExecutionPolicyConflict,
  openTaskWorldExecutionStore,
} from "../../runtime/task-world-execution-store.js"
import {
  canonicalizeTaskWorldWorkspacePath,
  readTaskWorldWorkspaceFile,
  scanTaskWorldWorkspace,
  TaskWorldWorkspaceReadError,
} from "../../runtime/task-world-workspace-reader.js"
import { readTaskWorldExecutionPolicyBasis } from "./execution-policy.js"
import { taskWorldPiBaseFiles } from "./execution-request.js"
import {
  displayTaskWorldTaskId,
  readTaskWorldTask,
  taskWorldEvaluateCommand,
} from "./task-service.js"

const SubmitRequestSchema = z
  .object({
    project_root: z.string().min(1),
    task_id: TaskWorldTaskIdSchema,
    test_id: TaskWorldTestIdSchema,
    workspace_path: z.string().trim().min(1),
    allowed_new_paths: z.array(RelativeProjectPathSchema).max(100).default([]),
    producer_label: TaskWorldExternalProducerLabelSchema.default("unspecified"),
  })
  .strict()

export type TaskWorldExternalSubmissionRefusal =
  | "submission_input_invalid"
  | "task_not_found"
  | "task_not_ready"
  | "acceptance_not_ready"
  | "test_profile_retired"
  | "submission_conflict"
  | "execution_evidence_invalid"
  | "submission_workspace_invalid"
  | "submission_workspace_unreadable"
  | "submission_workspace_changed"
  | "scope_violation"
  | "patch_too_large"
  | "task_workspace_changed"

export type TaskWorldExternalSubmissionResult =
  | Readonly<{
      state: "recorded"
      publication: "created" | "existing"
      submission: TaskWorldExternalSubmission
      patch_seal_digest: string
    }>
  | Readonly<{
      state: "refused"
      refusal: TaskWorldExternalSubmissionRefusal
      cause?: string
      scope_violations?: readonly string[]
    }>

export type TaskWorldExternalSubmissionReport = Readonly<{
  status: 0 | 3
  json: string
  text: string
}>

type FileState = Readonly<{
  mode: "100644" | "100755"
  sha256: string
  size_bytes: number
}>

type DiffChange = Readonly<{
  path: string
  operation: "add" | "modify" | "delete"
  before: FileState | null
  after: FileState | null
}>

/**
 * Seals an externally prepared local workspace patch against the task's immutable base files and
 * calibrated acceptance test without invoking any LLM, reading any API key, requiring any grant,
 * or opening any network connection. External producer labels remain operator-declared and
 * unverified, and this command never alters acceptance tests, reviews, or merge authority.
 */
export async function submitTaskWorldExternalPatch(
  input: unknown,
): Promise<TaskWorldExternalSubmissionResult> {
  return submitTaskWorldExternalPatchAttempt(input, 0)
}

async function submitTaskWorldExternalPatchAttempt(
  input: unknown,
  retryCount: number,
): Promise<TaskWorldExternalSubmissionResult> {
  const parsed = SubmitRequestSchema.safeParse(input)
  if (!parsed.success)
    return { state: "refused", refusal: "submission_input_invalid", cause: "schema_invalid" }
  const request = parsed.data
  const projectRoot = request.project_root

  const basis = await readTaskWorldExecutionPolicyBasis(
    projectRoot,
    request.task_id,
    request.test_id,
  )
  if (basis.state === "refused") return { state: "refused", refusal: basis.refusal }

  const acceptance = await (
    await openTaskWorldAcceptanceStore(projectRoot, request.task_id, request.test_id)
  ).inspect()
  if (acceptance.candidate === null || acceptance.seal === null)
    return { state: "refused", refusal: "acceptance_not_ready" }
  if (taskWorldAcceptanceProfileRetired(acceptance.candidate))
    return { state: "refused", refusal: "test_profile_retired" }

  const newPaths = [...request.allowed_new_paths].sort(compareText)
  const rosterRefusal = taskWorldExecutionWriteRosterRefusal({
    allowed_write_paths: basis.fields.allowed_write_paths,
    allowed_new_paths: newPaths,
  })
  if (rosterRefusal !== null)
    return { state: "refused", refusal: "submission_input_invalid", cause: rosterRefusal }
  if (newPaths.some((path) => !isSupportedTaskWorldPath(path) || isHeldTaskWorldPath(path)))
    return { state: "refused", refusal: "submission_input_invalid", cause: "allowed_new_path_held" }

  const store = await openTaskWorldExecutionStore(projectRoot, request.task_id)
  try {
    if ((await store.readPolicyRecord()) !== null)
      return { state: "refused", refusal: "submission_conflict" }
    const live = await store.inspectV2()
    if (live.policy !== null) return { state: "refused", refusal: "submission_conflict" }
  } catch {
    return { state: "refused", refusal: "execution_evidence_invalid" }
  }
  let existing: Awaited<ReturnType<typeof store.inspectExternalSubmission>>
  try {
    existing = await store.inspectExternalSubmissionForRetry()
  } catch {
    return { state: "refused", refusal: "execution_evidence_invalid" }
  }

  let submittedWorkspace: string
  try {
    submittedWorkspace = canonicalizeTaskWorldWorkspacePath(request.workspace_path)
  } catch (cause) {
    return {
      state: "refused",
      refusal: "submission_workspace_invalid",
      cause: cause instanceof TaskWorldWorkspaceReadError ? cause.code : "workspace_invalid",
    }
  }
  const protectedRoots = [projectRoot, basis.intent.repository_path, basis.intent.workspace_path]
  if (protectedRoots.some((root) => pathsOverlap(submittedWorkspace, root))) {
    return {
      state: "refused",
      refusal: "submission_workspace_invalid",
      cause: "workspace_overlaps_task_evidence",
    }
  }

  let observed: ReturnType<typeof scanTaskWorldWorkspace>
  try {
    observed = scanTaskWorldWorkspace(submittedWorkspace)
  } catch (cause) {
    if (cause instanceof TaskWorldWorkspaceReadError) {
      return {
        state: "refused",
        refusal:
          cause.failure === "refused"
            ? "submission_workspace_invalid"
            : "submission_workspace_unreadable",
        cause: cause.code,
      }
    }
    return { state: "refused", refusal: "submission_workspace_unreadable" }
  }

  const baseFiles = taskWorldPiBaseFiles(basis.intent)
  const baseInventoryDigest = taskWorldBaseInventoryDigest(baseFiles)
  const diff = computeDiff(baseFiles, observed.files)
  if (diff.length > TASK_WORLD_RESULT_PATH_LIMIT) {
    return { state: "refused", refusal: "patch_too_large" }
  }

  const allowedWrite = new Set(basis.fields.allowed_write_paths)
  const allowedNew = new Set(newPaths)
  const scopeViolations = diff
    .filter((change) =>
      change.operation === "add" ? !allowedNew.has(change.path) : !allowedWrite.has(change.path),
    )
    .map((change) => change.path)
  if (scopeViolations.length > 0) {
    return {
      state: "refused",
      refusal: "scope_violation",
      scope_violations: scopeViolations,
    }
  }
  if (taskWorldPatchTooLarge(diff)) {
    return { state: "refused", refusal: "patch_too_large" }
  }

  const sealedChanges: TaskWorldExternalPatchSeal["changes"][number][] = []
  try {
    for (const change of diff) {
      if (change.after === null) {
        sealedChanges.push({ ...change, after_base64: null })
        continue
      }
      const bytes = readTaskWorldWorkspaceFile(submittedWorkspace, change.path)
      if (
        bytes.length !== change.after.size_bytes ||
        taskWorldAttemptRawSha256(bytes) !== change.after.sha256
      ) {
        return { state: "refused", refusal: "submission_workspace_changed" }
      }
      sealedChanges.push({ ...change, after_base64: bytes.toString("base64") })
    }
  } catch (cause) {
    if (cause instanceof TaskWorldWorkspaceReadError && cause.failure === "refused") {
      return { state: "refused", refusal: "submission_workspace_changed", cause: cause.code }
    }
    return { state: "refused", refusal: "submission_workspace_unreadable" }
  }

  const currentTask = await readTaskWorldTask(projectRoot, request.task_id, true).catch(() => null)
  if (currentTask?.workspace_integrity !== "matches_record") {
    return { state: "refused", refusal: "task_workspace_changed" }
  }

  const attemptId =
    existing.submission?.attempt_id ??
    existing.seal?.attempt_id ??
    `sub-${randomBytes(16).toString("hex")}`
  const submission = sealTaskWorldExternalSubmission({
    schema: "goppi.task_world_external_submission.v1",
    ...basis.fields,
    attempt_id: attemptId,
    allowed_new_paths: newPaths,
    base_inventory_digest: baseInventoryDigest,
    delta_status:
      sealedChanges.length === 0 ? "no_changes_observed" : "unattributed_workspace_delta",
    changed_paths: sealedChanges.map((change) => change.path),
    producer: "external_local_submission",
    producer_label: request.producer_label,
    attribution: "unattributed",
    producer_authenticity: "operator_declared_unverified",
    independent_acceptance: "local_controls_unverified",
    merge_authority: "none",
  })
  const seal = sealTaskWorldExternalPatchSeal({
    schema: "goppi.task_world_patch_seal.v3",
    task_id: request.task_id,
    attempt_id: attemptId,
    submission_digest: submission.content_digest,
    base_inventory_digest: baseInventoryDigest,
    changes: sealedChanges,
    task_workspace: "matches_record",
    producer: "external_local_submission",
    producer_label: request.producer_label,
    attribution: "unattributed",
    writer_exclusivity: "same_user_not_excluded",
    producer_authenticity: "operator_declared_unverified",
  })

  if (existing.submission !== null) {
    if (
      existing.submission.content_digest === submission.content_digest &&
      existing.seal?.content_digest === seal.content_digest
    ) {
      return {
        state: "recorded",
        publication: "existing",
        submission: existing.submission,
        patch_seal_digest: existing.seal.content_digest,
      }
    }
    return { state: "refused", refusal: "submission_conflict" }
  }
  if (existing.seal !== null && existing.seal.content_digest !== seal.content_digest)
    return { state: "refused", refusal: "submission_conflict" }

  try {
    const publication = await store.publishExternalSubmission(submission, seal)
    return {
      state: "recorded",
      publication,
      submission,
      patch_seal_digest: seal.content_digest,
    }
  } catch (cause) {
    if (isTaskWorldExecutionPolicyConflict(cause))
      return { state: "refused", refusal: "submission_conflict" }
    if (cause instanceof ProjectError && cause.code === "IMMUTABLE_CONFLICT")
      return retryCount === 0
        ? submitTaskWorldExternalPatchAttempt(input, 1)
        : { state: "refused", refusal: "submission_conflict" }
    throw cause
  }
}

export function taskWorldExternalSubmissionReport(
  result: TaskWorldExternalSubmissionResult,
  taskId: string,
  projectRoot: string,
): TaskWorldExternalSubmissionReport {
  if (result.state === "recorded") {
    const { submission } = result
    return {
      status: 0,
      json: printableJson({
        state: "recorded",
        publication: result.publication,
        task_id: submission.task_id,
        attempt_id: submission.attempt_id,
        test_id: submission.test_id,
        submission_digest: submission.content_digest,
        patch_seal_digest: result.patch_seal_digest,
        delta_status: submission.delta_status,
        changed_paths: submission.changed_paths,
        producer: submission.producer,
        producer_label: submission.producer_label,
        producer_authenticity: submission.producer_authenticity,
        attribution: submission.attribution,
        model_execution: "not_performed_external_submission",
        acceptance_authority: submission.independent_acceptance,
        merge_authority: submission.merge_authority,
        next_action: "evaluate_attempt",
      }),
      text: [
        `External local patch ${result.publication === "created" ? "sealed" : "already sealed"} for task ${displayTaskWorldTaskId(submission.task_id)}.`,
        `Submission: ${submission.attempt_id} (producer ${printableText(submission.producer_label)}, ${submission.producer_authenticity}, ${submission.attribution}; no model called, no API key read).`,
        `Delta: ${submission.delta_status} (${submission.changed_paths.length} changed path${submission.changed_paths.length === 1 ? "" : "s"}). Patch seal: ${result.patch_seal_digest}.`,
        "Limits: producer identity and origin are unverified; sealing does not run the acceptance test or authorize merge (merge_authorized=false).",
        `Next: evaluate_attempt. Run ${taskWorldEvaluateCommand(submission.task_id, projectRoot)} to execute the calibrated acceptance test without a model or network.`,
      ].join("\n"),
    }
  }
  const next = refusalNextAction(result.refusal)
  return {
    status: 3,
    json: printableJson({
      error: {
        code: result.refusal,
        task_id: taskId,
        ...(result.cause === undefined ? {} : { cause: result.cause }),
        ...(result.scope_violations === undefined
          ? {}
          : { scope_violations: result.scope_violations }),
        next_action: next,
      },
    }),
    text: [refusalText(result, taskId), `Next: ${next}.`].join("\n"),
  }
}

export function taskWorldExternalSubmissionFailureReport(
  taskId: string,
): TaskWorldExternalSubmissionReport {
  return {
    status: 3,
    json: printableJson({
      error: {
        code: "task_submit_failed",
        task_id: taskId,
        next_action: "preserve_evidence",
      },
    }),
    text: `Could not seal external local patch for task ${displayTaskWorldTaskId(taskId)}: task_submit_failed. Preserve the project evidence.`,
  }
}

function refusalNextAction(refusal: TaskWorldExternalSubmissionRefusal): string {
  switch (refusal) {
    case "task_not_found":
      return "list_tasks"
    case "task_not_ready":
    case "task_workspace_changed":
      return "check_task"
    case "acceptance_not_ready":
      return "complete_acceptance"
    case "test_profile_retired":
    case "submission_conflict":
      return "create_new_task"
    case "execution_evidence_invalid":
      return "preserve_evidence"
    case "submission_input_invalid":
    case "submission_workspace_invalid":
    case "submission_workspace_unreadable":
    case "submission_workspace_changed":
    case "scope_violation":
    case "patch_too_large":
      return "fix_submission"
  }
}

function refusalText(
  result: Extract<TaskWorldExternalSubmissionResult, { state: "refused" }>,
  taskId: string,
): string {
  const task = `task ${displayTaskWorldTaskId(taskId)}`
  const cause = result.cause === undefined ? "" : ` (${printableText(result.cause)})`
  switch (result.refusal) {
    case "submission_input_invalid":
      return `Refused: submission arguments are invalid${cause}.`
    case "task_not_found":
      return `Refused: ${task} was not found.`
    case "task_not_ready":
      return `Refused: ${task} is not ready (workspace integrity or file review is incomplete).`
    case "acceptance_not_ready":
      return `Refused: ${task} has no calibrated sealed acceptance test matching that test ID.`
    case "test_profile_retired":
      return `Refused: the sealed test of ${task} uses a retired profile; create a new task with an isolated-judge test.`
    case "submission_conflict":
      return `Refused: ${task} already has an execution policy or a different external submission; create a new task for another attempt.`
    case "execution_evidence_invalid":
      return `Refused: stored execution records of ${task} could not be verified.`
    case "submission_workspace_invalid":
      return `Refused: --workspace is not a valid separate directory${cause}. Pass a real directory apart from the project, source repository, and task workspace without symbolic links or special files.`
    case "submission_workspace_unreadable":
      return `Refused: --workspace could not be read reliably${cause}.`
    case "submission_workspace_changed":
      return `Refused: --workspace changed while its bytes were being sealed${cause}.`
    case "scope_violation":
      return `Refused: submitted workspace modifies paths outside allowed_write_paths and --allowed-new-path (${(result.scope_violations ?? []).map(printableText).join(", ")}).`
    case "patch_too_large":
      return "Refused: submitted patch exceeds the 16 MiB or path count seal cap."
    case "task_workspace_changed":
      return `Refused: the task workspace of ${task} no longer matches its sealed record.`
  }
}

function computeDiff(
  baseFiles: readonly Readonly<{
    path: string
    mode: "100644" | "100755"
    sha256: string
    size_bytes: number
  }>[],
  observedFiles: readonly Readonly<{
    path: string
    mode: "100644" | "100755"
    sha256: string
    size_bytes: number
  }>[],
): DiffChange[] {
  const base = new Map(
    baseFiles.map(({ path, mode, sha256, size_bytes }) => [path, { mode, sha256, size_bytes }]),
  )
  const after = new Map(
    observedFiles.map(({ path, mode, sha256, size_bytes }) => [path, { mode, sha256, size_bytes }]),
  )
  const paths = [...new Set([...base.keys(), ...after.keys()])].sort(compareText)
  const changes: DiffChange[] = []
  for (const path of paths) {
    const before = base.get(path) ?? null
    const current = after.get(path) ?? null
    if (before === null && current !== null) {
      changes.push({ path, operation: "add", before: null, after: current })
    } else if (before !== null && current === null) {
      changes.push({ path, operation: "delete", before, after: null })
    } else if (
      before !== null &&
      current !== null &&
      canonicalJson(before) !== canonicalJson(current)
    ) {
      changes.push({ path, operation: "modify", before, after: current })
    }
  }
  return changes
}

function pathsOverlap(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right}${sep}`) || right.startsWith(`${left}${sep}`)
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
