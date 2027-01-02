import { createHash } from "node:crypto"

import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { RelativeProjectPathSchema } from "./relative-project-path.js"
import {
  TASK_WORLD_ACCEPTANCE_OUTPUT_LIMIT_BYTES,
  TASK_WORLD_ACCEPTANCE_RUNTIME_PROFILE,
  TASK_WORLD_ISOLATED_JUDGE_PROFILE,
  TaskWorldExerciseRunEvidenceSchema,
  TaskWorldJudgeRunEvidenceSchema,
  TaskWorldTestIdSchema,
  TaskWorldVerdictIntegritySchema,
  taskWorldJudgeTextConsistent,
} from "./task-world-acceptance.js"
import {
  TASK_WORLD_RESULT_PATH_LIMIT,
  TaskWorldAttemptIdSchema,
  TaskWorldExecutorCodeSchema,
  TaskWorldExternalSubmissionIdSchema,
  TaskWorldPiAttemptIdSchema,
} from "./task-world-execution.js"
import { TaskWorldExternalProducerLabelSchema } from "./task-world-external-submission.js"
import { TASK_WORLD_ATTEMPT_ACCEPTANCE_ID_PATTERN } from "./task-world-id.js"
import { isSupportedTaskWorldPath } from "./task-world-path.js"
import {
  TaskWorldAcceptanceRunSchema,
  TaskWorldAttemptOutcomeSchema,
  TaskWorldExecutionGateSchema,
  TaskWorldPatchReceiptSchema,
  TaskWorldTaskIdSchema,
  taskWorldAttemptEvaluable,
  taskWorldAttemptEvaluationConsistent,
} from "./task-world-task.js"

const Digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u)
export const TaskWorldAttemptAcceptanceIdSchema = z
  .string()
  .regex(TASK_WORLD_ATTEMPT_ACCEPTANCE_ID_PATTERN)

/** One sealed added or modified file holds at most this many bytes, as the attempt scan admits. */
export const TASK_WORLD_PATCH_SEAL_MAX_FILE_BYTES = 8 * 1024 * 1024
/**
 * All sealed after bytes of one attempt hold at most this many bytes; more is `patch_too_large`.
 * A single file over the per-file cap never reaches a seal: the attempt scan behind `60` already
 * refuses it, so that attempt's delta is `delta_unavailable`.
 */
export const TASK_WORLD_PATCH_SEAL_MAX_TOTAL_BYTES = 16 * 1024 * 1024
/**
 * A sealed patch's acceptance test runs under at most this many `acc-` generations. A generation
 * whose start was not observed is not a verdict; any other concluded generation is final.
 */
export const TASK_WORLD_ACCEPTANCE_GENERATIONS = 3

const FileState = z
  .object({
    mode: z.enum(["100644", "100755"]),
    sha256: Digest,
    size_bytes: z.number().int().min(0).max(TASK_WORLD_PATCH_SEAL_MAX_FILE_BYTES),
  })
  .strict()
const SealedChange = z
  .object({
    path: RelativeProjectPathSchema.refine(isSupportedTaskWorldPath),
    operation: z.enum(["add", "modify", "delete"]),
    before: FileState.nullable(),
    after: FileState.nullable(),
    /** The exact after bytes of an added or modified file; null for a deletion. */
    after_base64: z
      .string()
      .max(Math.ceil(TASK_WORLD_PATCH_SEAL_MAX_FILE_BYTES / 3) * 4)
      .nullable(),
  })
  .strict()

const PatchSealObject = z
  .object({
    schema: z.literal("goppi.task_world_patch_seal.v1"),
    task_id: TaskWorldTaskIdSchema,
    attempt_id: TaskWorldPiAttemptIdSchema,
    policy_digest: Digest,
    claim_digest: Digest,
    request_digest: Digest,
    receipt_digest: Digest,
    observation_digest: Digest,
    termination_reason: z.literal("completed"),
    exit_code: z.literal(0),
    base_inventory_digest: Digest,
    // Inside the allowed paths: at most 5,000 selected files and 100 new paths change.
    changes: z.array(SealedChange).max(TASK_WORLD_RESULT_PATH_LIMIT),
    attempt_copy: z.literal("matches_observation"),
    controls: z.literal("matches_request"),
    /** The attempt copy's root `.git` placeholder holds no entry. */
    git_entry: z.literal("absent"),
    task_workspace: z.literal("matches_record"),
    producer: z.literal("pi_process_fixture_provider"),
    attribution: z.literal("unattributed"),
    writer_exclusivity: z.literal("same_user_not_excluded"),
    producer_authenticity: z.literal("project_local_not_established"),
    content_digest: Digest,
  })
  .strict()
/**
 * The exact bytes a completed attempt left in its private copy, in the order, paths and states of
 * its `60` observation, bound to the policy, claim, Docker request and receipt. It is not
 * attributed to Pi or a model: a writer with the same user was not excluded, and no producer is
 * authenticated.
 */
export const TaskWorldPatchSealSchema = PatchSealObject.readonly()
export type TaskWorldFixturePatchSeal = z.infer<typeof TaskWorldPatchSealSchema>

