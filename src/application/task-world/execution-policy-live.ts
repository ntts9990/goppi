import { randomBytes } from "node:crypto"
import { lstatSync } from "node:fs"
import { dirname, isAbsolute, resolve } from "node:path"

import { z } from "zod"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import {
  OPENAI_COMPATIBLE_PROVIDER,
  OpenAiCompatibleEndpointSchema,
  PiModelIdSchema,
  ProviderCredentialEnvNameSchema,
  parseOpenAiCompatibleEndpoint,
} from "../../contracts/pi-provider.js"
import { RelativeProjectPathSchema } from "../../contracts/relative-project-path.js"
import { TaskWorldTestIdSchema } from "../../contracts/task-world-acceptance.js"
import {
  TASK_WORLD_EXECUTION_MAX_GRANT_LIFETIME_MS,
  TaskWorldImageRepoDigestSchema,
  taskWorldExecutionWriteRosterRefusal,
} from "../../contracts/task-world-execution.js"
import {
  checkTaskWorldExecutionGrantV2,
  sealTaskWorldExecutionGrantV2,
  sealTaskWorldExecutionPolicyV4,
  TASK_WORLD_LIVE_CANDIDATE_GID,
  TASK_WORLD_LIVE_CANDIDATE_UID,
  TASK_WORLD_LIVE_WORKSPACE_LIMITS,
  type TaskWorldExecutionGrantV2,
  type TaskWorldExecutionGrantV2Body,
  type TaskWorldExecutionGrantV2Refusal,
  type TaskWorldExecutionPolicyV4Body,
  type TaskWorldLiveExecutionPolicy,
  taskWorldExecutionV2BoundHere,
  taskWorldLivePolicyRetired,
} from "../../contracts/task-world-execution-v2.js"
import type { TaskWorldTaskIntent, TaskWorldTaskView } from "../../contracts/task-world-task.js"
import { isMissing, publishPrivateFileNoReplace } from "../../project/private-filesystem.js"
import {
  isTaskWorldExecutionPolicyConflict,
  openTaskWorldExecutionStore,
  type TaskWorldExecutionStoredV2,
} from "../../runtime/task-world-execution-store.js"
import {
  openTaskWorldHostAuthorizationStore,
  type TaskWorldHostAuthorizationStore,
  type TaskWorldHostBindingSeal,
} from "../../runtime/task-world-host-authorization-store.js"
import {
  probeTaskWorldLiveHost,
  type TaskWorldLiveHostProbe,
} from "../../runtime/task-world-live-host-probe.js"
import {
  TASK_WORLD_PI_EXCHANGE_RAW_MAX_BYTES,
  taskWorldPiLiveProgramDigests,
} from "../../runtime/task-world-pi-gateway-source.js"
import { openTaskWorldTaskStore } from "../../runtime/task-world-task-store.js"
import {
  checkTaskWorldWorkspaceRoster,
  type TaskWorldWorkspaceRosterRefusal,
} from "../../runtime/task-world-workspace-volume.js"
import { canonicalTaskWorldAttemptRoot } from "./calibration-materialize.js"
import {
  judgeTaskWorldLiveGrantConsumption,
  readTaskWorldLiveAttempt,
  type TaskWorldLiveAttemptRead,
} from "./execution-attempt-live.js"
import {
  readTaskWorldExecutionPolicyBasis,
  taskWorldTaskReadyForExecution,
} from "./execution-policy.js"
import {
  type TaskWorldPiImageRefusal,
  taskWorldListedImageReferences,
  taskWorldPiImageRefusal,
} from "./execution-preflight.js"
import { TASK_WORLD_PI_DOCKER_CLI_TIMEOUT_MS } from "./execution-request.js"
import { readTaskWorldTask } from "./task-service.js"

// The operator-facing preparation of one live attempt in the live model: the sealed policy v4 and
// the operator's grant v2. Neither contacts a provider, reads a credential or consumes anything; the
// grant is a local declaration, not independent approval, and `task run` claims it later.

/**
 * The operator's live policy file. The candidate identity, workspace caps, and network isolation
 * profile are fixed by the live policy contract; the operator explicitly supplies the provider
 * (`openai_compatible`), canonical HTTPS endpoint, model identifier, credential environment
 * variable name, pinned images, write roster, numeric limits, and declared reported cost.
 */
