import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { RelativeProjectPathSchema } from "./relative-project-path.js"
import { TaskWorldCandidateWorkspaceReceiptSchema } from "./task-world-candidate-workspace.js"
import { TASK_WORLD_TASK_ID_PATTERN } from "./task-world-id.js"
import { isHeldTaskWorldPath, isSupportedTaskWorldPath } from "./task-world-path.js"

const Digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u)
const GitOid = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u)
export const TaskWorldTaskIdSchema = z.string().regex(TASK_WORLD_TASK_ID_PATTERN)
const SelectedFile = z
  .object({
    path: RelativeProjectPathSchema,
    mode: z.enum(["100644", "100755"]),
    blob_oid: GitOid,
    sha256: Digest,
    size_bytes: z
      .number()
      .int()
      .min(0)
      .max(8 * 1024 * 1024),
  })
  .strict()

const IntentObject = z
  .object({
    schema: z.literal("goppi.task_world_task_intent.v1"),
    task_id: TaskWorldTaskIdSchema,
    repository_path: z.string().min(1).max(4_096),
    reference_fix_commit: GitOid,
    source_base_commit: GitOid,
    source_base_tree_oid: GitOid,
    scope_digest: Digest,
    exposure_digest: Digest,
    selected_files: z.array(SelectedFile).min(1).max(5_000),
    workspace_path: z.string().min(1).max(4_096),
    problem: z.string().min(1).max(20_000),
    action: z.string().min(1).max(20_000),
    expected: z.string().min(1).max(20_000),
    content_digest: Digest,
  })
  .strict()
export const TaskWorldTaskIntentSchema = IntentObject.readonly()
export type TaskWorldTaskIntent = z.infer<typeof TaskWorldTaskIntentSchema>

const CreatedObject = z
  .object({
    schema: z.literal("goppi.task_world_task_created.v1"),
    task_id: TaskWorldTaskIdSchema,
    intent_digest: Digest,
    scope_digest: Digest,
    workspace: TaskWorldCandidateWorkspaceReceiptSchema,
    problem: z.string().min(1).max(20_000),
    action: z.string().min(1).max(20_000),
    expected: z.string().min(1).max(20_000),
    content_review: z.literal("not_recorded"),
    independent_acceptance: z.literal("not_authored"),
    execution_policy: z.literal("not_sealed"),
    candidate_access: z.literal("not_authorized"),
    agent_execution: z.literal("not_started"),
    producer_authenticity: z.literal("project_local_not_established"),
    content_digest: Digest,
  })
  .strict()
export const TaskWorldTaskCreatedSchema = CreatedObject.readonly()
export type TaskWorldTaskCreated = z.infer<typeof TaskWorldTaskCreatedSchema>

const FileManifestObject = z
  .object({
    schema: z.literal("goppi.task_world_task_file_manifest.v1"),
    task_id: TaskWorldTaskIdSchema,
    created_digest: Digest,
    scope_digest: Digest,
    derived_tree_oid: GitOid,
    workspace_path: z.string().min(1).max(4_096),
    files: z.array(SelectedFile).min(1).max(5_000),
    audience: z.literal("operator_only"),
    content_digest: Digest,
  })
  .strict()
export const TaskWorldTaskFileManifestSchema = FileManifestObject.readonly()
export type TaskWorldTaskFileManifest = z.infer<typeof TaskWorldTaskFileManifestSchema>

const FileReviewObject = z
  .object({
    schema: z.literal("goppi.task_world_task_file_review.v1"),
    task_id: TaskWorldTaskIdSchema,
    created_digest: Digest,
    manifest_digest: Digest,
    decision: z.enum(["acceptable", "hold"]),
    reviewer_label: z.string().trim().min(1).max(200),
    reason: z.string().trim().min(1).max(2_000),
    provenance: z.literal("operator_declared_unverified"),
    content_digest: Digest,
  })
  .strict()
export const TaskWorldTaskFileReviewSchema = FileReviewObject.readonly()
export type TaskWorldTaskFileReview = z.infer<typeof TaskWorldTaskFileReviewSchema>