const LivePatchSealObject = z
  .object({
    schema: z.literal("goppi.task_world_patch_seal.v2"),
    task_id: TaskWorldTaskIdSchema,
    attempt_id: TaskWorldPiAttemptIdSchema,
    policy_digest: Digest,
    claim_digest: Digest,
    request_digest: Digest,
    receipt_digest: Digest,
    observation_digest: Digest,
    termination_reason: z.literal("completed"),
    exit_code: z.literal(0),
    base_inventory_digest: Digest,
    changes: z.array(SealedChange).max(TASK_WORLD_RESULT_PATH_LIMIT),
    /** The collected workspace still holds exactly the live observation's after states. */
    collected_workspace: z.literal("matches_observation"),
    task_workspace: z.literal("matches_record"),
    /** HTTP 2xx, a complete model turn and a clean gateway Q5 scan, from the live ledger. */
    provider_turn: z.literal("complete"),
    /** `test_profile_not_live_evidence`: an internal test seam ran the gateway and relay. */
    program_evidence: z.enum(["live", "test_profile_not_live_evidence"]),
    producer: z.literal("pi_process_live_provider"),
    attribution: z.literal("unattributed"),
    writer_exclusivity: z.literal("same_user_not_excluded"),
    producer_authenticity: z.literal("project_local_not_established"),
    content_digest: Digest,
  })
  .strict()
/**
 * A live attempt's sealed patch: the exact bytes of its collected workspace in the order, paths
 * and states of its live observation, bound to the live policy, claim, v6 request and receipt. It
 * is versioned apart from the fixture seal because its source (a collected copy) and producer
 * (a live provider turn) differ. It is not attributed to Pi or the model.
 */
export const TaskWorldLivePatchSealSchema = LivePatchSealObject.readonly()
export type TaskWorldLivePatchSeal = z.infer<typeof TaskWorldLivePatchSealSchema>

const ExternalPatchSealObject = z
  .object({
    schema: z.literal("goppi.task_world_patch_seal.v3"),
    task_id: TaskWorldTaskIdSchema,
    attempt_id: TaskWorldExternalSubmissionIdSchema,
    submission_digest: Digest,
    base_inventory_digest: Digest,
    changes: z.array(SealedChange).max(TASK_WORLD_RESULT_PATH_LIMIT),
    task_workspace: z.literal("matches_record"),
    producer: z.literal("external_local_submission"),
    producer_label: TaskWorldExternalProducerLabelSchema,
    attribution: z.literal("unattributed"),
    writer_exclusivity: z.literal("same_user_not_excluded"),
    producer_authenticity: z.literal("operator_declared_unverified"),
    content_digest: Digest,
  })
  .strict()
/**
 * An externally prepared local patch sealed directly from an operator-supplied workspace directory
 * without invoking any model or holding any credential. Producer identity remains unverified and
 * unattributed.
 */
export const TaskWorldExternalPatchSealSchema = ExternalPatchSealObject.readonly()
export type TaskWorldExternalPatchSeal = z.infer<typeof TaskWorldExternalPatchSealSchema>

/** A fixture, live, or external sealed patch; the acceptance test reads only what all share. */
export type TaskWorldPatchSeal =
  | TaskWorldFixturePatchSeal
  | TaskWorldLivePatchSeal
  | TaskWorldExternalPatchSeal

/** Stopped-attempt evidence that no longer matches its record, so the patch is never sealed. */
export const TaskWorldPatchSealRefusalReasonSchema = z.enum([
  "attempt_copy_changed",
  "unexpected_git_entry",
  "controls_changed",
  "collected_workspace_changed",
])
export type TaskWorldPatchSealRefusalReason = z.infer<typeof TaskWorldPatchSealRefusalReasonSchema>

const PatchRefusalObject = z
  .object({
    schema: z.literal("goppi.task_world_patch_refusal.v1"),
    task_id: TaskWorldTaskIdSchema,
    attempt_id: TaskWorldPiAttemptIdSchema,
    policy_digest: Digest,
    claim_digest: Digest,
    request_digest: Digest,
    receipt_digest: Digest,
    observation_digest: Digest,
    base_inventory_digest: Digest,
    reason: TaskWorldPatchSealRefusalReasonSchema,
    writer_exclusivity: z.literal("same_user_not_excluded"),
    producer_authenticity: z.literal("project_local_not_established"),
    content_digest: Digest,
  })
  .strict()
/**
 * The recorded refusal to seal an eligible attempt whose stopped copy, root `.git` placeholder or
 * Pi controls changed after the attempt. It is bound like a seal, but holds no bytes.
 */
export const TaskWorldPatchRefusalSchema = PatchRefusalObject.readonly()
export type TaskWorldFixturePatchRefusal = z.infer<typeof TaskWorldPatchRefusalSchema>

const LivePatchRefusalObject = z
  .object({
    schema: z.literal("goppi.task_world_patch_refusal.v2"),
    task_id: TaskWorldTaskIdSchema,
    attempt_id: TaskWorldPiAttemptIdSchema,
    policy_digest: Digest,
    claim_digest: Digest,
    request_digest: Digest,
    receipt_digest: Digest,
    observation_digest: Digest,
    base_inventory_digest: Digest,
    reason: z.literal("collected_workspace_changed"),
    writer_exclusivity: z.literal("same_user_not_excluded"),
    producer_authenticity: z.literal("project_local_not_established"),
    content_digest: Digest,
  })
  .strict()
/** The recorded refusal to seal a live attempt whose collected workspace changed afterwards. */
export const TaskWorldLivePatchRefusalSchema = LivePatchRefusalObject.readonly()
export type TaskWorldLivePatchRefusal = z.infer<typeof TaskWorldLivePatchRefusalSchema>
export type TaskWorldPatchRefusal = TaskWorldFixturePatchRefusal | TaskWorldLivePatchRefusal
/** The one sealing outcome a stopped attempt records: its seal, or the refusal to seal it. */
export type TaskWorldPatchSealOutcome = TaskWorldPatchSeal | TaskWorldPatchRefusal