export const TaskWorldLivePolicyInputSchema = z
  .object({
    schema: z.literal("goppi.task_world_execution_policy_input.v2"),
    test_id: TaskWorldTestIdSchema,
    pi_image_repo_digest: TaskWorldImageRepoDigestSchema,
    /** The gateway's image; the CONNECT relay and the workspace holder run on it too. */
    gateway_image_repo_digest: TaskWorldImageRepoDigestSchema,
    provider: z.literal(OPENAI_COMPATIBLE_PROVIDER),
    endpoint: OpenAiCompatibleEndpointSchema,
    model: PiModelIdSchema,
    credential_env: ProviderCredentialEnvNameSchema,
    allowed_new_paths: z.array(RelativeProjectPathSchema).max(100),
    max_gateway_requests: z.number().int().min(1).max(100),
    max_gateway_request_bytes: z.number().int().min(1).max(TASK_WORLD_PI_EXCHANGE_RAW_MAX_BYTES),
    max_output_tokens: z.number().int().min(1).max(8192),
    workload_timeout_ms: z.number().int().min(1_000).max(600_000),
    /** A declaration sealed into the policy, not a limit: no live attempt measures reported cost. */
    max_reported_cost_usd: z.number().finite().positive().max(100),
  })
  .strict()
export type TaskWorldLivePolicyInput = z.infer<typeof TaskWorldLivePolicyInputSchema>
export const TASK_WORLD_LIVE_POLICY_INPUT_MAX_BYTES = 16 * 1024

/** The operator's declaration for one grant of the current live policy. */
export const TaskWorldLiveAuthorizationInputSchema = z
  .object({
    schema: z.literal("goppi.task_world_execution_authorization_input.v1"),
    operator_label: z.string().trim().min(1).max(256),
    expires_at: z.string().datetime(),
    /** Must equal the policy's request limit: a grant restates it rather than narrowing it. */
    max_gateway_requests: z.number().int().min(1).max(100),
    /** At most the policy's declared reported cost; no live attempt measures or enforces either. */
    max_reported_cost_usd: z.number().finite().positive().max(100),
    accepts_unverified_local_review: z.literal(true),
    reported_cost_is_not_provider_billing_cap: z.literal(true),
  })
  .strict()
export type TaskWorldLiveAuthorizationInput = z.infer<typeof TaskWorldLiveAuthorizationInputSchema>
export const TASK_WORLD_LIVE_AUTHORIZATION_INPUT_MAX_BYTES = 8 * 1024

/**
 * A private input file as the host read it: its JSON value, or why the host could not use it. The
 * host owns the file checks (absolute, owner-only, no link); the application judges the value.
 */
export type TaskWorldLiveInputRead =
  | Readonly<{ state: "read"; value: unknown }>
  /** `cause`: the file owner's reason, such as `missing`, `link` or `mode_not_private`. */
  | Readonly<{ state: "invalid"; cause: string }>

/**
 * The live gateway's limits a policy fixes: one provider exchange may take the whole workload
 * budget, and the gateway outlives the workload by the Docker CLI budget, as the fixture gateway
 * does. The v6 request built from the policy uses the same values, so its program digests match.
 */
export function taskWorldLiveGatewayTiming(
  policy: Pick<TaskWorldLiveExecutionPolicy, "workload_timeout_ms">,
): Readonly<{ requestTimeoutMs: number; deadlineMs: number }> {
  return {
    requestTimeoutMs: policy.workload_timeout_ms,
    deadlineMs: policy.workload_timeout_ms + TASK_WORLD_PI_DOCKER_CLI_TIMEOUT_MS,
  }
}

/** The live gateway and relay program digests a policy's fields generate. */
export function taskWorldLivePolicyProgramDigests(
  policy: Pick<
    TaskWorldLiveExecutionPolicy,
    | "task_id"
    | "attempt_id"
    | "endpoint"
    | "gateway_credential_name"
    | "model"
    | "max_gateway_requests"
    | "max_gateway_request_bytes"
    | "max_output_tokens"
    | "workload_timeout_ms"
  >,
): Readonly<{ gateway_source_digest: string; relay_source_digest: string }> {
  return taskWorldPiLiveProgramDigests({
    taskId: policy.task_id,
    attemptId: policy.attempt_id,
    endpoint: policy.endpoint,
    credentialEnvName: policy.gateway_credential_name,
    model: policy.model,
    maxRequests: policy.max_gateway_requests,
    maxRequestBytes: policy.max_gateway_request_bytes,
    maxOutputTokens: policy.max_output_tokens,
    ...taskWorldLiveGatewayTiming(policy),
  })
}

/**
 * Every reason live policy preparation refuses. Nothing is sealed or published on a refusal.
 * - `policy_input_invalid`: the file is not a policy file (`schema_invalid`), declares image input
 *   (`input_types_unsupported`), names an invalid provider, endpoint, model, or credential variable
 *   (`provider_unsupported`, `endpoint_invalid`, `model_invalid`, `credential_env_invalid`), or its
 *   paths contradict the task (`cause` names how).
 * - `policy_conflict`: the task already reserved its one attempt under another policy or submission.
 * - `execution_evidence_invalid`: the stored live records do not verify against this task.
 * - `workspace_roster_refused`: the task's files cannot seed the live workspace (`cause`).
 * - `candidate_identity_unsupported`: this account is the dedicated candidate identity.
 * - `host_binding_mismatch`: the task's live policy was prepared under another account, host, Docker
 *   daemon or host key; prepare again only there.
 * - `host_unsupported`: the no-provider host capability check failed (`cause`, `docker_code`).
 * - `pi_image_unavailable` / `gateway_image_unavailable`: the pinned image is not present locally
 *   on the checked daemon; nothing is pulled.
 * - `pi_image_mismatch` / `gateway_image_mismatch`: Docker does not list the pinned reference for
 *   its image (such as `repo:tag@digest`), so `task run` could never start it;
 *   `reported_repo_digests` names the references Docker does list.
 * - `authorization_state_unknown`: this account's host key cannot be trusted (`cause`, `location`).
 * - `interrupted`: a signal arrived before sealing.
 */
