import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { OPENAI_COMPATIBLE_PROVIDER, PiModelIdSchema } from "./pi-provider.js"
import { RelativeProjectPathSchema } from "./relative-project-path.js"
import { TaskWorldTestIdSchema } from "./task-world-acceptance.js"
import {
  TASK_WORLD_EXTERNAL_SUBMISSION_ID_PATTERN,
  TASK_WORLD_PI_ATTEMPT_ID_PATTERN,
} from "./task-world-id.js"
import {
  TaskWorldAcceptanceRunSchema,
  TaskWorldAgentExecutionSchema,
  TaskWorldAttemptOutcomeSchema,
  TaskWorldExecutionGateSchema,
  TaskWorldModelExecutionSchema,
  TaskWorldPatchReceiptSchema,
  TaskWorldPolicyAttemptSchema,
  TaskWorldTaskIdSchema,
  taskWorldAttemptEvaluationConsistent,
} from "./task-world-task.js"

const Digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u)
/** Maximum path count in a task execution result and its agent-facing pages. */
export const TASK_WORLD_RESULT_PATH_LIMIT = 5_100
/** A pinned image repository digest, as an execution policy names its Pi and gateway images. */
export const TaskWorldImageRepoDigestSchema = z
  .string()
  .max(512)
  .regex(/^[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}$/u)
const Image = TaskWorldImageRepoDigestSchema
export const TaskWorldPiAttemptIdSchema = z.string().regex(TASK_WORLD_PI_ATTEMPT_ID_PATTERN)
export const TaskWorldExternalSubmissionIdSchema = z
  .string()
  .regex(TASK_WORLD_EXTERNAL_SUBMISSION_ID_PATTERN)
export const TaskWorldAttemptIdSchema = z.union([
  TaskWorldPiAttemptIdSchema,
  TaskWorldExternalSubmissionIdSchema,
])
/** The operator-declared grant's identifier; a host authorization record names it too. */
export const TaskWorldExecutionAuthorizationIdSchema = z.string().regex(/^grant-[a-f0-9]{32}$/u)
/** The Docker executor code a task-world result reports for a run it could not conclude. */
export const TaskWorldExecutorCodeSchema = z.string().regex(/^[A-Z][A-Z_]{0,63}$/u)

/**
 * The policy fields whose meaning a live policy (`task-world-execution-v2.ts`) shares unchanged.
 * Fields this version gives a fixture meaning (model, candidate identity, gateway source, network)
 * are declared by each version itself.
 */
export const TASK_WORLD_EXECUTION_POLICY_SHARED_FIELDS = {
  task_id: TaskWorldTaskIdSchema,
  test_id: TaskWorldTestIdSchema,
  attempt_id: TaskWorldPiAttemptIdSchema,
  task_intent_digest: Digest,
  task_created_digest: Digest,
  file_review_digest: Digest,
  selected_file_manifest_digest: Digest,
  workspace_content_digest: Digest,
  workspace_binding_digest: Digest,
  acceptance_candidate_digest: Digest,
  acceptance_seal_digest: Digest,
  calibration_result_digest: Digest,
  instruction_digest: Digest,
  allowed_write_paths: z.array(RelativeProjectPathSchema).min(1).max(5_000),
  allowed_new_paths: z.array(RelativeProjectPathSchema).max(100),
  pi_image_repo_digest: Image,
  gateway_image_repo_digest: Image,
  pi_version_claim: z.literal("declared_1_8_0_unverified"),
  image_identity: z.literal("declared_unverified"),
  tool_policy: z.literal("pi_1_8_0_local_tools_v1"),
  max_fresh_pi_attempts: z.literal(1),
  max_gateway_requests: z.number().int().min(1).max(100),
  max_gateway_request_bytes: z
    .number()
    .int()
    .min(1)
    .max(1024 * 1024),
  max_output_tokens: z.number().int().min(1).max(8192),
  workload_timeout_ms: z.number().int().min(1_000).max(600_000),
  max_reported_cost_usd: z.number().finite().positive().max(100),
  reported_cost_is_not_provider_billing_cap: z.literal(true),
  independent_acceptance: z.literal("local_controls_unverified"),
  merge_authority: z.literal("none"),
  content_digest: Digest,
} as const
const PolicyObject = z
  .object({
    schema: z.literal("goppi.task_world_execution_policy.v1"),
    ...TASK_WORLD_EXECUTION_POLICY_SHARED_FIELDS,
    model: PiModelIdSchema,
    candidate_uid: z.number().int().min(1).max(2_147_483_647),
    candidate_gid: z.number().int().min(0).max(2_147_483_647),
    gateway_source_digest: Digest,
    network_profile: z.literal("none_unix_socket_v1"),
  })
  .strict()
