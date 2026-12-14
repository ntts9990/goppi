import { randomBytes } from "node:crypto"
import { lstatSync } from "node:fs"

import { z } from "zod"
import { RelativeProjectPathSchema } from "../../contracts/relative-project-path.js"
import { TaskWorldTestIdSchema } from "../../contracts/task-world-acceptance.js"
import {
  checkTaskWorldExecutionGrant,
  sealTaskWorldExecutionPolicy,
  type TaskWorldExecutionClaim,
  type TaskWorldExecutionGrant,
  type TaskWorldExecutionGrantRefusal,
  TaskWorldExecutionGrantSchema,
  type TaskWorldExecutionPolicy,
  taskWorldExecutionInstructionDigest,
  verifyTaskWorldExecutionGrant,
} from "../../contracts/task-world-execution.js"
import {
  checkTaskWorldExecutionGrantV2,
  type TaskWorldExecutionClaimV2,
  type TaskWorldExecutionGrantV2,
  type TaskWorldExecutionGrantV2Refusal,
  type TaskWorldLiveExecutionPolicy,
  taskWorldLivePolicyModelRetired,
  verifyTaskWorldExecutionGrantV2,
} from "../../contracts/task-world-execution-v2.js"
import {
  type TaskWorldHostAuthorizationReceipt,
  type TaskWorldHostAuthorizationUnknownCause,
  type TaskWorldHostBinding,
  taskWorldHostAuthorizationReceipt,
} from "../../contracts/task-world-host-authorization.js"
import {
  createTaskWorldTaskFileManifest,
  TaskWorldTaskIdSchema,
  type TaskWorldTaskIntent,
  type TaskWorldTaskView,
} from "../../contracts/task-world-task.js"
import { isMissing } from "../../project/private-filesystem.js"
import { type DockerDaemonBinding, hasDockerAttemptState } from "../../runtime/docker-store.js"
import {
  type DockerUserNamespace,
  dockerHostUserSupported,
} from "../../runtime/docker-user-namespace.js"
import { openTaskWorldAcceptanceStore } from "../../runtime/task-world-acceptance-store.js"
import { openTaskWorldCalibrationStore } from "../../runtime/task-world-calibration-store.js"
import {
  isTaskWorldExecutionPolicyConflict,
  openTaskWorldExecutionStore,
  type TaskWorldExecutionStored,
  taskWorldExecutionGrantErrorRefusal,
} from "../../runtime/task-world-execution-store.js"
import {
  openTaskWorldHostAuthorizationStore,
  type TaskWorldHostAuthorizationResult,
  type TaskWorldHostAuthorizationStore,
} from "../../runtime/task-world-host-authorization-store.js"
import {
  taskWorldPiGatewaySource,
  taskWorldPiGatewaySourceDigest,
} from "../../runtime/task-world-pi-gateway-source.js"
import { openTaskWorldTaskStore } from "../../runtime/task-world-task-store.js"
import { readTaskWorldTask } from "./task-service.js"

const Image = z
  .string()
  .max(512)
  .regex(/^[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}$/u)
const Request = z
  .object({
    project_root: z.string().min(1),
    task_id: TaskWorldTaskIdSchema,
    test_id: TaskWorldTestIdSchema,
    pi_image_repo_digest: Image,
    gateway_image_repo_digest: Image,
    model: z.enum(["glm-5.3-flash", "glm-5.3"]),
    allowed_new_paths: z.array(RelativeProjectPathSchema).max(100).default([]),
    max_gateway_requests: z.number().int().min(1).max(100),
    max_gateway_request_bytes: z
      .number()
      .int()
      .min(1)
      .max(1024 * 1024),
    max_output_tokens: z.number().int().min(1).max(8192),
    workload_timeout_ms: z.number().int().min(1_000).max(600_000),
    max_reported_cost_usd: z.number().finite().positive().max(100),
  })
  .strict()