export type TaskWorldLivePolicyRefusal =
  | "task_not_found"
  | "task_not_ready"
  | "acceptance_not_ready"
  | "policy_input_invalid"
  | "policy_conflict"
  | "policy_model_retired"
  | "execution_evidence_invalid"
  | "workspace_roster_refused"
  | "candidate_identity_unsupported"
  | "host_binding_mismatch"
  | "host_unsupported"
  | Exclude<TaskWorldPiImageRefusal, "docker_unavailable">
  | "authorization_state_unknown"
  | "interrupted"

export type TaskWorldLiveHostCapability = Readonly<{
  state: "supported" | "unsupported" | "interrupted" | "not_checked"
  duration_ms: number | null
  /** Whether the probe's volume and holder were removed. */
  cleanup: "not_needed" | "removed" | "unconfirmed"
  /** The probe resources to remove by hand when their removal stayed unconfirmed. */
  resources?: Readonly<{ volume: string; holder: string }>
}>

export type TaskWorldLiveRefusalDetail = Readonly<{
  cause?: string
  /** A Docker or Engine code behind a host cause; never message text. */
  docker_code?: string
  /** For host state: the account-home-relative location to inspect. */
  location?: string
  /** For a pinned image mismatch: the `repo@sha256:` references Docker lists for that image. */
  reported_repo_digests?: readonly string[]
}>

export type TaskWorldLivePolicyResult =
  | Readonly<{
      state: "recorded"
      publication: "created" | "existing"
      policy: TaskWorldLiveExecutionPolicy
      /**
       * What the project and this account's host records already hold for the policy's one
       * attempt: nothing, a grant whose claim is unrecorded, a claim, a host acquisition the
       * project never recorded, or project or host records that cannot be verified. Only
       * `available` and `grant_recorded` leave the attempt claimable.
       */
      attempt:
        | "available"
        | "grant_recorded"
        | "claimed"
        | "grant_consumed_claim_unrecorded"
        | "unknown"
      host_capability: TaskWorldLiveHostCapability
    }>
  | (Readonly<{
      state: "refused"
      refusal: TaskWorldLivePolicyRefusal
      host_capability: TaskWorldLiveHostCapability
    }> &
      TaskWorldLiveRefusalDetail)

const NOT_CHECKED: TaskWorldLiveHostCapability = {
  state: "not_checked",
  duration_ms: null,
  cleanup: "not_needed",
}

export type TaskWorldLivePolicyDependencies = Readonly<{
  hostStore?: TaskWorldHostAuthorizationStore
  probe?: TaskWorldLiveHostProbe
  signal?: AbortSignal
}>

/**
 * Seals and publishes the task's live policy v4 for one future attempt in the live model. In order:
 * the initial workspace roster, the task's readiness as for a fixture policy, its one reserved attempt,
 * this account (never the candidate identity), the no-provider host capability check on the Docker
 * context's daemon, then the host-binding MAC and publication. The daemon in the policy is the one
 * the check observed; nothing else derives it. Preparing again with the same input on the same host
 * and daemon answers the same policy (`existing`).
 */