/**
 * Policy, one-use claim and Docker attempt journal, read together; never a patch or test verdict.
 * `execution_evidence_invalid`: those records could not be verified against this task and build.
 * `grant_consumed_claim_unrecorded`: this account's host records consumed a live attempt's grant
 * but the project holds no claim, so the attempt is spent and no dispatch is recorded.
 */
export const TaskWorldExecutionGateSchema = z.enum([
  "not_prepared",
  "execution_evidence_invalid",
  "policy_prepared",
  "grant_claimed_not_started",
  "grant_consumed_claim_unrecorded",
  "attempt_in_progress",
  "attempt_owner_other_host",
  "attempt_recovery_needed",
  "attempt_recorded",
])
export type TaskWorldExecutionGate = z.infer<typeof TaskWorldExecutionGateSchema>
/** Terminal reason of the sealed Docker attempt receipt. */
export const TaskWorldAttemptOutcomeSchema = z.enum([
  "completed",
  "timeout",
  "aborted",
  "output_limit",
  "stdin_error",
  "start_failed",
  "transport_failed",
  "oom",
  "interrupted_before_start",
  "outcome_unknown_after_start",
  "killed_cause_unknown",
])
export type TaskWorldAttemptOutcome = z.infer<typeof TaskWorldAttemptOutcomeSchema>
/**
 * The policy admits one fresh attempt; a claim consumes it even for a fixture rehearsal. A grant
 * recorded without its claim leaves the attempt claimable only by that grant while it is valid,
 * and by no grant once it has expired. `decided_on_policy_host`: nothing in the project spends a
 * live attempt, but only the host records of the account, host and host key that sealed its policy
 * can show whether it is still available, and none of them is read here. `unknown`: the execution
 * evidence could not be verified.
 */
export const TaskWorldPolicyAttemptSchema = z.enum([
  "not_prepared",
  "available",
  "available_to_recorded_grant",
  "recorded_grant_expired",
  "decided_on_policy_host",
  "model_retired",
  "consumed",
  "unknown",
])
export const TaskWorldAgentExecutionSchema = z.enum([
  "not_started",
  "pi_process_unrecorded",
  "pi_process_receipt_only",
  "external_submission_unobserved",
  "unknown",
])
/**
 * `live_provider_dimensions`: a live attempt is journaled; whether the provider was contacted and
 * the model completed are its separately sealed live outcome dimensions, never this field.
 * `not_performed_external_submission`: an external local patch was submitted without invoking any model.
 */
export const TaskWorldModelExecutionSchema = z.enum([
  "not_started",
  "not_performed_fixture_provider",
  "not_performed_external_submission",
  "live_provider_dimensions",
  "unknown",
])
/**
 * Whether the policy attempt's delta is sealed for its acceptance test. `not_eligible`: the
 * attempt concluded without a removed cleanup, a completed exit 0, an unchanged workspace identity
 * and a derived delta inside the allowed paths. `unknown`: the seal, or the execution evidence it
 * binds, could not be verified.
 */
export const TaskWorldPatchReceiptSchema = z.enum([
  "not_applicable",
  "not_eligible",
  "not_sealed",
  "sealed",
  "unknown",
])
export type TaskWorldPatchReceipt = z.infer<typeof TaskWorldPatchReceiptSchema>
/**
 * The sealed acceptance test on the sealed patch. An accept stays a local, unverified observation:
 * the candidate code runs in the test's own process. `unknown`: the run established no verdict,
 * or its record could not be verified.
 */
export const TaskWorldAcceptanceRunSchema = z.enum([
  "not_applicable",
  "not_run",
  "in_progress",
  "observed_accept_local_unverified",
  "observed_reject",
  "apply_failed",
  "unknown",
])
export type TaskWorldAcceptanceRun = z.infer<typeof TaskWorldAcceptanceRunSchema>

/**
 * The patch receipt and acceptance run an execution gate admits: only a recorded attempt is judged
 * eligible or sealed, only a sealed patch has a run, and unverifiable execution or seal evidence
 * leaves both unknown.
 */