export const TaskWorldExecutionPolicySchema = PolicyObject.readonly()
export type TaskWorldExecutionPolicy = z.infer<typeof TaskWorldExecutionPolicySchema>

/** The grant fields a live grant shares unchanged; it adds its host binding. */
export const TASK_WORLD_EXECUTION_GRANT_SHARED_FIELDS = {
  task_id: TaskWorldTaskIdSchema,
  attempt_id: TaskWorldPiAttemptIdSchema,
  policy_digest: Digest,
  authorization_id: TaskWorldExecutionAuthorizationIdSchema,
  authorized_by: z.string().trim().min(1).max(256),
  authorized_at: z.string().datetime(),
  expires_at: z.string().datetime(),
  max_gateway_requests: z.number().int().min(1).max(100),
  max_reported_cost_usd: z.number().finite().positive().max(100),
  provenance: z.literal("operator_declared_unverified"),
  accepts_unverified_local_review: z.literal(true),
  reported_cost_is_not_provider_billing_cap: z.literal(true),
  content_digest: Digest,
} as const
const GrantObject = z
  .object({
    schema: z.literal("goppi.task_world_execution_grant.v1"),
    ...TASK_WORLD_EXECUTION_GRANT_SHARED_FIELDS,
  })
  .strict()
export const TaskWorldExecutionGrantSchema = GrantObject.readonly()
export type TaskWorldExecutionGrant = z.infer<typeof TaskWorldExecutionGrantSchema>

/** The claim fields a live claim shares unchanged; it adds its host authorization receipt. */
export const TASK_WORLD_EXECUTION_CLAIM_SHARED_FIELDS = {
  task_id: TaskWorldTaskIdSchema,
  attempt_id: TaskWorldPiAttemptIdSchema,
  policy_digest: Digest,
  grant_digest: Digest,
  claimed_at: z.string().datetime(),
  state: z.literal("consumed_before_dispatch"),
  provider_contact: z.literal("unknown_until_process_receipt"),
  authorization_source: z.literal("operator_declared_unverified"),
  dispatch_authority: z.literal("not_granted_by_claim"),
  producer_authenticity: z.literal("project_local_not_established"),
  content_digest: Digest,
} as const
const ClaimObject = z
  .object({
    schema: z.literal("goppi.task_world_execution_claim.v1"),
    ...TASK_WORLD_EXECUTION_CLAIM_SHARED_FIELDS,
  })
  .strict()
export const TaskWorldExecutionClaimSchema = ClaimObject.readonly()
export type TaskWorldExecutionClaim = z.infer<typeof TaskWorldExecutionClaimSchema>

export function taskWorldExecutionInstructionDigest(
  input: Readonly<{
    problem: string
    action: string
    expected: string
  }>,
): string {
  return calculateLengthPrefixedSha256([
    "goppi:task-world-execution-instruction:v1",
    canonicalJson({ problem: input.problem, action: input.action, expected: input.expected }),
  ])
}

/**
 * The one Pi stdin serialization of the three fields hashed by `instruction_digest`. It refuses
 * fields that no longer match the sealed digest instead of sending an unbound instruction.
 */
export function taskWorldExecutionInstructionText(
  input: Readonly<{ problem: string; action: string; expected: string }>,
  instructionDigest: string,
): string {
  if (taskWorldExecutionInstructionDigest(input) !== instructionDigest)
    throw new TypeError("TASK_WORLD_EXECUTION_INSTRUCTION_MISMATCH")
  return `Problem:\n${input.problem}\n\nAction:\n${input.action}\n\nExpected result:\n${input.expected}\n`
}