const ClaimRequest = z
  .object({
    project_root: z.string().min(1),
    task_id: TaskWorldTaskIdSchema,
    grant: TaskWorldExecutionGrantSchema,
  })
  .strict()

export class TaskWorldExecutionPolicyError extends Error {
  constructor(
    readonly code:
      | "acceptance_not_ready"
      | "host_unsupported"
      | "policy_conflict"
      | TaskWorldExecutionClaimRefusal,
  ) {
    super(code)
    this.name = "TaskWorldExecutionPolicyError"
  }
}

/** Every reason the claim, and the read-only preclaim check before it, refuses a grant. */
export type TaskWorldExecutionClaimRefusal =
  | "policy_missing"
  | TaskWorldExecutionGrantRefusal
  | "task_not_ready"
  | "attempt_conflict"

export type TaskWorldExecutionClaimFacts = Readonly<{
  stored: TaskWorldExecutionStored
  /** Null when the supplied grant fails its sealed digest. */
  grant: TaskWorldExecutionGrant | null
  nowMs: number
  taskReady: boolean
  attemptStateExists: boolean
}>

/** The single claim admission decision; it performs no I/O and writes nothing. */
export function taskWorldExecutionClaimRefusal(
  facts: TaskWorldExecutionClaimFacts,
): TaskWorldExecutionClaimRefusal | null {
  const policy = facts.stored.policy
  if (policy === null) return "policy_missing"
  if (facts.grant === null) return "grant_invalid"
  return taskWorldExecutionAdmissionRefusal(
    checkTaskWorldExecutionGrant({
      policy,
      grant: facts.grant,
      storedGrant: facts.stored.grant,
      storedClaim: facts.stored.claim,
      nowMs: facts.nowMs,
    }),
    facts,
  )
}

/** After the grant decision, every claim requires a ready task and no attempt state yet. */
function taskWorldExecutionAdmissionRefusal<R extends string>(
  grantRefusal: R | null,
  facts: Readonly<{ taskReady: boolean; attemptStateExists: boolean }>,
): R | "task_not_ready" | "attempt_conflict" | null {
  if (grantRefusal !== null) return grantRefusal
  if (!facts.taskReady) return "task_not_ready"
  if (facts.attemptStateExists) return "attempt_conflict"
  return null
}

/**
 * Reads the claim inputs once, without writing, and applies the claim decision. The claim calls
 * this immediately before writing; the preclaim check calls it to refuse for the same reason.
 */
export async function checkTaskWorldExecutionClaim(
  projectRoot: string,
  taskId: string,
  grantInput: unknown,
): Promise<
  Readonly<{
    stored: TaskWorldExecutionStored
    grant: TaskWorldExecutionGrant | null
    refusal: TaskWorldExecutionClaimRefusal | null
  }>
> {
  let grant: TaskWorldExecutionGrant | null
  try {
    grant = verifyTaskWorldExecutionGrant(grantInput)
  } catch {
    grant = null
  }
  const stored = await (await openTaskWorldExecutionStore(projectRoot, taskId)).inspect()
  const policy = stored.policy
  const current = policy === null ? null : await readTaskWorldTask(projectRoot, taskId, true)
  const refusal = taskWorldExecutionClaimRefusal({
    stored,
    grant,
    nowMs: Date.now(),
    taskReady: taskWorldTaskReadyForExecution(current),
    attemptStateExists:
      policy !== null && (await hasDockerAttemptState(projectRoot, policy.attempt_id)),
  })
  return { stored, grant, refusal }
}

/** Current workspace, file review and local calibration: what a claim and its recheck require. */
export function taskWorldTaskReadyForExecution(view: TaskWorldTaskView | null): boolean {
  return (
    view?.workspace_integrity === "matches_record" &&
    view.content_review === "declared_acceptable_current" &&
    view.independent_acceptance === "controls_match_local_unverified"
  )
}