/** Whether a stored sealing outcome is a refusal, of a fixture or a live attempt. */
export function isTaskWorldPatchRefusal(
  outcome: TaskWorldPatchSealOutcome,
): outcome is TaskWorldPatchRefusal {
  return (
    outcome.schema === "goppi.task_world_patch_refusal.v1" ||
    outcome.schema === "goppi.task_world_patch_refusal.v2"
  )
}

/**
 * Why a recorded attempt cannot be sealed. A live attempt also needs its provider turn complete
 * (HTTP 2xx, a complete model turn and a clean Q5 scan), its workspace collected within its quota,
 * and the request's own programs: a test profile is never evidence. `request_limit_reached`,
 * `request_bytes_exceeded` and `exchange_budget_exceeded` are a live attempt that ran out of a
 * gateway budget (the policy's requests, one request's bytes, the attempt's fixed exchange): the
 * gateway refused the agent, so the attempt ended before the agent did, as a timeout ends it.
 */
export const TaskWorldPatchIneligibilitySchema = z.enum([
  "cleanup_not_removed",
  "attempt_not_completed",
  "attempt_exit_nonzero",
  "delta_unavailable",
  "workspace_identity_changed",
  "scope_violation",
  "patch_too_large",
  "provider_turn_incomplete",
  "workspace_not_collected",
  "workspace_quota_exceeded",
  "test_profile_not_live_evidence",
  "request_limit_reached",
  "request_bytes_exceeded",
  "exchange_budget_exceeded",
])
export type TaskWorldPatchIneligibility = z.infer<typeof TaskWorldPatchIneligibilitySchema>

/**
 * Reason codes of one v4 acceptance test run under the verdict rules calibration controls share,
 * the lower-cased Docker executor codes, `apply_no_files` for a patch that left nothing to test,
 * and `evaluation_attempts_exhausted` when no generation's or judge try's start was observed. An
 * isolated-judge test's exercise that established no observation, so no judge ran, names
 * `exercise_*`.
 */
export const TaskWorldAcceptanceRunReasonSchema = z.enum([
  "verifier_accept",
  "verifier_reject",
  "verifier_unknown",
  "exercise_receipt_not_completed",
  "exercise_input_unverified",
  "exercise_output_unavailable",
  "verifier_output_invalid",
  "cleanup_pending",
  "receipt_not_completed",
  "verifier_process_nonzero",
  "journal_input_check_missing",
  // Kept only to read older records: output is now read only through the store's vouched reader,
  // so no new record names a stream digest mismatch.
  "stdout_digest_mismatch",
  "stderr_digest_mismatch",
  "verifier_output_unavailable",
  // Kept only to read older records: a resumed run is now judged by its journal as its first
  // owner's is, so no new record names a run recorded without output.
  "process_unavailable",
  "invalid_request",
  "input_limit",
  "docker_unavailable",
  "image_unavailable",
  "image_identity_mismatch",
  "attempt_in_progress",
  "attempt_conflict",
  "owner_alive",
  "foreign_owner",
  "recovery_in_progress",
  "container_identity_mismatch",
  "workspace_source_invalid",
  "controls_source_invalid",
  "gateway_unavailable",
  "test_source_invalid",
  "input_binding_mismatch",
  "input_check_incomplete",
  "mount_policy_mismatch",
  "resource_ownership_mismatch",
  "storage_failed",
  "aborted",
  "apply_no_files",
  "evaluation_attempts_exhausted",
])
export type TaskWorldAcceptanceRunReason = z.infer<typeof TaskWorldAcceptanceRunReasonSchema>

/**
 * A public code: why no seal is possible, how the run ended, that the newest exercise or judge
 * run's start was not observed, that evaluation records cannot be verified, or that the policy's
 * test is under the retired profile and no journaled run of it remains to resume.
 */
export const TaskWorldAttemptEvaluationReasonSchema = z.enum([
  ...TaskWorldPatchIneligibilitySchema.options,
  ...TaskWorldPatchSealRefusalReasonSchema.options,
  ...TaskWorldAcceptanceRunReasonSchema.options,
  "evaluation_infrastructure_unobserved",
  "evaluation_evidence_invalid",
  "test_profile_retired",
])
export type TaskWorldAttemptEvaluationReason = z.infer<
  typeof TaskWorldAttemptEvaluationReasonSchema
>

/**
 * Why one evaluation call sealed or ran nothing. No evaluation takes a grant as input or consumes
 * or extends one. `patch_seal_unavailable` and `evaluation_record_unavailable` record nothing and
 * may be retried.
 */
export const TaskWorldAttemptEvaluationRefusalSchema = z.enum([
  "execution_evidence_invalid",
  "policy_missing",
  "attempt_not_recorded",
  "provider_profile_not_enabled",
  "attempt_not_eligible",
  "attempt_copy_changed",
  "unexpected_git_entry",
  "controls_changed",
  "collected_workspace_changed",
  "task_workspace_changed",
  "patch_too_large",
  "evaluation_evidence_invalid",
  "evaluation_root_invalid",
  "evaluation_inputs_unavailable",
  "patch_seal_unavailable",
  "evaluation_record_unavailable",
  /** The policy's test is under the retired profile, so no new run of it may start. */
  "test_profile_retired",
])
export type TaskWorldAttemptEvaluationRefusal = z.infer<
  typeof TaskWorldAttemptEvaluationRefusalSchema
>