export function taskWorldAttemptEvaluationConsistent(
  gate: TaskWorldExecutionGate,
  patchReceipt: TaskWorldPatchReceipt,
  acceptanceRun: TaskWorldAcceptanceRun,
): boolean {
  if (gate === "execution_evidence_invalid" || patchReceipt === "unknown")
    return patchReceipt === "unknown" && acceptanceRun === "unknown"
  if (patchReceipt === "not_applicable")
    return gate !== "attempt_recorded" && acceptanceRun === "not_applicable"
  if (gate !== "attempt_recorded") return false
  return patchReceipt === "sealed"
    ? acceptanceRun !== "not_applicable"
    : acceptanceRun === "not_applicable"
}

/** A sealable patch, or a sealed one whose acceptance run is not recorded, can be evaluated. */
export function taskWorldAttemptEvaluable(
  patchReceipt: TaskWorldPatchReceipt,
  acceptanceRun: TaskWorldAcceptanceRun,
): boolean {
  return (
    patchReceipt === "not_sealed" ||
    (patchReceipt === "sealed" && (acceptanceRun === "not_run" || acceptanceRun === "in_progress"))
  )
}

const ViewObject = z
  .object({
    schema: z.literal("goppi.task_world_task_view.v1"),
    task_id: TaskWorldTaskIdSchema,
    state: z.enum(["preparation_incomplete", "workspace_ready"]),
    problem: z.string().min(1).max(20_000),
    action: z.string().min(1).max(20_000),
    expected: z.string().min(1).max(20_000),
    source_base_commit: GitOid,
    source_base_tree_oid: GitOid,
    derived_tree_oid: GitOid.nullable(),
    selected_file_count: z.number().int().min(1).max(5_000),
    workspace_path: z.string().min(1).max(4_096).nullable(),
    scope_digest: Digest,
    workspace_integrity: z.enum(["not_checked", "matches_record", "changed", "unavailable"]),
    content_review: z.enum([
      "not_recorded",
      "declared_acceptable_unchecked",
      "declared_acceptable_current",
      "declared_hold",
      "declared_stale",
    ]),
    file_review_provenance: z.enum(["not_recorded", "operator_declared_unverified"]),
    independent_acceptance: z.enum([
      "not_authored",
      "creation_incomplete",
      "candidate_unreviewed",
      "review_held",
      "reviewed_unsealed",
      "sealed_uncalibrated",
      "multiple_seals",
      "limit_exceeded",
      "calibration_pending",
      "calibration_repair_required",
      "controls_match_local_unverified",
      "controls_failed",
      "calibration_unknown",
      "profile_retired",
    ]),
    acceptance_test_count: z.number().int().min(0).max(100_000),
    execution_gate: TaskWorldExecutionGateSchema,
    gateway_cleanup_unconfirmed: z.literal(true).optional(),
    attempt_outcome: TaskWorldAttemptOutcomeSchema.nullable(),
    policy_attempt: TaskWorldPolicyAttemptSchema,
    candidate_access: z.literal("not_authorized"),
    agent_execution: TaskWorldAgentExecutionSchema,
    model_execution: TaskWorldModelExecutionSchema,
    patch_receipt: TaskWorldPatchReceiptSchema,
    acceptance_run: TaskWorldAcceptanceRunSchema,
    readiness: z.literal("blocked"),
    missing: z.array(
      z.enum([
        "content_review",
        "independent_acceptance",
        "execution_policy",
        "workspace_integrity",
      ]),
    ),
    next_action: z.enum([
      "inspect_partial_workspace",
      "check_task",
      "review_files",
      "repair_workspace",
      "prepare_independent_acceptance",
      "retry_test_create",
      "review_test",
      "create_new_test",
      "seal_test",
      "calibrate_test",
      "resolve_multiple_seals",
      "inspect_test_limit",
      "retry_calibration",
      "repair_evidence",
      "review_calibration",
      "inspect_calibration",
      "revise_task",
      "run_attempt",
      "run_on_policy_host",
      "wait_for_attempt",
      "recover_attempt",
      "recover_on_owner_host",
      "evaluate_attempt",
      "inspect_attempt_result",
      "resolve_unstarted_claim",
      "create_new_task",
      "preserve_evidence",
    ]),
    content_digest: Digest,
  })
  .strict()