/**
 * This process creates the attempt copy and hands it to the candidate user, so the candidate
 * must be this user with a nonzero group it belongs to. Policy preparation and the preclaim
 * check apply the same rule, so no policy is sealed that this host could never run. The policy
 * records this host identity; on a rootless daemon the candidate runs as container 0:0, which is
 * this user, so there the group must be the effective group (`dockerHostUserSupported`). Policy
 * preparation does not contact Docker and checks the rootful form; the preclaim check knows the
 * daemon and passes its namespace.
 */
export function taskWorldCandidateIdentitySupported(
  uid: number,
  gid: number,
  namespace: DockerUserNamespace = "host",
): boolean {
  return dockerHostUserSupported({ uid, gid }, namespace)
}

/**
 * The task records a fixture or live policy binds, read once its task and acceptance are ready:
 * a current reviewed workspace, then a sealed acceptance test whose controls matched locally.
 */
export async function readTaskWorldExecutionPolicyBasis(
  projectRoot: string,
  taskId: string,
  testId: string,
): Promise<
  | Readonly<{
      state: "ready"
      intent: TaskWorldTaskIntent
      fields: TaskWorldExecutionPolicyBasisFields
    }>
  | Readonly<{
      state: "refused"
      refusal: "task_not_found" | "task_not_ready" | "acceptance_not_ready"
    }>
> {
  const current = await readTaskWorldTask(projectRoot, taskId, true)
  if (current === null) return { state: "refused", refusal: "task_not_found" }
  if (
    current.workspace_integrity !== "matches_record" ||
    current.content_review !== "declared_acceptable_current"
  )
    return { state: "refused", refusal: "task_not_ready" }
  if (current.independent_acceptance !== "controls_match_local_unverified")
    return { state: "refused", refusal: "acceptance_not_ready" }
  const task = await (await openTaskWorldTaskStore(projectRoot, taskId)).inspect()
  if (task?.created == null || task.fileReview === null)
    return { state: "refused", refusal: "task_not_ready" }
  const acceptance = await (
    await openTaskWorldAcceptanceStore(projectRoot, taskId, testId)
  ).inspect()
  const calibration = await (
    await openTaskWorldCalibrationStore(projectRoot, taskId, testId)
  ).inspect()
  if (
    acceptance.candidate === null ||
    acceptance.seal === null ||
    calibration.result?.status !== "controls_match_local_unverified"
  )
    return { state: "refused", refusal: "acceptance_not_ready" }
  return {
    state: "ready",
    intent: task.intent,
    fields: {
      task_id: taskId,
      test_id: testId,
      task_intent_digest: task.intent.content_digest,
      task_created_digest: task.created.content_digest,
      file_review_digest: task.fileReview.content_digest,
      selected_file_manifest_digest: createTaskWorldTaskFileManifest(task.intent, task.created)
        .content_digest,
      workspace_content_digest: task.created.workspace.content_digest,
      workspace_binding_digest: task.created.workspace.workspace_binding_digest,
      acceptance_candidate_digest: acceptance.candidate.content_digest,
      acceptance_seal_digest: acceptance.seal.content_digest,
      calibration_result_digest: calibration.result.content_digest,
      instruction_digest: taskWorldExecutionInstructionDigest(task.intent),
      allowed_write_paths: task.intent.selected_files.map((file) => file.path).sort(),
    },
  }
}

/** The policy fields every version derives the same way from the task's records. */
export type TaskWorldExecutionPolicyBasisFields = Readonly<
  Pick<
    TaskWorldExecutionPolicy,
    | "task_id"
    | "test_id"
    | "task_intent_digest"
    | "task_created_digest"
    | "file_review_digest"
    | "selected_file_manifest_digest"
    | "workspace_content_digest"
    | "workspace_binding_digest"
    | "acceptance_candidate_digest"
    | "acceptance_seal_digest"
    | "calibration_result_digest"
    | "instruction_digest"
    | "allowed_write_paths"
  >