const AcceptanceObject = z
  .object({
    schema: z.literal("goppi.task_world_attempt_acceptance.v1"),
    task_id: TaskWorldTaskIdSchema,
    test_id: TaskWorldTestIdSchema,
    policy_attempt_id: TaskWorldPiAttemptIdSchema,
    patch_seal_digest: Digest,
    acceptance_candidate_digest: Digest,
    acceptance_seal_digest: Digest,
    calibration_result_digest: Digest,
    generation: z
      .number()
      .int()
      .min(0)
      .max(TASK_WORLD_ACCEPTANCE_GENERATIONS - 1),
    attempt_id: TaskWorldAttemptAcceptanceIdSchema,
    request_digest: Digest.nullable(),
    workspace_inventory_digest: Digest.nullable(),
    /** SHA-256 of the fixed loader source, the command's only variable argument. */
    loader_source_sha256: Digest.nullable(),
    mount_check_digest: Digest.nullable(),
    input_check_digest: Digest.nullable(),
    process_receipt_digest: Digest.nullable(),
    termination_reason: TaskWorldAttemptOutcomeSchema.nullable(),
    exit_code: z.number().int().nullable(),
    stdout_sha256: Digest.nullable(),
    stderr_sha256: Digest.nullable(),
    stdout_text: z.string().max(TASK_WORLD_ACCEPTANCE_OUTPUT_LIMIT_BYTES).nullable(),
    stderr_text: z.string().max(TASK_WORLD_ACCEPTANCE_OUTPUT_LIMIT_BYTES).nullable(),
    verdict: z.enum(["accept", "reject", "unknown"]),
    /** The calibration control states, and `not_run` when the sealed patch left no file to test. */
    evidence_state: z.enum([
      "observed_verdict",
      "observed_unknown",
      "invalid_output",
      "operational_unknown",
      // Kept only to read older records, with `process_unavailable`.
      "recorded_without_output",
      "not_run",
    ]),
    reason_code: TaskWorldAcceptanceRunReasonSchema,
    apply_status: z.enum(["applied", "apply_failed"]),
    acceptance_authority: z.literal("local_controls_unverified"),
    merge_authority: z.literal("none"),
    /**
     * The fixed loader imports the hidden test, and the test imports the candidate's code, in one
     * Node process: candidate code can forge the verdict line or disable the test's checks. It can
     * also read the hidden test inside the evaluation container, and the raw output kept here can
     * carry test material, so this record stays in the evaluator-only store.
     */
    verdict_integrity: z.literal("candidate_code_shares_test_process"),
    producer_authenticity: z.literal("project_local_not_established"),
    content_digest: Digest,
  })
  .strict()
/** Evaluator-only record of the one acceptance run of a sealed patch, with its raw output. */
export const TaskWorldAttemptAcceptanceSchema = AcceptanceObject.readonly()
/** A retired-profile acceptance record: one run of a test that shared candidate code's process. */
export type TaskWorldAttemptAcceptanceV1 = z.infer<typeof TaskWorldAttemptAcceptanceSchema>

/** A judge run whose start was not observed is retried on the same observation at most this often. */
export const TASK_WORLD_JUDGE_TRIES = 3

const AcceptanceV2Object = z
  .object({
    schema: z.literal("goppi.task_world_attempt_acceptance.v2"),
    task_id: TaskWorldTaskIdSchema,
    test_id: TaskWorldTestIdSchema,
    policy_attempt_id: TaskWorldAttemptIdSchema,
    patch_seal_digest: Digest,
    acceptance_candidate_digest: Digest,
    acceptance_seal_digest: Digest,
    calibration_result_digest: Digest,
    /** The exercise generation, as v1's generation of the one run. */
    generation: z
      .number()
      .int()
      .min(0)
      .max(TASK_WORLD_ACCEPTANCE_GENERATIONS - 1),
    /** The generation's exercise `acc-` ID, run or not. */
    attempt_id: TaskWorldAttemptAcceptanceIdSchema,
    /** The judge try of the recorded judge run; null when no judge ran. */
    judge_try: z
      .number()
      .int()
      .min(0)
      .max(TASK_WORLD_JUDGE_TRIES - 1)
      .nullable(),
    /** The concluded exercise run; null when the sealed patch left no file to test. */
    exercise: TaskWorldExerciseRunEvidenceSchema.nullable(),
    /** The judge's `/work` inventory, derived from the exercise's stored output. */
    observation_inventory_digest: Digest.nullable(),
    /** The concluded judge run; null when the exercise established no observation. */
    judge: TaskWorldJudgeRunEvidenceSchema.nullable(),
    verdict: z.enum(["accept", "reject", "unknown"]),
    evidence_state: z.enum([
      "observed_verdict",
      "observed_unknown",
      "invalid_output",
      "operational_unknown",
      "not_run",
    ]),
    reason_code: TaskWorldAcceptanceRunReasonSchema,
    apply_status: z.enum(["applied", "apply_failed"]),
    acceptance_authority: z.literal("local_controls_unverified"),
    merge_authority: z.literal("none"),
    /**
     * The candidate's code ran only in the exercise's container, which was removed before the
     * judge's was created. The exercise's output is still the candidate's: knowing the expected
     * observation, it can print it. The judge's output can carry test material, so this record
     * stays in the evaluator-only store.
     */
    verdict_integrity: z.literal("candidate_code_outside_judge_container"),
    producer_authenticity: z.literal("project_local_not_established"),
    content_digest: Digest,
  })
  .strict()
export type TaskWorldAttemptAcceptanceV2 = z.infer<typeof AcceptanceV2Object>
export type TaskWorldAttemptAcceptance = TaskWorldAttemptAcceptanceV1 | TaskWorldAttemptAcceptanceV2