/** The pinned Pi 1.8 image must print exactly this line on stdout for `pi --version`. */
export const TASK_WORLD_PI_EXPECTED_VERSION = "1.8.0" as const
export const TASK_WORLD_PI_EXPECTED_VERSION_OUTPUT = `${TASK_WORLD_PI_EXPECTED_VERSION}\n` as const
export const TASK_WORLD_EXECUTION_MAX_GRANT_LIFETIME_MS = 24 * 60 * 60 * 1_000

export type TaskWorldExecutionGrantRefusal =
  | "grant_invalid"
  | "grant_conflict"
  | "grant_already_claimed"
  | "grant_not_yet_valid"
  | "grant_expired"

/** The grant's validity window, shared by the claim, the binding recheck and the task view. */
export function taskWorldExecutionGrantWindowRefusal(
  grant: Pick<TaskWorldExecutionGrant, "authorized_at" | "expires_at">,
  nowMs: number,
): "grant_not_yet_valid" | "grant_expired" | null {
  if (nowMs < Date.parse(grant.authorized_at)) return "grant_not_yet_valid"
  if (nowMs > Date.parse(grant.expires_at)) return "grant_expired"
  return null
}

/**
 * A grant names exactly this policy attempt and request limit, and a declared reported cost at most
 * the policy's: a declaration, not a limit, since no attempt measures reported cost.
 */
export function taskWorldExecutionGrantMatchesPolicy(
  policy: Pick<
    TaskWorldExecutionPolicy,
    "task_id" | "attempt_id" | "content_digest" | "max_gateway_requests" | "max_reported_cost_usd"
  >,
  grant: Pick<
    TaskWorldExecutionGrant,
    | "task_id"
    | "attempt_id"
    | "policy_digest"
    | "max_gateway_requests"
    | "max_reported_cost_usd"
    | "authorized_at"
    | "expires_at"
  >,
): boolean {
  const start = Date.parse(grant.authorized_at)
  const end = Date.parse(grant.expires_at)
  return (
    grant.task_id === policy.task_id &&
    grant.attempt_id === policy.attempt_id &&
    grant.policy_digest === policy.content_digest &&
    grant.max_gateway_requests === policy.max_gateway_requests &&
    grant.max_reported_cost_usd <= policy.max_reported_cost_usd &&
    start <= end &&
    end - start <= TASK_WORLD_EXECUTION_MAX_GRANT_LIFETIME_MS
  )
}

/**
 * The one grant decision for the claim writer and the read-only preclaim check: binding, an
 * earlier grant or claim, then the validity window. It performs no I/O and writes nothing.
 */
export function checkTaskWorldExecutionGrant(
  input: Readonly<{
    policy: TaskWorldExecutionPolicy
    grant: TaskWorldExecutionGrant
    storedGrant: TaskWorldExecutionGrant | null
    storedClaim: TaskWorldExecutionClaim | null
    nowMs: number
  }>,
): TaskWorldExecutionGrantRefusal | null {
  if (!taskWorldExecutionGrantMatchesPolicy(input.policy, input.grant)) return "grant_invalid"
  return taskWorldExecutionGrantStateRefusal(input)
}

/**
 * The tail of every grant decision once the grant is bound: an earlier grant or claim in the
 * project, then the validity window.
 */
export function taskWorldExecutionGrantStateRefusal(
  input: Readonly<{
    grant: Pick<TaskWorldExecutionGrant, "content_digest" | "authorized_at" | "expires_at">
    storedGrant: Pick<TaskWorldExecutionGrant, "content_digest"> | null
    storedClaim: Pick<TaskWorldExecutionClaim, "grant_digest"> | null
    nowMs: number
  }>,
): Exclude<TaskWorldExecutionGrantRefusal, "grant_invalid"> | null {
  const { grant } = input
  if (input.storedGrant !== null && input.storedGrant.content_digest !== grant.content_digest)
    return "grant_conflict"
  if (input.storedClaim !== null)
    return input.storedClaim.grant_digest === grant.content_digest
      ? "grant_already_claimed"
      : "grant_conflict"
  return taskWorldExecutionGrantWindowRefusal(grant, input.nowMs)
}

/**
 * `fixture` replays caller-supplied steps in the gateway; `openai_compatible` is a live attempt
 * against a user-declared HTTPS OpenAI-compatible endpoint; `external_submission` is a locally
 * prepared external patch submitted without calling any model.
 */