>

/** Binds one future Pi attempt without disclosing credentials or granting candidate access. */
export async function prepareTaskWorldExecutionPolicy(
  input: unknown,
): Promise<TaskWorldExecutionPolicy> {
  const request = Request.parse(input)
  const basis = await readTaskWorldExecutionPolicyBasis(
    request.project_root,
    request.task_id,
    request.test_id,
  )
  if (basis.state === "refused")
    throw new TaskWorldExecutionPolicyError(
      basis.refusal === "task_not_found" ? "task_not_ready" : basis.refusal,
    )
  let workspace: ReturnType<typeof lstatSync>
  try {
    workspace = lstatSync(basis.intent.workspace_path)
  } catch (cause) {
    if (isMissing(cause)) throw new TaskWorldExecutionPolicyError("task_not_ready")
    throw cause
  }
  if (
    !workspace.isDirectory() ||
    workspace.isSymbolicLink() ||
    !taskWorldCandidateIdentitySupported(workspace.uid, workspace.gid)
  )
    throw new TaskWorldExecutionPolicyError("host_unsupported")
  const uid = workspace.uid
  const store = await openTaskWorldExecutionStore(request.project_root, request.task_id)
  const existing = await store.inspect()
  const attemptId = existing.policy?.attempt_id ?? `pi-${randomBytes(16).toString("hex")}`
  const gatewaySource = taskWorldPiGatewaySource({
    taskId: request.task_id,
    attemptId,
    model: request.model,
    candidateUid: uid,
    maxRequests: request.max_gateway_requests,
    maxRequestBytes: request.max_gateway_request_bytes,
    maxOutputTokens: request.max_output_tokens,
  })
  const policy = sealTaskWorldExecutionPolicy({
    schema: "goppi.task_world_execution_policy.v1",
    ...basis.fields,
    attempt_id: attemptId,
    allowed_new_paths: [...request.allowed_new_paths].sort(),
    pi_image_repo_digest: request.pi_image_repo_digest,
    gateway_image_repo_digest: request.gateway_image_repo_digest,
    pi_version_claim: "declared_1_8_0_unverified",
    image_identity: "declared_unverified",
    model: request.model,
    candidate_uid: uid,
    candidate_gid: workspace.gid,
    gateway_source_digest: taskWorldPiGatewaySourceDigest(gatewaySource),
    network_profile: "none_unix_socket_v1",
    tool_policy: "pi_1_8_0_local_tools_v1",
    max_fresh_pi_attempts: 1,
    max_gateway_requests: request.max_gateway_requests,
    max_gateway_request_bytes: request.max_gateway_request_bytes,
    max_output_tokens: request.max_output_tokens,
    workload_timeout_ms: request.workload_timeout_ms,
    max_reported_cost_usd: request.max_reported_cost_usd,
    reported_cost_is_not_provider_billing_cap: true,
    independent_acceptance: "local_controls_unverified",
    merge_authority: "none",
  })
  if (existing.policy !== null && existing.policy.content_digest !== policy.content_digest)
    throw new TaskWorldExecutionPolicyError("policy_conflict")
  try {
    await store.publishPolicy(policy)
  } catch (cause) {
    // A live policy already reserved this task's attempt.
    if (isTaskWorldExecutionPolicyConflict(cause))
      throw new TaskWorldExecutionPolicyError("policy_conflict")
    throw cause
  }
  return policy
}