export async function prepareTaskWorldLiveExecutionPolicy(
  input: Readonly<{
    project_root: string
    task_id: string
    docker_executable: string
    /** The operator's policy file, schema `goppi.task_world_execution_policy_input.v2`. */
    policy: unknown
  }>,
  dependencies: TaskWorldLivePolicyDependencies = {},
): Promise<TaskWorldLivePolicyResult> {
  const hostStore = dependencies.hostStore ?? openTaskWorldHostAuthorizationStore()
  const probe = dependencies.probe ?? probeTaskWorldLiveHost
  const refused = (
    refusal: TaskWorldLivePolicyRefusal,
    detail: TaskWorldLiveRefusalDetail = {},
    host_capability: TaskWorldLiveHostCapability = NOT_CHECKED,
  ): TaskWorldLivePolicyResult => ({ state: "refused", refusal, ...detail, host_capability })
  const parsed = TaskWorldLivePolicyInputSchema.safeParse(input.policy)
  if (!parsed.success)
    return refused("policy_input_invalid", {
      cause: liveInputCause(input.policy) ?? "schema_invalid",
    })
  const request = parsed.data
  const parsedEndpoint = parseOpenAiCompatibleEndpoint(request.endpoint)

  // The selected files are the task's whole workspace and never change, so a roster that cannot
  // seed the live workspace refuses first: no readiness work can make this task run live.
  const task = await (await openTaskWorldTaskStore(input.project_root, input.task_id)).inspect()
  if (task === null) return refused("task_not_found")
  const roster = taskWorldLiveRosterRefusal(task.intent)
  if (roster !== null) return refused("workspace_roster_refused", { cause: roster })
  const basis = await readTaskWorldExecutionPolicyBasis(
    input.project_root,
    input.task_id,
    request.test_id,
  )
  if (basis.state === "refused") return refused(basis.refusal)

  const newPaths = [...request.allowed_new_paths].sort()
  const paths = taskWorldExecutionWriteRosterRefusal({
    allowed_write_paths: basis.fields.allowed_write_paths,
    allowed_new_paths: newPaths,
  })
  if (paths !== null) return refused("policy_input_invalid", { cause: paths })

  const store = await openTaskWorldExecutionStore(input.project_root, input.task_id)
  if ((await store.readPolicyRecord()) !== null) return refused("policy_conflict")
  try {
    if ((await store.inspectExternalSubmission()).submission !== null)
      return refused("policy_conflict")
  } catch {
    return refused("execution_evidence_invalid")
  }
  let existing: TaskWorldExecutionStoredV2
  try {
    existing = await store.inspectV2()
  } catch {
    return refused("execution_evidence_invalid")
  }
  if (existing.policy !== null && taskWorldLivePolicyRetired(existing.policy))
    return refused("policy_model_retired")

  const probed = await probe({
    executable: input.docker_executable,
    image: request.gateway_image_repo_digest,
    piImage: request.pi_image_repo_digest,
    ...(dependencies.signal === undefined ? {} : { signal: dependencies.signal }),
  })
  if (probed.kind === "unsupported") {
    const capability: TaskWorldLiveHostCapability = {
      state: probed.cause === "interrupted" ? "interrupted" : "unsupported",
      duration_ms: probed.duration_ms,
      cleanup: probed.cleanup,
      ...(probed.resources === undefined ? {} : { resources: probed.resources }),
    }
    if (probed.cause === "interrupted") return refused("interrupted", {}, capability)
    return refused(
      "host_unsupported",
      {
        cause: probed.cause,
        ...(probed.code === undefined ? {} : { docker_code: probed.code }),
      },
      capability,
    )
  }
  // A pinned image `task run` could never accept is refused before the volume check and sealing.
  if (probed.kind === "image_refused") {
    const { listed } = taskWorldListedImageReferences(
      probed.role === "pi" ? request.pi_image_repo_digest : request.gateway_image_repo_digest,
      probed.reported_repo_digests,
    )
    return refused(
      taskWorldPiImageRefusal(probed.code, probed.role),
      listed.length === 0 ? {} : { reported_repo_digests: listed },
    )
  }
  const capability: TaskWorldLiveHostCapability = {
    state: "supported",
    duration_ms: probed.duration_ms,
    cleanup: probed.cleanup,
  }
  if (dependencies.signal?.aborted) return refused("interrupted", {}, capability)
  const observed = hostStore.observeBinding(probed.daemon)
  if (observed.state === "unsupported_host")
    return refused("host_unsupported", { cause: "platform_unsupported" }, capability)
  if (observed.binding.operator_uid === TASK_WORLD_LIVE_CANDIDATE_UID)
    return refused("candidate_identity_unsupported", {}, capability)
  if (existing.policy !== null) {
    // Preparing again answers the recorded policy only where it was sealed.
    const verifier = await hostStore.verifyBinding()
    if (verifier.state !== "ready") {
      const host = hostStateRefusal(verifier)
      return refused(host.refusal, host.detail, capability)
    }
    if (!taskWorldExecutionV2BoundHere(existing.policy, observed.binding, verifier.verify))
      return refused("host_binding_mismatch", {}, capability)
  }

  const attemptId = existing.policy?.attempt_id ?? `pi-${randomBytes(16).toString("hex")}`
  const fields = {
    task_id: input.task_id,
    attempt_id: attemptId,
    endpoint: parsedEndpoint.baseUrl,
    gateway_credential_name: request.credential_env,
    model: request.model,
    max_gateway_requests: request.max_gateway_requests,
    max_gateway_request_bytes: request.max_gateway_request_bytes,
    max_output_tokens: request.max_output_tokens,
    workload_timeout_ms: request.workload_timeout_ms,
  }
  const body: TaskWorldExecutionPolicyV4Body = {
    schema: "goppi.task_world_execution_policy.v4",
    ...basis.fields,
    ...fields,
    allowed_new_paths: newPaths,
    pi_image_repo_digest: request.pi_image_repo_digest,
    gateway_image_repo_digest: request.gateway_image_repo_digest,
    pi_version_claim: "declared_1_8_0_unverified",
    image_identity: "declared_unverified",
    tool_policy: "pi_1_8_0_local_tools_v1",
    max_fresh_pi_attempts: 1,
    max_reported_cost_usd: request.max_reported_cost_usd,
    reported_cost_is_not_provider_billing_cap: true,
    independent_acceptance: "local_controls_unverified",
    merge_authority: "none",
    provider: request.provider,
    candidate_uid: TASK_WORLD_LIVE_CANDIDATE_UID,
    candidate_gid: TASK_WORLD_LIVE_CANDIDATE_GID,
    workspace_layout: "docker_tmpfs_volume_v1",
    workspace_limits: { ...TASK_WORLD_LIVE_WORKSPACE_LIMITS },
    network_profile: "internal_gateway_connect_relay_v1",
    egress_authority: parsedEndpoint.authority,
    ...taskWorldLivePolicyProgramDigests(fields),
    host_binding: observed.binding,
  }
  const sealed = await hostStore.sealPolicyBinding(body)
  if (sealed.state !== "sealed") {
    const host = hostStateRefusal(sealed)
    return refused(host.refusal, host.detail, capability)
  }
  const policy = sealTaskWorldExecutionPolicyV4({
    ...body,
    host_binding_mac: sealed.host_binding_mac,
  })
  if (existing.policy !== null && existing.policy.content_digest !== policy.content_digest)
    return refused("policy_conflict", {}, capability)
  try {
    const publication = await store.publishLivePolicy(policy)
    const attempt = preparedLiveAttempt(
      await readTaskWorldLiveAttempt(input.project_root, input.task_id, Date.now(), hostStore),
    )
    return { state: "recorded", publication, policy, attempt, host_capability: capability }
  } catch (cause) {
    // A fixture or another live policy reserved this task's attempt meanwhile.
    if (isTaskWorldExecutionPolicyConflict(cause)) return refused("policy_conflict", {}, capability)
    throw cause
  }
}