export const TaskWorldPiProviderKindSchema = z.enum([
  "fixture",
  OPENAI_COMPATIBLE_PROVIDER,
  "external_submission",
])
export type TaskWorldPiProviderKind = z.infer<typeof TaskWorldPiProviderKindSchema>

/**
 * Every reason a preclaim check, claim or run refuses to start an attempt, and every reason a
 * recovery is refused or, for `attempt_root_invalid`, could not derive the delta.
 */
export const TaskWorldExecutionRefusalSchema = z.enum([
  "execution_evidence_invalid",
  "policy_missing",
  "grant_invalid",
  "grant_conflict",
  "grant_already_claimed",
  "grant_not_yet_valid",
  "grant_expired",
  "task_not_ready",
  "attempt_conflict",
  "candidate_identity_unsupported",
  "attempt_root_invalid",
  "request_invalid",
  "credential_missing",
  "credential_invalid",
  "provider_profile_not_enabled",
  "docker_unavailable",
  "pi_image_unavailable",
  "pi_image_mismatch",
  "gateway_image_unavailable",
  "gateway_image_mismatch",
  "pi_version_mismatch",
  "pi_version_unobserved",
  "pi_version_probe_exhausted",
  "pi_version_unavailable",
  "attempt_not_journaled",
  "attempt_owner_alive",
  "attempt_owner_other_host",
])
export type TaskWorldExecutionRefusal = z.infer<typeof TaskWorldExecutionRefusalSchema>

const CheckState = z.enum(["observed", "declared", "not_required", "unavailable", "not_checked"])
const ImageCheck = z.object({ state: CheckState, image_id: Digest.nullable() }).strict().readonly()
const Refusals = z.array(TaskWorldExecutionRefusalSchema).max(32)

const ReadinessObject = z
  .object({
    schema: z.literal("goppi.task_world_execution_readiness.v1"),
    task_id: TaskWorldTaskIdSchema,
    attempt_id: TaskWorldPiAttemptIdSchema.nullable(),
    provider: TaskWorldPiProviderKindSchema,
    status: z.enum(["ready", "refused"]),
    checks: z
      .object({
        policy: CheckState,
        grant: CheckState,
        attempt_inputs: CheckState,
        pi_image: ImageCheck,
        gateway_image: ImageCheck,
        pi_version: z
          .object({
            state: CheckState,
            expected: z.literal(TASK_WORLD_PI_EXPECTED_VERSION),
            observed: z.literal(TASK_WORLD_PI_EXPECTED_VERSION).nullable(),
            probe_attempt_id: z
              .string()
              .regex(/^pv-[a-f0-9]{32}$/u)
              .nullable(),
            probe_record: z.enum(["created", "reused", "none"]),
          })
          .strict()
          .readonly(),
        credential: z
          .object({
            state: CheckState,
            /** `not_checked`: the policy or grant was refused first, so nothing was read. */
            readiness: z.enum(["not_required", "not_checked", "ready", "missing", "invalid"]),
          })
          .strict()
          .readonly(),
      })
      .strict()
      .readonly(),
    refusals: Refusals,
    grant_consumed: z.literal(false),
    provider_contact: z.literal("none"),
  })
  .strict()
/** A preclaim observation. It never writes a grant or claim and never contacts a provider. */
export const TaskWorldExecutionReadinessSchema = ReadinessObject.readonly()
export type TaskWorldExecutionReadiness = z.infer<typeof TaskWorldExecutionReadinessSchema>

export function verifyTaskWorldExecutionReadiness(input: unknown): TaskWorldExecutionReadiness {
  const value = TaskWorldExecutionReadinessSchema.parse(input)
  if (
    (value.status === "ready") !== (value.refusals.length === 0) ||
    new Set(value.refusals).size !== value.refusals.length
  )
    throw new TypeError("TASK_WORLD_EXECUTION_READINESS_INVALID")
  return value
}

const LedgerSummary = z
  .object({
    admitted: z.number().int().min(0),
    forwarded: z.number().int().min(0),
    upstream_completed: z.number().int().min(0),
    unknown_after_forward: z.number().int().min(0),
    rejected_before_forward: z.number().int().min(0),
    rejected_after_deadline: z.number().int().min(0),
    unresolved: z.number().int().min(0),
    deadline_reached: z.boolean(),
  })
  .strict()
  .readonly()