const EvaluationResultObject = z
  .object({
    schema: z.literal("goppi.task_world_attempt_evaluation_result.v1"),
    task_id: TaskWorldTaskIdSchema,
    attempt_id: TaskWorldAttemptIdSchema.nullable(),
    evaluation_attempt_id: TaskWorldAttemptAcceptanceIdSchema.nullable(),
    execution_gate: TaskWorldExecutionGateSchema,
    patch_receipt: TaskWorldPatchReceiptSchema,
    acceptance_run: TaskWorldAcceptanceRunSchema,
    reason_code: TaskWorldAttemptEvaluationReasonSchema.nullable(),
    refusals: z.array(TaskWorldAttemptEvaluationRefusalSchema).max(16),
    /** The Docker executor code of a run this call could not conclude. */
    executor_code: TaskWorldExecutorCodeSchema.nullable(),
    acceptance_authority: z.literal("local_controls_unverified"),
    merge_authority: z.literal("none"),
    verdict_integrity: TaskWorldVerdictIntegritySchema,
    next_action: z.enum([
      "evaluate_attempt",
      "inspect_attempt_result",
      "preserve_evidence",
      "repair_workspace",
      "show_task",
    ]),
  })
  .strict()
/** Public outcome of one evaluation call: states and codes only, never test source or output. */
export const TaskWorldAttemptEvaluationResultSchema = EvaluationResultObject.readonly()
export type TaskWorldAttemptEvaluationResult = z.infer<
  typeof TaskWorldAttemptEvaluationResultSchema
>

/**
 * `concluded`: the sealed patch's acceptance run is recorded, whatever its verdict. `pending`: the
 * patch can still be sealed, or its run has not concluded. `blocked`: a refusal, no patch that can
 * be evaluated, or evidence that cannot be verified.
 */
export type TaskWorldAttemptEvaluationStatus = "concluded" | "pending" | "blocked"

/**
 * The one reading of an evaluation state, from the fields a result already states, that the CLI
 * exit status and every result text's status token share; a task result reads its view as a call
 * that refused nothing. It judges nothing anew: the classification already did.
 */
export function taskWorldAttemptEvaluationStatus(
  state: Pick<
    TaskWorldAttemptEvaluationResult,
    "refusals" | "patch_receipt" | "acceptance_run" | "reason_code"
  >,
): TaskWorldAttemptEvaluationStatus {
  if (state.refusals.length > 0) return "blocked"
  if (taskWorldAttemptEvaluable(state.patch_receipt, state.acceptance_run)) return "pending"
  return state.patch_receipt === "sealed" && state.reason_code !== "evaluation_evidence_invalid"
    ? "concluded"
    : "blocked"
}

/**
 * The deterministic `acc-` ID of one acceptance generation of a sealed patch, derived like the `pv-`
 * version probe: a repeated or concurrent evaluation reuses one Docker attempt per generation, and
 * another seal, test, request shape or generation can never collide with it.
 */
export function taskWorldAttemptAcceptanceId(
  input: Readonly<{
    policy_attempt_id: string
    patch_seal_digest: string
    acceptance_candidate_digest: string
    generation: number
  }>,
): string {
  if (
    !Number.isSafeInteger(input.generation) ||
    input.generation < 0 ||
    input.generation >= TASK_WORLD_ACCEPTANCE_GENERATIONS
  )
    throw new TypeError("TASK_WORLD_ATTEMPT_ACCEPTANCE_GENERATION_INVALID")
  const digest = calculateLengthPrefixedSha256([
    "goppi:task-world-attempt-acceptance-attempt:v1",
    // The v4 request `profile` literal is the request-shape version this ID names.
    TASK_WORLD_ACCEPTANCE_RUNTIME_PROFILE,
    input.policy_attempt_id,
    input.patch_seal_digest,
    input.acceptance_candidate_digest,
    String(input.generation),
  ])
  return `acc-${digest.slice(7, 39)}`
}

/**
 * The exercise `acc-` ID of one generation of an isolated-judge test. The exercise's container
 * shows its directory, named by this ID, to the candidate's code, so it is derived from random IDs
 * only (the policy's attempt and the test) and never from a digest that covers the judge script.
 */
export function taskWorldIsolatedAcceptanceId(
  input: Readonly<{ policy_attempt_id: string; test_id: string; generation: number }>,
): string {
  if (
    !Number.isSafeInteger(input.generation) ||
    input.generation < 0 ||
    input.generation >= TASK_WORLD_ACCEPTANCE_GENERATIONS
  )
    throw new TypeError("TASK_WORLD_ATTEMPT_ACCEPTANCE_GENERATION_INVALID")
  const digest = calculateLengthPrefixedSha256([
    "goppi:task-world-attempt-acceptance-exercise:v1",
    TASK_WORLD_ISOLATED_JUDGE_PROFILE,
    input.policy_attempt_id,
    input.test_id,
    String(input.generation),
  ])
  return `acc-${digest.slice(7, 39)}`
}

/** The judge `acc-` ID of one try on the observation of one exercise run. */
export function taskWorldIsolatedJudgeAttemptId(
  exerciseAttemptId: string,
  judgeTry: number,
): string {
  if (!Number.isSafeInteger(judgeTry) || judgeTry < 0 || judgeTry >= TASK_WORLD_JUDGE_TRIES)
    throw new TypeError("TASK_WORLD_ATTEMPT_ACCEPTANCE_JUDGE_TRY_INVALID")
  const digest = calculateLengthPrefixedSha256([
    "goppi:task-world-attempt-acceptance-judge:v1",
    exerciseAttemptId,
    String(judgeTry),
  ])
  return `acc-${digest.slice(7, 39)}`
}

/**
 * Whether the `60` after sizes of a patch total more than one seal holds (`patch_too_large`); the
 * classification, the sealing step and a stored outcome's check decide it before any byte is read.
 */