export const TaskWorldTaskViewSchema = ViewObject.readonly()
export type TaskWorldTaskView = z.infer<typeof TaskWorldTaskViewSchema>

const ListObject = z
  .object({
    schema: z.literal("goppi.task_world_task_list.v1"),
    task_ids: z.array(TaskWorldTaskIdSchema).max(100),
    count: z.number().int().min(0).max(100),
    next_cursor: TaskWorldTaskIdSchema.nullable(),
    source: z.literal("project_local"),
    content_digest: Digest,
  })
  .strict()
export const TaskWorldTaskListSchema = ListObject.readonly()
export type TaskWorldTaskList = z.infer<typeof TaskWorldTaskListSchema>

export function sealTaskWorldTaskIntent(input: unknown): TaskWorldTaskIntent {
  return verifyTaskWorldTaskIntent(seal(IntentObject, "goppi:task-world-task-intent:v1", input))
}

export function verifyTaskWorldTaskIntent(input: unknown): TaskWorldTaskIntent {
  const intent = verify(IntentObject, "goppi:task-world-task-intent:v1", input)
  for (let index = 0; index < intent.selected_files.length; index += 1) {
    const file = intent.selected_files[index]
    const previous = intent.selected_files[index - 1]
    if (
      file === undefined ||
      !isSupportedTaskWorldPath(file.path) ||
      isHeldTaskWorldPath(file.path) ||
      (previous !== undefined && previous.path >= file.path)
    )
      throw new TypeError("TASK_WORLD_TASK_FILE_ROSTER_INVALID")
  }
  return intent
}

export function sealTaskWorldTaskCreated(input: unknown): TaskWorldTaskCreated {
  return verifyTaskWorldTaskCreated(seal(CreatedObject, "goppi:task-world-task-created:v1", input))
}

export function verifyTaskWorldTaskCreated(input: unknown): TaskWorldTaskCreated {
  const created = verify(CreatedObject, "goppi:task-world-task-created:v1", input)
  if (created.scope_digest !== created.workspace.scope_digest)
    throw new TypeError("TASK_WORLD_TASK_WORKSPACE_BINDING_INVALID")
  return created
}

export function createTaskWorldTaskFileManifest(
  intent: TaskWorldTaskIntent,
  created: TaskWorldTaskCreated,
): TaskWorldTaskFileManifest {
  return seal(FileManifestObject, "goppi:task-world-task-file-manifest:v1", {
    schema: "goppi.task_world_task_file_manifest.v1",
    task_id: intent.task_id,
    created_digest: created.content_digest,
    scope_digest: intent.scope_digest,
    derived_tree_oid: created.workspace.derived_tree_oid,
    workspace_path: intent.workspace_path,
    files: intent.selected_files,
    audience: "operator_only",
  })
}

export function sealTaskWorldTaskFileReview(input: unknown): TaskWorldTaskFileReview {
  return verifyTaskWorldTaskFileReview(
    seal(FileReviewObject, "goppi:task-world-task-file-review:v1", input),
  )
}

export function verifyTaskWorldTaskFileReview(input: unknown): TaskWorldTaskFileReview {
  return verify(FileReviewObject, "goppi:task-world-task-file-review:v1", input)
}

export function sealTaskWorldTaskView(input: unknown): TaskWorldTaskView {
  return verifyTaskWorldTaskView(seal(ViewObject, "goppi:task-world-task-view:v1", input))
}

/**
 * Checks a view's digest and the gate rules its seal enforces: the policy, process and model
 * fields agree with the execution gate, the patch receipt and acceptance run with both, and a run
 * is named here only where the policy attempt's own host records are read.
 */