/** Fresh preclaim check; the Docker attempt owner rechecks again before creating a container. */
export async function claimTaskWorldExecutionGrant(
  input: unknown,
): Promise<TaskWorldExecutionClaim> {
  const request = ClaimRequest.parse(input)
  const checked = await checkTaskWorldExecutionClaim(
    request.project_root,
    request.task_id,
    request.grant,
  )
  if (checked.refusal !== null) throw new TaskWorldExecutionPolicyError(checked.refusal)
  const grant = checked.grant
  if (grant === null) throw new TaskWorldExecutionPolicyError("grant_invalid")
  const store = await openTaskWorldExecutionStore(request.project_root, request.task_id)
  let state: Awaited<ReturnType<typeof store.claimGrant>>
  try {
    state = await store.claimGrant(grant)
  } catch (cause) {
    const refusal = taskWorldExecutionGrantErrorRefusal(cause)
    if (refusal !== undefined) throw new TaskWorldExecutionPolicyError(refusal)
    throw cause
  }
  if (state === "already_claimed") throw new TaskWorldExecutionPolicyError("grant_already_claimed")
  const after = await store.inspect()
  if (after.claim === null) throw new TaskWorldExecutionPolicyError("grant_already_claimed")
  return after.claim
}

/**
 * Every reason a live claim refuses. Beyond the v1 claim refusals:
 * - `policy_model_retired` (the grant decision's): the live policy names a model this build no
 *   longer starts; it is read and verified but never claimed, so only a new task can run. An
 *   unclaimed one is refused before the grant, host or task is read.
 * - `candidate_identity_unsupported`: the observed operator is the dedicated candidate identity.
 * - `host_binding_mismatch`: another operator UID, host or Docker daemon than the policy and grant
 *   bind, or a MAC that does not verify under this account's host key.
 * - `host_unsupported`: this platform or account has no host authorization state.
 * - `authorization_state_unknown`: the host records or key cannot be trusted; `host_state` names
 *   why and, when known, where.
 * - `claim_unrecorded_after_consumption`: this call acquired the host authorization, so the grant
 *   is irrevocably consumed, but the project claim was not recorded. Preserve the evidence and
 *   diagnose; the attempt needs a new task or authorization, never a retry of this grant.
 */
export type TaskWorldExecutionClaimV2Refusal =
  | "policy_missing"
  | TaskWorldExecutionGrantV2Refusal
  | "task_not_ready"
  | "attempt_conflict"
  | "host_unsupported"
  | "authorization_state_unknown"
  | "claim_unrecorded_after_consumption"

/** A refused live claim or claim check. */
export type TaskWorldExecutionClaimV2Refused = Readonly<{
  state: "refused"
  refusal: TaskWorldExecutionClaimV2Refusal
  /**
   * Whether this call consumed the grant: true only once its own host acquisition succeeded.
   * A `grant_already_claimed` grant was consumed earlier, not by this call.
   */
  grant_consumed: boolean
  /** For `authorization_state_unknown`: the cause and the account-home-relative location. */
  host_state?: Readonly<{ cause: TaskWorldHostAuthorizationUnknownCause; location?: string }>
  /** For `claim_unrecorded_after_consumption`: the two host records this call created. */
  host_authorization?: TaskWorldHostAuthorizationReceipt
  /** For `claim_unrecorded_after_consumption`: the failure's error code, when it has one. */
  failure_code?: string
}>

export type TaskWorldExecutionClaimV2Result =
  | Readonly<{ state: "claimed"; claim: TaskWorldExecutionClaimV2 }>
  | TaskWorldExecutionClaimV2Refused

/** A live grant the claim decision admits, with the facts that decision used. */
export type TaskWorldExecutionClaimV2Admission = Readonly<{
  state: "admissible"
  policy: TaskWorldLiveExecutionPolicy
  grant: TaskWorldExecutionGrantV2
  /** The observed binding, the host key's verifier and the instant the decision was made at. */
  decided: Readonly<{
    observed: TaskWorldHostBinding
    verifyHostBindingMac: (message: string, mac: string) => boolean
    nowMs: number
  }>
}>

const ClaimV2Request = z
  .object({
    project_root: z.string().min(1),
    task_id: TaskWorldTaskIdSchema,
    grant: z.unknown(),
  })
  .strict()