export function taskWorldPatchTooLarge(
  changes: readonly Readonly<{ after: Readonly<{ size_bytes: number }> | null }>[],
): boolean {
  return (
    changes.reduce((sum, change) => sum + (change.after?.size_bytes ?? 0), 0) >
    TASK_WORLD_PATCH_SEAL_MAX_TOTAL_BYTES
  )
}

export function sealTaskWorldPatchSeal(input: unknown): TaskWorldFixturePatchSeal {
  return verifyTaskWorldPatchSeal(seal(PatchSealObject, "goppi:task-world-patch-seal:v1", input))
}

/** Checks the digest, the change order and shapes, and every after byte against its state. */
export function verifyTaskWorldPatchSeal(input: unknown): TaskWorldFixturePatchSeal {
  return verifySealedChanges(verify(PatchSealObject, "goppi:task-world-patch-seal:v1", input))
}

export function sealTaskWorldLivePatchSeal(input: unknown): TaskWorldLivePatchSeal {
  return verifyTaskWorldLivePatchSeal(
    seal(LivePatchSealObject, "goppi:task-world-patch-seal:v2", input),
  )
}

/** The live seal's digest and its changes under the same rules as a fixture seal's. */
export function verifyTaskWorldLivePatchSeal(input: unknown): TaskWorldLivePatchSeal {
  return verifySealedChanges(verify(LivePatchSealObject, "goppi:task-world-patch-seal:v2", input))
}

export function sealTaskWorldExternalPatchSeal(input: unknown): TaskWorldExternalPatchSeal {
  return verifyTaskWorldExternalPatchSeal(
    seal(ExternalPatchSealObject, "goppi:task-world-patch-seal:v3", input),
  )
}

/** The external seal's digest and its changes under the same rules as every other patch seal. */
export function verifyTaskWorldExternalPatchSeal(input: unknown): TaskWorldExternalPatchSeal {
  return verifySealedChanges(
    verify(ExternalPatchSealObject, "goppi:task-world-patch-seal:v3", input),
  )
}

export function sealTaskWorldLivePatchRefusal(input: unknown): TaskWorldLivePatchRefusal {
  return seal(LivePatchRefusalObject, "goppi:task-world-patch-refusal:v2", input)
}

/** Change order and shapes and every after byte against its state, with the total cap. */
function verifySealedChanges<T extends Readonly<{ changes: TaskWorldPatchSeal["changes"] }>>(
  value: T,
): T {
  let total = 0
  let previous = ""
  for (const change of value.changes) {
    const bytes = change.after_base64 === null ? null : Buffer.from(change.after_base64, "base64")
    if (
      change.path <= previous ||
      (change.operation === "add") !== (change.before === null) ||
      (change.operation === "delete") !== (change.after === null) ||
      (change.after === null) !== (bytes === null) ||
      (change.operation === "modify" &&
        canonicalJson(change.before) === canonicalJson(change.after)) ||
      (bytes !== null &&
        (bytes.toString("base64") !== change.after_base64 ||
          bytes.length !== change.after?.size_bytes ||
          rawSha256(bytes) !== change.after.sha256))
    )
      throw new TypeError("TASK_WORLD_PATCH_SEAL_CHANGES_INVALID")
    total += bytes?.length ?? 0
    previous = change.path
  }
  if (total > TASK_WORLD_PATCH_SEAL_MAX_TOTAL_BYTES)
    throw new TypeError("TASK_WORLD_PATCH_SEAL_TOO_LARGE")
  return value
}

export function sealTaskWorldPatchRefusal(input: unknown): TaskWorldFixturePatchRefusal {
  return verifyTaskWorldPatchRefusal(
    seal(PatchRefusalObject, "goppi:task-world-patch-refusal:v1", input),
  )
}

export function verifyTaskWorldPatchRefusal(input: unknown): TaskWorldFixturePatchRefusal {
  const value = verify(PatchRefusalObject, "goppi:task-world-patch-refusal:v1", input)
  // A fixture refusal never names the live-only reason.
  if (value.reason === "collected_workspace_changed")
    throw new TypeError("TASK_WORLD_PATCH_REFUSAL_INVALID")
  return value
}

/** Verifies a stored sealing outcome as the fixture, live, or external seal or refusal its schema names. */
export function verifyTaskWorldPatchSealOutcome(input: unknown): TaskWorldPatchSealOutcome {
  const schema = typeof input === "object" && input !== null ? Reflect.get(input, "schema") : null
  switch (schema) {
    case "goppi.task_world_patch_refusal.v1":
      return verifyTaskWorldPatchRefusal(input)
    case "goppi.task_world_patch_refusal.v2":
      return verify(LivePatchRefusalObject, "goppi:task-world-patch-refusal:v2", input)
    case "goppi.task_world_patch_seal.v2":
      return verifyTaskWorldLivePatchSeal(input)
    case "goppi.task_world_patch_seal.v3":
      return verifyTaskWorldExternalPatchSeal(input)
    default:
      return verifyTaskWorldPatchSeal(input)
  }
}

export function sealTaskWorldAttemptAcceptance(input: unknown): TaskWorldAttemptAcceptanceV1 {
  return verifyTaskWorldAttemptAcceptance(
    seal(AcceptanceObject, "goppi:task-world-attempt-acceptance:v1", input),
  )
}

/**
 * Checks the digest, the derived `acc-` ID and the evidence shape: an applied patch has a request,
 * loader and receipt; an apply failure has none; each evidence state carries only the verdict and
 * reason codes the shared verdict rules give it.
 */