/** How the Docker journal records the attempt's containers were cleaned up. */
export const TaskWorldAttemptCleanupSchema = z.enum([
  "not_started",
  "removed",
  "pending",
  "retained_for_operator",
  "unknown",
])
/** The caller's answer to the binding check made before the candidate container started. */
export const TaskWorldAttemptBindingCheckSchema = z.enum([
  "caller_confirmed",
  "caller_rejected",
  "caller_timeout",
  "caller_error",
  "caller_aborted",
  "not_supplied",
  "not_reached",
])
/** The attempt copy's delta. Its paths are the candidate's choice, and it is never attributed. */
export const TaskWorldAttemptDeltaSchema = z
  .object({
    status: z.enum([
      "not_recorded",
      "no_changes_observed",
      "unattributed_workspace_delta",
      "unavailable",
    ]),
    scope: z.enum(["not_evaluated", "within_allowed_paths", "scope_violation"]),
    changed_paths: z.array(RelativeProjectPathSchema).max(TASK_WORLD_RESULT_PATH_LIMIT),
    scope_violations: z.array(RelativeProjectPathSchema).max(TASK_WORLD_RESULT_PATH_LIMIT),
  })
  .strict()
  .readonly()
/** The gateway ledger the attempt's collector read: request counts only, never bodies. */
export const TaskWorldAttemptLedgerSchema = z
  .object({
    status: z.enum(["not_recorded", "collected", "absent", "unavailable"]),
    summary: LedgerSummary.nullable(),
  })
  .strict()
  .readonly()

const AttemptResultObject = z
  .object({
    schema: z.literal("goppi.task_world_pi_attempt_result.v1"),
    operation: z.enum(["run", "recover"]),
    task_id: TaskWorldTaskIdSchema,
    attempt_id: TaskWorldAttemptIdSchema.nullable(),
    provider: TaskWorldPiProviderKindSchema.nullable(),
    execution_gate: TaskWorldExecutionGateSchema,
    refusals: Refusals,
    /** `inputs_unavailable`: the claim was written but the attempt copy could not be prepared. */
    execution: z.enum([
      "not_called",
      "inputs_unavailable",
      "observed",
      "recorded",
      "recovered",
      "unavailable",
    ]),
    executor_code: TaskWorldExecutorCodeSchema.nullable(),
    /** Why the executor was unavailable, where its code alone does not say: a closed code (#365). */
    executor_detail: TaskWorldExecutorCodeSchema.optional(),
    outcome: TaskWorldAttemptOutcomeSchema.nullable(),
    exit_code: z.number().int().nullable(),
    binding_check: TaskWorldAttemptBindingCheckSchema.nullable(),
    cleanup: TaskWorldAttemptCleanupSchema,
    delta: TaskWorldAttemptDeltaSchema,
    ledger: TaskWorldAttemptLedgerSchema,
    policy_attempt: TaskWorldPolicyAttemptSchema,
    agent_execution: TaskWorldAgentExecutionSchema,
    model_execution: TaskWorldModelExecutionSchema,
    attribution: z.literal("unattributed"),
    patch_receipt: TaskWorldPatchReceiptSchema,
    acceptance_run: TaskWorldAcceptanceRunSchema,
  })
  .strict()
/** One run or recovery read back from the Docker journal; a delta is never attributed to Pi. */
export const TaskWorldPiAttemptResultSchema = AttemptResultObject.readonly()
export type TaskWorldPiAttemptResult = z.infer<typeof TaskWorldPiAttemptResultSchema>

/** Parses a run or recovery result and refuses evaluation states its execution gate cannot show. */
export function verifyTaskWorldPiAttemptResult(input: unknown): TaskWorldPiAttemptResult {
  const value = TaskWorldPiAttemptResultSchema.parse(input)
  if (
    !taskWorldAttemptEvaluationConsistent(
      value.execution_gate,
      value.patch_receipt,
      value.acceptance_run,
    )
  )
    throw new TypeError("TASK_WORLD_PI_ATTEMPT_RESULT_INVALID")
  return value
}