/**
 * The live claim decision without acquiring or writing anything: the live policy reread, the
 * observed binding and this account's host key, the grant decision, task readiness and no attempt
 * state yet. A run's preflight calls it, so a grant it refuses stays unconsumed; the claim calls it
 * again immediately before acquiring. No refusal here consumes the grant.
 */
export async function checkTaskWorldExecutionClaimV2(
  input: Readonly<{
    project_root: string
    task_id: string
    grant: unknown
    daemon: DockerDaemonBinding
  }>,
  hostStore: TaskWorldHostAuthorizationStore = openTaskWorldHostAuthorizationStore(),
): Promise<TaskWorldExecutionClaimV2Admission | TaskWorldExecutionClaimV2Refused> {
  const request = ClaimV2Request.parse({
    project_root: input.project_root,
    task_id: input.task_id,
    grant: input.grant,
  })
  let grant: TaskWorldExecutionGrantV2 | null
  try {
    grant = verifyTaskWorldExecutionGrantV2(request.grant)
  } catch {
    grant = null
  }
  const store = await openTaskWorldExecutionStore(request.project_root, request.task_id)
  const stored = await store.inspectV2()
  const policy = stored.policy
  if (policy === null) return refused("policy_missing")
  // No grant, host or task state can make a retired model's policy run, so an unclaimed one is
  // refused first; a recorded claim keeps the grant decision's own answer.
  if (stored.claim === null && taskWorldLivePolicyModelRetired(policy))
    return refused("policy_model_retired")
  if (grant === null) return refused("grant_invalid")
  const observed = hostStore.observeBinding(input.daemon)
  if (observed.state === "unsupported_host") return refused("host_unsupported")
  const verifier = await hostStore.verifyBinding()
  if (verifier.state !== "ready") return hostRefusal(verifier)
  const current = await readTaskWorldTask(request.project_root, request.task_id, true)
  const decided = {
    observed: observed.binding,
    verifyHostBindingMac: verifier.verify,
    nowMs: Date.now(),
  }
  const refusal = taskWorldExecutionAdmissionRefusal(
    checkTaskWorldExecutionGrantV2({
      policy,
      grant,
      ...decided,
      storedGrant: stored.grant,
      storedClaim: stored.claim,
    }),
    {
      taskReady: taskWorldTaskReadyForExecution(current),
      attemptStateExists: await hasDockerAttemptState(request.project_root, policy.attempt_id),
    },
  )
  if (refusal !== null) return refused(refusal)
  return { state: "admissible", policy, grant, decided }
}

/**
 * Claims a live grant once per operator UID, host and Docker daemon. It rereads the live policy,
 * rechecks task readiness, decides (`checkTaskWorldExecutionClaimV2`), then acquires both host
 * records before the project claim.
 *
 * Dispatch authority comes only from this call's own `acquired` host judgment, returned as
 * `claimed`; never from a claim file read later, which any copy or restore can carry. An earlier
 * acquisition anywhere under this account is `grant_already_claimed`, and damaged host state
 * refuses without authority.
 *
 * `daemon` is the binding of the caller's pinned Docker session (`captureDockerDaemonSession`);
 * this function never derives it.
 */