export function verifyTaskWorldAttemptAcceptance(input: unknown): TaskWorldAttemptAcceptanceV1 {
  const record = verify(AcceptanceObject, "goppi:task-world-attempt-acceptance:v1", input)
  const applied = record.apply_status === "applied"
  const observed =
    record.evidence_state === "observed_verdict" || record.evidence_state === "observed_unknown"
  const runEvidence = [
    record.request_digest,
    record.workspace_inventory_digest,
    record.loader_source_sha256,
    record.process_receipt_digest,
    record.termination_reason,
  ]
  if (
    record.attempt_id !== taskWorldAttemptAcceptanceId(record) ||
    (record.stdout_text === null) !== (record.stdout_sha256 === null) ||
    (record.stderr_text === null) !== (record.stderr_sha256 === null) ||
    (record.stdout_text !== null && record.stdout_sha256 !== rawSha256(record.stdout_text)) ||
    (record.stderr_text !== null && record.stderr_sha256 !== rawSha256(record.stderr_text)) ||
    (record.evidence_state === "observed_verdict") !== (record.verdict !== "unknown") ||
    !evidenceNamesReason(record) ||
    (record.reason_code === "apply_no_files" && record.generation !== 0) ||
    (record.reason_code === "evaluation_attempts_exhausted" &&
      record.generation !== TASK_WORLD_ACCEPTANCE_GENERATIONS - 1) ||
    applied !== (record.evidence_state !== "not_run") ||
    applied !== (record.reason_code !== "apply_no_files") ||
    (applied
      ? runEvidence.some((value) => value === null)
      : [
          ...runEvidence,
          record.mount_check_digest,
          record.input_check_digest,
          record.exit_code,
          record.stdout_text,
          record.stderr_text,
        ].some((value) => value !== null)) ||
    (observed &&
      (record.mount_check_digest === null ||
        record.input_check_digest === null ||
        record.termination_reason !== "completed" ||
        record.exit_code !== 0 ||
        record.stdout_text === null ||
        record.stderr_text === null))
  )
    throw new TypeError("TASK_WORLD_ATTEMPT_ACCEPTANCE_INVALID")
  return record
}

export function sealTaskWorldAttemptAcceptanceV2(input: unknown): TaskWorldAttemptAcceptanceV2 {
  return verifyTaskWorldAttemptAcceptanceV2(
    seal(AcceptanceV2Object, "goppi:task-world-attempt-acceptance:v2", input),
  )
}

const EXERCISE_REASONS: ReadonlySet<TaskWorldAcceptanceRunReason> = new Set([
  "exercise_receipt_not_completed",
  "exercise_input_unverified",
  "exercise_output_unavailable",
])

/**
 * Checks the digest, the derived exercise and judge `acc-` IDs and the two-run evidence shape: an
 * applied patch has its exercise run; a judge ran only on an established observation, whose
 * inventory it names; only an observed judge run yields a verdict; an exercise reason leaves no
 * judge; exhaustion is the last generation's exercise or the last judge try; an apply failure has
 * neither run.
 */
export function verifyTaskWorldAttemptAcceptanceV2(input: unknown): TaskWorldAttemptAcceptanceV2 {
  const record = verify(AcceptanceV2Object, "goppi:task-world-attempt-acceptance:v2", input)
  const applied = record.apply_status === "applied"
  const { exercise, judge } = record
  const observed =
    record.evidence_state === "observed_verdict" || record.evidence_state === "observed_unknown"
  if (
    record.attempt_id !== taskWorldIsolatedAcceptanceId(record) ||
    (exercise !== null && exercise.attempt_id !== record.attempt_id) ||
    (judge === null) !== (record.judge_try === null) ||
    (judge !== null &&
      (record.judge_try === null ||
        judge.attempt_id !== taskWorldIsolatedJudgeAttemptId(record.attempt_id, record.judge_try) ||
        record.observation_inventory_digest === null ||
        judge.workspace_inventory_digest !== record.observation_inventory_digest ||
        !taskWorldJudgeTextConsistent(judge))) ||
    (judge !== null && exercise === null) ||
    (exercise !== null && exercise.emits_verdict_protocol !== null) ||
    (record.evidence_state === "observed_verdict") !== (record.verdict !== "unknown") ||
    !evidenceNamesReason(record) ||
    (EXERCISE_REASONS.has(record.reason_code) && judge !== null) ||
    (record.reason_code === "apply_no_files" && record.generation !== 0) ||
    // No start observed: the last generation's exercise, or the last judge try on its observation.
    (record.reason_code === "evaluation_attempts_exhausted" &&
      (judge === null
        ? record.generation !== TASK_WORLD_ACCEPTANCE_GENERATIONS - 1
        : record.judge_try !== TASK_WORLD_JUDGE_TRIES - 1)) ||
    applied !== (record.evidence_state !== "not_run") ||
    applied !== (record.reason_code !== "apply_no_files") ||
    applied !== (exercise !== null) ||
    (!applied && (record.observation_inventory_digest !== null || judge !== null)) ||
    (observed &&
      (judge === null ||
        judge.mount_check_digest === null ||
        judge.input_check_digest === null ||
        judge.process_receipt_digest === null ||
        judge.termination_reason !== "completed" ||
        judge.exit_code !== 0 ||
        judge.stdout_text === null ||
        judge.stderr_text === null))
  )
    throw new TypeError("TASK_WORLD_ATTEMPT_ACCEPTANCE_INVALID")
  return record
}

/** Verifies a stored acceptance record as the v1 or v2 record its schema names. */
export function verifyTaskWorldAttemptAcceptanceAny(input: unknown): TaskWorldAttemptAcceptance {
  return typeof input === "object" &&
    input !== null &&
    Reflect.get(input, "schema") === "goppi.task_world_attempt_acceptance.v2"
    ? verifyTaskWorldAttemptAcceptanceV2(input)
    : verifyTaskWorldAttemptAcceptance(input)
}