/**
 * What a recorded policy's one attempt already holds, as every view reads it once the policy is
 * published: claimed or journaled, spent by host records the project never recorded, unverifiable,
 * recorded to a grant without its claim, or available.
 */
function preparedLiveAttempt(
  read: TaskWorldLiveAttemptRead,
): Extract<TaskWorldLivePolicyResult, { state: "recorded" }>["attempt"] {
  switch (read.gate) {
    case "policy_prepared":
      return read.policy_attempt === "available"
        ? "available"
        : read.policy_attempt === "available_to_recorded_grant" ||
            read.policy_attempt === "recorded_grant_expired"
          ? "grant_recorded"
          : "unknown"
    case "grant_consumed_claim_unrecorded":
      return "grant_consumed_claim_unrecorded"
    case "grant_claimed_not_started":
    case "attempt_in_progress":
    case "attempt_owner_other_host":
    case "attempt_recovery_needed":
    case "attempt_recorded":
      return "claimed"
    case "execution_evidence_invalid":
    case "not_prepared":
      return "unknown"
  }
}

/** Specific field cause when a policy input fails provider, endpoint, credential, or model checks. */
function liveInputCause(
  value: unknown,
):
  | "input_types_unsupported"
  | "provider_unsupported"
  | "endpoint_invalid"
  | "model_invalid"
  | "credential_env_invalid"
  | null {
  if (typeof value !== "object" || value === null) return null
  const record = value as Record<string, unknown>
  const model = record["declared_model"]
  if (
    "input_types" in record ||
    (typeof model === "object" && model !== null && "input_types" in model)
  )
    return "input_types_unsupported"
  if ("provider" in record && record["provider"] !== OPENAI_COMPATIBLE_PROVIDER)
    return "provider_unsupported"
  if ("endpoint" in record && !OpenAiCompatibleEndpointSchema.safeParse(record["endpoint"]).success)
    return "endpoint_invalid"
  if ("model" in record && !PiModelIdSchema.safeParse(record["model"]).success)
    return "model_invalid"
  if (
    "credential_env" in record &&
    !ProviderCredentialEnvNameSchema.safeParse(record["credential_env"]).success
  )
    return "credential_env_invalid"
  return null
}

/**
 * The initial roster precheck on the task's selected files, which are its whole workspace once the
 * task checks as matching its record: the live workspace's own units (pages and entries, counting
 * directories), so it can refuse a roster the workspace reader admits.
 */
export function taskWorldLiveRosterRefusal(
  intent: Pick<TaskWorldTaskIntent, "selected_files">,
): TaskWorldWorkspaceRosterRefusal | null {
  const checked = checkTaskWorldWorkspaceRoster(
    intent.selected_files.map(({ path, mode, sha256, size_bytes }) => ({
      path,
      mode,
      sha256,
      size_bytes,
    })),
  )
  return checked.kind === "refused" ? checked.reason : null
}