export async function claimTaskWorldExecutionGrantV2(
  input: Readonly<{
    project_root: string
    task_id: string
    grant: unknown
    daemon: DockerDaemonBinding
  }>,
  hostStore: TaskWorldHostAuthorizationStore = openTaskWorldHostAuthorizationStore(),
): Promise<TaskWorldExecutionClaimV2Result> {
  const admission = await checkTaskWorldExecutionClaimV2(input, hostStore)
  if (admission.state !== "admissible") return admission
  const { policy, grant, decided } = admission
  const store = await openTaskWorldExecutionStore(input.project_root, input.task_id)

  const subject = {
    authorization_id: grant.authorization_id,
    grant_digest: grant.content_digest,
    policy_digest: policy.content_digest,
    attempt_id: policy.attempt_id,
  }
  const acquired = await hostStore.acquire({
    daemon: input.daemon,
    authorizationId: subject.authorization_id,
    grantDigest: subject.grant_digest,
    policyDigest: subject.policy_digest,
    attemptId: subject.attempt_id,
  })
  if (acquired.state !== "acquired") return hostRefusal(acquired)
  // The grant is consumed from here on. Nothing below releases or repairs the host records: a
  // failure is reported as consumed and unrecorded, and every retry is `grant_already_claimed`.
  const hostAuthorization = taskWorldHostAuthorizationReceipt(subject, acquired.record_digests)
  const unrecorded = (cause?: unknown): TaskWorldExecutionClaimV2Result => {
    const code = taskWorldFailureCode(cause)
    return {
      state: "refused",
      refusal: "claim_unrecorded_after_consumption",
      grant_consumed: true,
      host_authorization: hostAuthorization,
      ...(code === undefined ? {} : { failure_code: code }),
    }
  }
  try {
    const state = await store.claimGrantV2({ grant, hostAuthorization, ...decided })
    const claim = (await store.inspectV2()).claim
    if (state === "already_claimed" || claim?.grant_digest !== grant.content_digest)
      return unrecorded()
    return { state: "claimed", claim }
  } catch (cause) {
    return unrecorded(cause)
  }
}

/**
 * What the claim of this grant would answer a run that starts now, without acquiring or writing:
 * the claim decision's refusal (`checkTaskWorldExecutionClaimV2`), else this account's host records
 * as the claim reads them. Null while neither refuses. A run that lost the claim to another
 * acquisition rereads it here once that acquisition settled, and so answers as a run that came later
 * would: `grant_already_claimed` for its own grant, `grant_conflict` for another's.
 */
export async function rejudgeTaskWorldExecutionClaimV2(
  input: Readonly<{
    project_root: string
    task_id: string
    grant: unknown
    daemon: DockerDaemonBinding
  }>,
  hostStore: TaskWorldHostAuthorizationStore = openTaskWorldHostAuthorizationStore(),
): Promise<TaskWorldExecutionClaimV2Refused | null> {
  const admission = await checkTaskWorldExecutionClaimV2(input, hostStore)
  if (admission.state === "refused") return admission
  const { policy, grant } = admission
  const result = await hostStore.inspect({
    daemon: input.daemon,
    authorizationId: grant.authorization_id,
    grantDigest: grant.content_digest,
    policyDigest: policy.content_digest,
    attemptId: policy.attempt_id,
  })
  return result.state === "not_consumed" || result.state === "acquired" ? null : hostRefusal(result)
}

function refused(refusal: TaskWorldExecutionClaimV2Refusal): TaskWorldExecutionClaimV2Refused {
  return { state: "refused", refusal, grant_consumed: false }
}

/** A failure's stable code (a store error name or a system error code), never its message text. */
export function taskWorldFailureCode(cause: unknown): string | undefined {
  if (cause instanceof TypeError && /^[A-Z][A-Z0-9_]{0,127}$/u.test(cause.message))
    return cause.message
  const code = (cause as { code?: unknown } | null)?.code
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/u.test(code) ? code : undefined
}

/** Any host judgment other than this call's `acquired` refuses without authority. */
function hostRefusal(
  result: Exclude<TaskWorldHostAuthorizationResult, { state: "acquired" }>,
): TaskWorldExecutionClaimV2Refused {
  switch (result.state) {
    case "unsupported_host":
      return refused("host_unsupported")
    case "already_consumed":
      return refused("grant_already_claimed")
    case "authorization_state_unknown":
      return {
        state: "refused",
        refusal: "authorization_state_unknown",
        grant_consumed: false,
        host_state:
          result.location === undefined
            ? { cause: result.cause }
            : { cause: result.cause, location: result.location },
      }
    case "not_consumed":
      // `acquire` publishes or reports why it could not; it never leaves this state.
      return refused("authorization_state_unknown")
  }
}