export function verifyTaskWorldTaskView(input: unknown): TaskWorldTaskView {
  const view = verify(ViewObject, "goppi:task-world-task-view:v1", input)
  const gate = view.execution_gate
  const unknown = gate === "execution_evidence_invalid"
  const journaled =
    gate === "attempt_in_progress" ||
    gate === "attempt_owner_other_host" ||
    gate === "attempt_recovery_needed" ||
    gate === "attempt_recorded"
  const prepared =
    view.policy_attempt === "available" ||
    view.policy_attempt === "available_to_recorded_grant" ||
    view.policy_attempt === "recorded_grant_expired" ||
    view.policy_attempt === "decided_on_policy_host" ||
    view.policy_attempt === "model_retired"
  // Only the records where the policy was sealed can admit a run, so only they are named for it.
  const elsewhere = view.policy_attempt === "decided_on_policy_host"
  const runNamed = view.next_action === "run_attempt" || view.next_action === "run_on_policy_host"
  if (
    (view.policy_attempt === "unknown") !== unknown ||
    (view.agent_execution === "unknown") !== unknown ||
    (view.model_execution === "unknown") !== unknown ||
    (view.policy_attempt === "not_prepared") !== (gate === "not_prepared") ||
    prepared !== (gate === "policy_prepared") ||
    (view.next_action === "run_attempt" && elsewhere) ||
    (view.next_action === "run_on_policy_host" && !elsewhere) ||
    (runNamed && view.policy_attempt === "model_retired") ||
    (!unknown && (view.model_execution === "not_started") === journaled) ||
    (!journaled && !unknown && view.agent_execution !== "not_started") ||
    // A receipt can precede the owner's cleanup and delta, so only an unjournaled gate lacks one.
    (view.attempt_outcome === null ? gate === "attempt_recorded" : !journaled) ||
    (view.gateway_cleanup_unconfirmed &&
      (!journaled ||
        gate === "attempt_recorded" ||
        view.attempt_outcome !== "interrupted_before_start" ||
        view.agent_execution !== "not_started")) ||
    !taskWorldAttemptEvaluationConsistent(gate, view.patch_receipt, view.acceptance_run) ||
    (view.next_action === "evaluate_attempt" &&
      !taskWorldAttemptEvaluable(view.patch_receipt, view.acceptance_run))
  )
    throw new TypeError("TASK_WORLD_TASK_EXECUTION_GATE_INVALID")
  return view
}

export function sealTaskWorldTaskList(input: unknown): TaskWorldTaskList {
  const list = seal(ListObject, "goppi:task-world-task-list:v1", input)
  if (list.count !== list.task_ids.length) throw new TypeError("TASK_WORLD_TASK_LIST_COUNT_INVALID")
  if (list.next_cursor !== null && list.next_cursor !== list.task_ids.at(-1))
    throw new TypeError("TASK_WORLD_TASK_LIST_CURSOR_INVALID")
  for (let index = 1; index < list.task_ids.length; index += 1) {
    if ((list.task_ids[index - 1] ?? "") >= (list.task_ids[index] ?? ""))
      throw new TypeError("TASK_WORLD_TASK_LIST_ORDER_INVALID")
  }
  return list
}

function seal<T extends z.ZodObject<z.ZodRawShape>>(
  schema: T,
  domain: string,
  input: unknown,
): z.infer<T> {
  const payload = schema.omit({ content_digest: true }).parse(input)
  return verify(schema, domain, {
    ...payload,
    content_digest: calculateLengthPrefixedSha256([domain, canonicalJson(payload)]),
  })
}

function verify<T extends z.ZodObject<z.ZodRawShape>>(
  schema: T,
  domain: string,
  input: unknown,
): z.infer<T> {
  const value = schema.parse(input)
  const { content_digest: actual, ...payload } = value
  const expected = calculateLengthPrefixedSha256([domain, canonicalJson(payload)])
  if (actual !== expected) throw new TypeError("TASK_WORLD_TASK_DIGEST_INVALID")
  return value
}