/**
 * Every reason grant sealing refuses. Nothing is written on a refusal.
 * - `policy_missing`: the task has no live policy.
 * - `authorization_input_invalid`: the declaration contradicts the policy or the clock (`cause`).
 * - `host_binding_mismatch`: this account or host is not the policy's, or its MAC does not verify.
 * - `grant_conflict` / `grant_already_claimed`: the policy's attempt already has another grant or a
 *   claim, so a new grant could never run.
 * - `grant_out_exists` / `grant_out_invalid`: the output path exists or cannot be created there.
 * - `policy_attempt_consumed`: this account's host records already consumed the policy's attempt
 *   (a claim whose project record was never written), so a new grant could never run.
 */
export type TaskWorldLiveGrantRefusal =
  | "task_not_found"
  | "task_not_ready"
  | "policy_missing"
  | "execution_evidence_invalid"
  | "authorization_input_invalid"
  | "host_unsupported"
  | "authorization_state_unknown"
  | Exclude<
      TaskWorldExecutionGrantV2Refusal,
      "grant_invalid" | "grant_not_yet_valid" | "grant_expired"
    >
  | "grant_out_exists"
  | "grant_out_invalid"
  | "policy_attempt_consumed"

export type TaskWorldLiveGrantResult =
  | Readonly<{
      state: "recorded"
      grant_path: string
      grant: TaskWorldExecutionGrantV2
      policy: TaskWorldLiveExecutionPolicy
    }>
  | (Readonly<{ state: "refused"; refusal: TaskWorldLiveGrantRefusal }> &
      TaskWorldLiveRefusalDetail)

/**
 * Seals the operator's grant v2 for the task's current live policy and creates it, owner-only and
 * never replacing a file, at `grant_out`. It binds the policy digest and the policy's operator UID,
 * host and Docker daemon under this account's host key; the daemon is rechecked when the grant is
 * claimed. Recording it is the operator's declaration, not independent approval, and consumes
 * nothing.
 */