/** The lower-cased Docker executor codes, which an acceptance run also names an operational stop by. */
export const TaskWorldExecutorRefusalReasonSchema = TaskWorldAcceptanceRunReasonSchema.extract([
  "invalid_request",
  "input_limit",
  "docker_unavailable",
  "image_unavailable",
  "image_identity_mismatch",
  "attempt_in_progress",
  "attempt_conflict",
  "owner_alive",
  "foreign_owner",
  "recovery_in_progress",
  "container_identity_mismatch",
  "workspace_source_invalid",
  "controls_source_invalid",
  "gateway_unavailable",
  "test_source_invalid",
  "input_binding_mismatch",
  "input_check_incomplete",
  "mount_policy_mismatch",
  "resource_ownership_mismatch",
  "storage_failed",
  "aborted",
])

const EvaluationNotRunObject = z
  .object({
    schema: z.literal("goppi.task_world_evaluation_not_run.v1"),
    task_id: TaskWorldTaskIdSchema,
    test_id: TaskWorldTestIdSchema,
    policy_attempt_id: TaskWorldAttemptIdSchema,
    patch_seal_digest: Digest,
    acceptance_candidate_digest: Digest,
    generation: z
      .number()
      .int()
      .min(0)
      .max(TASK_WORLD_ACCEPTANCE_GENERATIONS - 1),
    attempt_id: TaskWorldAttemptAcceptanceIdSchema,
    reason_code: TaskWorldExecutorRefusalReasonSchema,
    content_digest: Digest,
  })
  .strict()

/**
 * The last evaluation call that the executor refused before it reserved the sealed patch's next
 * acceptance generation, by the executor's code: no Docker executable or daemon, no calibrated or
 * not the calibrated image, an invalid source, a stop signal, and the like. Without a journal a
 * refusal concludes nothing, retryable or not, so no acceptance record follows; this record only
 * names why the sealed patch has no run yet. The next refused call replaces it, and once that
 * generation is reserved it no longer applies. It is never a verdict.
 */
export const TaskWorldEvaluationNotRunSchema = EvaluationNotRunObject.readonly()
export type TaskWorldEvaluationNotRun = z.infer<typeof TaskWorldEvaluationNotRunSchema>

export function sealTaskWorldEvaluationNotRun(input: unknown): TaskWorldEvaluationNotRun {
  return verifyTaskWorldEvaluationNotRun(
    seal(EvaluationNotRunObject, "goppi:task-world-evaluation-not-run:v1", input),
  )
}

/**
 * Checks the digest and that the attempt is its generation's exercise `acc-` ID: only an
 * isolated-judge test starts a new generation, as the retired profile starts no run.
 */
export function verifyTaskWorldEvaluationNotRun(input: unknown): TaskWorldEvaluationNotRun {
  const record = verify(EvaluationNotRunObject, "goppi:task-world-evaluation-not-run:v1", input)
  if (record.attempt_id !== taskWorldIsolatedAcceptanceId(record))
    throw new TypeError("TASK_WORLD_EVALUATION_NOT_RUN_INVALID")
  return record
}

const VERDICT_REASONS: ReadonlySet<TaskWorldAcceptanceRunReason> = new Set([
  "verifier_accept",
  "verifier_reject",
  "verifier_unknown",
  "verifier_output_invalid",
])

/** The verdict and reason codes each evidence state admits under the shared verdict rules. */
function evidenceNamesReason(
  record: Readonly<{
    evidence_state: TaskWorldAttemptAcceptance["evidence_state"]
    verdict: TaskWorldAttemptAcceptance["verdict"]
    reason_code: TaskWorldAcceptanceRunReason
  }>,
): boolean {
  switch (record.evidence_state) {
    case "observed_verdict":
      return (
        (record.verdict === "accept" && record.reason_code === "verifier_accept") ||
        (record.verdict === "reject" && record.reason_code === "verifier_reject")
      )
    case "observed_unknown":
      return record.reason_code === "verifier_unknown"
    case "invalid_output":
      return record.reason_code === "verifier_output_invalid"
    case "recorded_without_output":
      return record.reason_code === "process_unavailable"
    case "operational_unknown":
      return !VERDICT_REASONS.has(record.reason_code) && record.reason_code !== "apply_no_files"
    case "not_run":
      return record.reason_code === "apply_no_files"
  }
}

/** Parses a public result and refuses state combinations no surface may show. */
export function verifyTaskWorldAttemptEvaluationResult(
  input: unknown,
): TaskWorldAttemptEvaluationResult {
  const value = TaskWorldAttemptEvaluationResultSchema.parse(input)
  if (
    new Set(value.refusals).size !== value.refusals.length ||
    !taskWorldAttemptEvaluationConsistent(
      value.execution_gate,
      value.patch_receipt,
      value.acceptance_run,
    ) ||
    (value.next_action === "evaluate_attempt" &&
      !taskWorldAttemptEvaluable(value.patch_receipt, value.acceptance_run)) ||
    (value.patch_receipt === "sealed") !== (value.evaluation_attempt_id !== null)
  )
    throw new TypeError("TASK_WORLD_ATTEMPT_EVALUATION_RESULT_INVALID")
  return value
}

export function taskWorldAttemptRawSha256(value: string | Buffer): string {
  return rawSha256(value)
}

function rawSha256(value: string | Buffer): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`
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
  if (actual !== calculateLengthPrefixedSha256([domain, canonicalJson(payload)]))
    throw new TypeError("TASK_WORLD_ATTEMPT_EVALUATION_DIGEST_INVALID")
  return value
}