export function sealTaskWorldExecutionPolicy(input: unknown): TaskWorldExecutionPolicy {
  return verifyTaskWorldExecutionPolicy(
    sealTaskWorldExecutionRecord(PolicyObject, "goppi:task-world-execution-policy:v1", input),
  )
}

export function verifyTaskWorldExecutionPolicy(input: unknown): TaskWorldExecutionPolicy {
  return verifyTaskWorldExecutionWriteRoster(
    verifyTaskWorldExecutionRecord(PolicyObject, "goppi:task-world-execution-policy:v1", input),
  )
}

/** Both write rosters are sorted and unique, and no new path is also an existing one. */
export function verifyTaskWorldExecutionWriteRoster<
  T extends Pick<TaskWorldExecutionPolicy, "allowed_write_paths" | "allowed_new_paths">,
>(value: T): T {
  if (taskWorldExecutionWriteRosterRefusal(value) !== null)
    throw new TypeError("TASK_WORLD_EXECUTION_WRITE_ROSTER_INVALID")
  return value
}

/**
 * The one write-roster rule, naming what breaks it: both rosters sorted without duplicates, and no
 * new path that is already a write path.
 */
export function taskWorldExecutionWriteRosterRefusal(
  value: Pick<TaskWorldExecutionPolicy, "allowed_write_paths" | "allowed_new_paths">,
):
  | "allowed_write_paths_invalid"
  | "allowed_new_path_duplicate"
  | "allowed_new_paths_unsorted"
  | "allowed_new_path_selected"
  | null {
  const sorted = (paths: readonly string[]) =>
    canonicalJson(paths) === canonicalJson([...paths].sort())
  if (
    new Set(value.allowed_write_paths).size !== value.allowed_write_paths.length ||
    !sorted(value.allowed_write_paths)
  )
    return "allowed_write_paths_invalid"
  if (new Set(value.allowed_new_paths).size !== value.allowed_new_paths.length)
    return "allowed_new_path_duplicate"
  if (!sorted(value.allowed_new_paths)) return "allowed_new_paths_unsorted"
  if (value.allowed_new_paths.some((path) => value.allowed_write_paths.includes(path)))
    return "allowed_new_path_selected"
  return null
}

export function sealTaskWorldExecutionGrant(input: unknown): TaskWorldExecutionGrant {
  return verifyTaskWorldExecutionGrant(
    sealTaskWorldExecutionRecord(GrantObject, "goppi:task-world-execution-grant:v1", input),
  )
}

export function verifyTaskWorldExecutionGrant(input: unknown): TaskWorldExecutionGrant {
  return verifyTaskWorldExecutionRecord(GrantObject, "goppi:task-world-execution-grant:v1", input)
}

export function sealTaskWorldExecutionClaim(input: unknown): TaskWorldExecutionClaim {
  return verifyTaskWorldExecutionClaim(
    sealTaskWorldExecutionRecord(ClaimObject, "goppi:task-world-execution-claim:v1", input),
  )
}

export function verifyTaskWorldExecutionClaim(input: unknown): TaskWorldExecutionClaim {
  return verifyTaskWorldExecutionRecord(ClaimObject, "goppi:task-world-execution-claim:v1", input)
}

/**
 * Seals one execution record: its content digest is the domain-separated digest of every other
 * field. Each record version names its own domain. @internal For execution record contracts.
 */
export function sealTaskWorldExecutionRecord<T extends z.ZodObject<z.ZodRawShape>>(
  schema: T,
  domain: string,
  input: unknown,
): z.infer<T> {
  const payload = schema.omit({ content_digest: true }).parse(input)
  return verifyTaskWorldExecutionRecord(schema, domain, {
    ...payload,
    content_digest: calculateLengthPrefixedSha256([domain, canonicalJson(payload)]),
  })
}

/** Parses one execution record and checks its content digest. @internal */
export function verifyTaskWorldExecutionRecord<T extends z.ZodObject<z.ZodRawShape>>(
  schema: T,
  domain: string,
  input: unknown,
): z.infer<T> {
  const value = schema.parse(input)
  const { content_digest: actual, ...payload } = value
  if (actual !== calculateLengthPrefixedSha256([domain, canonicalJson(payload)]))
    throw new TypeError("TASK_WORLD_EXECUTION_DIGEST_INVALID")
  return value
}