export async function sealTaskWorldLiveExecutionGrant(
  input: Readonly<{
    project_root: string
    task_id: string
    grant_out: string
    /** The operator's declaration, schema `goppi.task_world_execution_authorization_input.v1`. */
    authorization: unknown
  }>,
  dependencies: Readonly<{ hostStore?: TaskWorldHostAuthorizationStore; nowMs?: number }> = {},
): Promise<TaskWorldLiveGrantResult> {
  const hostStore = dependencies.hostStore ?? openTaskWorldHostAuthorizationStore()
  const refused = (
    refusal: TaskWorldLiveGrantRefusal,
    detail: TaskWorldLiveRefusalDetail = {},
  ): TaskWorldLiveGrantResult => ({ state: "refused", refusal, ...detail })
  const parsed = TaskWorldLiveAuthorizationInputSchema.safeParse(input.authorization)
  if (!parsed.success) return refused("authorization_input_invalid", { cause: "schema_invalid" })
  const declaration = parsed.data

  const current = await readTaskWorldTask(input.project_root, input.task_id, true)
  if (current === null) return refused("task_not_found")
  if (!taskWorldTaskReadyForExecution(current)) return refused("task_not_ready")
  const store = await openTaskWorldExecutionStore(input.project_root, input.task_id)
  let stored: TaskWorldExecutionStoredV2
  try {
    stored = await store.inspectV2()
  } catch {
    return refused("execution_evidence_invalid")
  }
  const policy = stored.policy
  if (policy === null) return refused("policy_missing")
  if (taskWorldLivePolicyRetired(policy)) return refused("policy_model_retired")
  const intent = (await (await openTaskWorldTaskStore(input.project_root, input.task_id)).inspect())
    ?.intent
  if (intent === undefined) return refused("task_not_found")
  const output = grantOutputRefusal(input.grant_out, [
    input.project_root,
    intent.repository_path,
    intent.workspace_path,
  ])
  if (output !== null) return refused(output.refusal, { cause: output.cause })

  const nowMs = dependencies.nowMs ?? Date.now()
  const expiresMs = Date.parse(declaration.expires_at)
  const authorizedAt = new Date(nowMs).toISOString()
  if (declaration.max_gateway_requests !== policy.max_gateway_requests)
    return refused("authorization_input_invalid", { cause: "max_gateway_requests_not_policy" })
  if (declaration.max_reported_cost_usd > policy.max_reported_cost_usd)
    return refused("authorization_input_invalid", { cause: "max_reported_cost_above_policy" })
  if (expiresMs <= nowMs) return refused("authorization_input_invalid", { cause: "expired" })
  if (expiresMs - Date.parse(authorizedAt) > TASK_WORLD_EXECUTION_MAX_GRANT_LIFETIME_MS)
    return refused("authorization_input_invalid", { cause: "lifetime_over_24_hours" })

  const observed = hostStore.observeBinding({
    context_name: policy.host_binding.docker_context_name,
    engine_id: policy.host_binding.docker_engine_id,
  })
  if (observed.state === "unsupported_host")
    return refused("host_unsupported", { cause: "platform_unsupported" })
  if (canonicalJson(observed.binding) !== canonicalJson(policy.host_binding))
    return refused("host_binding_mismatch")
  const verifier = await hostStore.verifyBinding()
  if (verifier.state !== "ready") {
    const host = hostStateRefusal(verifier)
    return refused(host.refusal, host.detail)
  }
  // A policy this account's host key never sealed is refused before any host state is written.
  if (!taskWorldExecutionV2BoundHere(policy, observed.binding, verifier.verify))
    return refused("host_binding_mismatch")
  // Without a project claim the host records alone can show the attempt spent; read them only.
  if (stored.claim === null) {
    const consumption = await judgeTaskWorldLiveGrantConsumption({
      hostStore,
      claimStored: false,
      grant: null,
      policy,
    })
    if (consumption === "consumed") return refused("policy_attempt_consumed")
    if (consumption !== "not_consumed") return refused("authorization_state_unknown")
  }

  const body: TaskWorldExecutionGrantV2Body = {
    schema: "goppi.task_world_execution_grant.v2",
    task_id: policy.task_id,
    attempt_id: policy.attempt_id,
    policy_digest: policy.content_digest,
    authorization_id: `grant-${randomBytes(16).toString("hex")}`,
    authorized_by: declaration.operator_label,
    authorized_at: authorizedAt,
    expires_at: new Date(expiresMs).toISOString(),
    max_gateway_requests: declaration.max_gateway_requests,
    max_reported_cost_usd: declaration.max_reported_cost_usd,
    provenance: "operator_declared_unverified",
    accepts_unverified_local_review: true,
    reported_cost_is_not_provider_billing_cap: true,
    host_binding: policy.host_binding,
  }
  const sealed = await hostStore.sealGrantBinding(body)
  if (sealed.state !== "sealed") {
    const host = hostStateRefusal(sealed)
    return refused(host.refusal, host.detail)
  }
  const grant = sealTaskWorldExecutionGrantV2({
    ...body,
    host_binding_mac: sealed.host_binding_mac,
  })
  const decision = checkTaskWorldExecutionGrantV2({
    policy,
    grant,
    observed: observed.binding,
    verifyHostBindingMac: verifier.verify,
    storedGrant: stored.grant,
    storedClaim: stored.claim,
    nowMs,
  })
  // The grant is built from this policy inside its window, so only a MAC, identity or project
  // state refusal can remain.
  if (
    decision === "grant_invalid" ||
    decision === "grant_not_yet_valid" ||
    decision === "grant_expired"
  )
    throw new TypeError("TASK_WORLD_LIVE_GRANT_SEAL_INVALID")
  if (decision !== null) return refused(decision)

  let publication: "created" | "existing"
  try {
    publication = await publishPrivateFileNoReplace({
      target: input.grant_out,
      artifact: "grant",
      content: `${canonicalJson(grant)}\n`,
    })
  } catch {
    const output = grantOutputRefusal(input.grant_out, [])
    return output === null
      ? refused("grant_out_invalid", { cause: "not_created" })
      : refused(output.refusal, { cause: output.cause })
  }
  // Another writer created the path between the check above and this publication.
  if (publication === "existing")
    return refused("grant_out_exists", { cause: targetCause(input.grant_out) ?? "file_exists" })
  return { state: "recorded", grant_path: input.grant_out, grant, policy }
}

/**
 * Why a grant cannot be created at `path`, or null when its directory admits it. The directory is
 * judged by the owner that judges an evaluator root (`canonicalTaskWorldAttemptRoot`): canonical,
 * yours, no group or world access, and apart from the evidence project, source repository and task
 * workspace. The no-replace publication stays the final judge (it requires exactly mode 0700).
 */
function grantOutputRefusal(
  path: string,
  others: readonly string[],
): Readonly<{ refusal: "grant_out_invalid" | "grant_out_exists"; cause: string }> | null {
  if (!isAbsolute(path) || resolve(path) !== path)
    return { refusal: "grant_out_invalid", cause: "path_not_absolute" }
  try {
    canonicalTaskWorldAttemptRoot(dirname(path), others)
  } catch (cause) {
    const code = cause instanceof TypeError ? cause.message : isMissing(cause) ? "MISSING" : ""
    return {
      refusal: "grant_out_invalid",
      cause:
        code === "MISSING"
          ? "parent_missing"
          : code === "ROOT_NOT_CANONICAL"
            ? "path_not_canonical"
            : code === "ROOT_OVERLAP"
              ? "path_overlaps_task_evidence"
              : "directory_not_private",
    }
  }
  const target = targetCause(path)
  if (target === null) return null
  return target === "file_exists"
    ? { refusal: "grant_out_exists", cause: target }
    : { refusal: "grant_out_invalid", cause: target }
}

/** What already stands at the grant path, if anything. */
function targetCause(
  path: string,
): "target_is_link" | "target_is_directory" | "file_exists" | null {
  let stats: ReturnType<typeof lstatSync>
  try {
    stats = lstatSync(path)
  } catch (cause) {
    if (isMissing(cause)) return null
    throw cause
  }
  if (stats.isSymbolicLink()) return "target_is_link"
  if (stats.isDirectory()) return "target_is_directory"
  return "file_exists"
}

/** A host key that could not seal or verify: an unsupported host, or untrusted state somewhere. */
function hostStateRefusal(
  result: Exclude<TaskWorldHostBindingSeal, { state: "sealed" }>,
): Readonly<{
  refusal: "host_unsupported" | "authorization_state_unknown"
  detail: TaskWorldLiveRefusalDetail
}> {
  if (result.state === "unsupported_host")
    return { refusal: "host_unsupported", detail: { cause: "platform_unsupported" } }
  return {
    refusal: "authorization_state_unknown",
    detail:
      result.location === undefined
        ? { cause: result.cause }
        : { cause: result.cause, location: result.location },
  }
}

/**
 * The task view's next step, read after a command, with the view's own sentence for it
 * (`describeTaskWorldExecution`), so no report words a view action differently.
 */
export type TaskWorldLiveViewStep = Readonly<{
  next_action: TaskWorldTaskView["next_action"]
  sentence: string
}>

/**
 * The one next action of a live policy or grant result, for every projection. A recorded grant's
 * next step is the operator's inspection; running it is `goppi task run`. A retired model's
 * refusal names the task view's own step, read after it, as `goppi task run` does, so whatever its
 * attempt already holds every command and view names the same step; a view that could not be read
 * leaves the records to preserve. Each caller passes the view it read for that refusal, or null.
 */
export function taskWorldLiveNextAction(
  result: TaskWorldLivePolicyResult | TaskWorldLiveGrantResult,
  view?: TaskWorldLiveViewStep | null,
): string {
  if (result.state === "recorded") {
    if ("grant" in result) return "inspect_policy_and_grant"
    switch (result.attempt) {
      case "claimed":
        return "read_task_result"
      case "grant_recorded":
        return "inspect_policy_and_grant"
      case "grant_consumed_claim_unrecorded":
      case "unknown":
        return "preserve_evidence"
      case "available":
        return "seal_grant"
    }
  }
  if (result.refusal === "policy_model_retired") return view?.next_action ?? "preserve_evidence"
  if (result.refusal === "host_binding_mismatch")
    return "host_capability" in result ? "prepare_on_policy_host" : "seal_grant_on_policy_host"
  if (
    result.refusal === "grant_out_invalid" &&
    ["parent_missing", "path_not_canonical", "directory_not_private"].includes(result.cause ?? "")
  )
    return "prepare_grant_directory"
  // Host state not confirmed within the store's wait limit was not judged; the same command reads it again.
  if (result.refusal === "authorization_state_unknown" && result.cause === "publication_unsettled")
    return "host_capability" in result ? "prepare_policy_again" : "seal_grant"
  return LIVE_NEXT_ACTIONS[result.refusal]
}

const LIVE_NEXT_ACTIONS: Readonly<
  Record<
    Exclude<
      TaskWorldLivePolicyRefusal | TaskWorldLiveGrantRefusal,
      "host_binding_mismatch" | "policy_model_retired"
    >,
    string
  >
> = {
  task_not_found: "list_tasks",
  task_not_ready: "check_task",
  acceptance_not_ready: "complete_acceptance",
  policy_input_invalid: "fix_policy_file",
  policy_conflict: "create_new_task",
  execution_evidence_invalid: "preserve_evidence",
  workspace_roster_refused: "reduce_task_files",
  candidate_identity_unsupported: "use_another_account",
  host_unsupported: "fix_host_prerequisite",
  pi_image_unavailable: "fix_host_prerequisite",
  gateway_image_unavailable: "fix_host_prerequisite",
  pi_image_mismatch: "fix_policy_file",
  gateway_image_mismatch: "fix_policy_file",
  authorization_state_unknown: "inspect_host_state",
  interrupted: "prepare_policy_again",
  policy_missing: "prepare_policy",
  authorization_input_invalid: "fix_authorization_file",
  grant_conflict: "create_new_task",
  grant_already_claimed: "create_new_task",
  grant_out_exists: "choose_new_grant_path",
  grant_out_invalid: "choose_new_grant_path",
  policy_attempt_consumed: "preserve_evidence",
}
