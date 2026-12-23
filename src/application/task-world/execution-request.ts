import { createHash } from "node:crypto"
import { join } from "node:path"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import {
  PI_UNKNOWN_CONTEXT_TOKENS,
  TASK_WORLD_PI_GATEWAY_PROVIDER_ID,
} from "../../contracts/pi-provider.js"
import {
  type TaskWorldExecutionPolicy,
  taskWorldExecutionInstructionText,
} from "../../contracts/task-world-execution.js"
import type { TaskWorldLivePolicyModel } from "../../contracts/task-world-execution-v2.js"
import type { TaskWorldTaskIntent } from "../../contracts/task-world-task.js"
import {
  type TaskWorldBaseFile,
  type TaskWorldPiDockerRequestV5,
  type TaskWorldWorkspaceIdentity,
  taskWorldBaseInventoryDigest,
  validateTaskWorldPiDockerRequestV5,
} from "../../runtime/docker-contracts.js"
import {
  type DockerUserNamespace,
  dockerUserNamespaceField,
} from "../../runtime/docker-user-namespace.js"
import {
  TASK_WORLD_PI_GATEWAY_HELD_KEY,
  type TaskWorldPiFixtureStep,
  taskWorldPiExchangeV2RequestGatewaySource,
  taskWorldPiGatewaySource,
  taskWorldPiGatewaySourceDigest,
  taskWorldPiSocketFixtureV1CandidateFields,
  taskWorldPiSocketFixtureV1GatewayFields,
} from "../../runtime/task-world-pi-gateway-source.js"

/** CLI bound of each Docker call; the gateway deadline is the policy workload plus this bound. */
export const TASK_WORLD_PI_DOCKER_CLI_TIMEOUT_MS = 60_000
const STDIN_MAX_BYTES = 64 * 1024
const CANDIDATE_LIMITS = Object.freeze({
  memory_bytes: 1024 * 1024 * 1024,
  cpu_count: 1,
  pids: 256,
  output_bytes: 8 * 1024 * 1024,
  tmpfs_bytes: 64 * 1024 * 1024,
})
// At least `max_requests * 1024 + 4096` for the largest admitted policy of 100 requests.
const GATEWAY_LIMITS = Object.freeze({
  memory_bytes: 128 * 1024 * 1024,
  cpu_count: 1,
  pids: 64,
  output_bytes: 128 * 1024,
})
export type TaskWorldPiControls = Readonly<{
  models: string
  settings: string
  models_sha256: string
  settings_sha256: string
}>

/**
 * Pi control files derived only from the policy, fixture or live: its model's output-token cap, the
 * relay endpoint, and no retry or compaction. The candidate copies them into its private agent
 * directory.
 */
export function taskWorldPiControls(
  policy: Readonly<{
    model: TaskWorldLivePolicyModel
    max_output_tokens: number
    workload_timeout_ms: number
  }>,
  recordVersion: "current" | "historical" = "current",
): TaskWorldPiControls {
  const providers =
    recordVersion === "historical"
      ? {
          zai: {
            api: "openai-completions",
            apiKey: TASK_WORLD_PI_GATEWAY_HELD_KEY,
            baseUrl: "http://127.0.0.1:8080/v1",
            modelOverrides: { [policy.model]: { maxTokens: policy.max_output_tokens } },
          },
        }
      : {
          [TASK_WORLD_PI_GATEWAY_PROVIDER_ID]: {
            api: "openai-completions",
            apiKey: TASK_WORLD_PI_GATEWAY_HELD_KEY,
            baseUrl: "http://127.0.0.1:8080/v1",
            models: [
              {
                id: policy.model,
                name: policy.model,
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: PI_UNKNOWN_CONTEXT_TOKENS,
                maxTokens: policy.max_output_tokens,
                compat: { supportsStore: false, maxTokensField: "max_tokens" },
              },
            ],
          },
        }
  const models = `${canonicalJson({ providers })}\n`
  const settings = `${canonicalJson({
    compaction: { enabled: false },
    retry: {
      enabled: false,
      maxRetries: 0,
      provider: { maxRetries: 0, timeoutMs: policy.workload_timeout_ms },
    },
  })}\n`
  return { models, settings, models_sha256: sha256(models), settings_sha256: sha256(settings) }
}

export type TaskWorldPiRequestParts = Readonly<{
  /** New attempts use v2; explicit v1 remains for historical fixture compatibility. */
  profile?: TaskWorldPiDockerRequestV5["profile"]
  attemptId: string
  taskId: string
  policyDigest: string
  claimDigest: string
  instructionDigest: string
  model: TaskWorldPiDockerRequestV5["model"]
  instruction: string
  workspace: Readonly<{
    canonicalPath: string
    identity: TaskWorldWorkspaceIdentity
    baseFiles: readonly TaskWorldBaseFile[]
    allowedWritePaths: readonly string[]
    allowedNewPaths: readonly string[]
  }>
  controls: Readonly<{
    canonicalPath: string
    identity: TaskWorldWorkspaceIdentity
    modelsSha256: string
    settingsSha256: string
  }>
  /** The host user that owns the attempt copy. */
  user: Readonly<{ uid: number; gid: number }>
  /** The daemon's user namespace; absent means rootful, and the request carries no field. */
  userNamespace?: DockerUserNamespace
  candidateImage: string
  gatewayImage: string
  fixture: readonly TaskWorldPiFixtureStep[]
  gateway: Readonly<{
    maxRequests: number
    maxRequestBytes: number
    maxOutputTokens: number
    deadlineMs: number
  }>
  limits: TaskWorldPiDockerRequestV5["limits"]
}>

/**
 * Assembles one v5 request from fresh copies of its parts, so the runtime validator's deep freeze
 * never reaches a caller's objects. Derived fields (argv, inventory, fixture and gateway digests)
 * are computed by the runtime contract functions, never supplied by the caller.
 */
export function assembleTaskWorldPiRequest(
  input: TaskWorldPiRequestParts,
): TaskWorldPiDockerRequestV5 {
  const parts = structuredClone(input)
  const gateway = {
    max_requests: parts.gateway.maxRequests,
    max_request_bytes: parts.gateway.maxRequestBytes,
    max_output_tokens: parts.gateway.maxOutputTokens,
    deadline_ms: parts.gateway.deadlineMs,
  }
  const profile = parts.profile ?? "pi_socket_v2"
  const namespaceField = dockerUserNamespaceField(parts.userNamespace ?? "host")
  const gatewaySourceFields = {
    task_id: parts.taskId,
    attempt_id: parts.attemptId,
    model: parts.model,
    ...namespaceField,
    candidate: { user: parts.user },
    gateway: { ...gateway, fixture: parts.fixture },
  }
  const gatewayFields = taskWorldPiSocketFixtureV1GatewayFields(gatewaySourceFields)
  return {
    schema: "goppi.docker_process_request.v5",
    operation: "task_world_pi_socket_attempt",
    profile,
    attempt_id: parts.attemptId,
    task_id: parts.taskId,
    policy_digest: parts.policyDigest,
    claim_digest: parts.claimDigest,
    instruction_digest: parts.instructionDigest,
    model: parts.model,
    ...namespaceField,
    stdin: {
      content: parts.instruction,
      max_bytes: STDIN_MAX_BYTES,
      sha256: sha256(parts.instruction),
    },
    workspace: {
      source_kind: "candidate_workspace",
      source_provenance: "caller_supplied_unverified",
      source_leaf_relative: `${parts.attemptId}/workspace`,
      canonical_path: parts.workspace.canonicalPath,
      identity: parts.workspace.identity,
      base_inventory_digest: taskWorldBaseInventoryDigest(parts.workspace.baseFiles),
      base_files: parts.workspace.baseFiles,
      allowed_write_paths: parts.workspace.allowedWritePaths,
      allowed_new_paths: parts.workspace.allowedNewPaths,
      target: "/work",
      mode: "readwrite",
    },
    controls: {
      source_leaf_relative: `${parts.attemptId}/controls`,
      canonical_path: parts.controls.canonicalPath,
      identity: parts.controls.identity,
      models_sha256: parts.controls.modelsSha256,
      settings_sha256: parts.controls.settingsSha256,
      target: "/goppi/controls",
      mode: "readonly",
    },
    candidate: {
      image_repo_digest: parts.candidateImage,
      user: parts.user,
      ...taskWorldPiSocketFixtureV1CandidateFields(parts.model),
    },
    gateway: {
      image_repo_digest: parts.gatewayImage,
      ...gatewayFields,
      source_digest:
        profile === "pi_socket_v2"
          ? taskWorldPiGatewaySourceDigest(
              taskWorldPiExchangeV2RequestGatewaySource(gatewaySourceFields),
            )
          : gatewayFields.source_digest,
      fixture: parts.fixture,
      ...gateway,
    },
    limits: parts.limits,
  }
}

/** The selected base roster a fresh attempt copy must hold, in the task's sealed order. */
export function taskWorldPiBaseFiles(intent: TaskWorldTaskIntent): readonly TaskWorldBaseFile[] {
  return intent.selected_files.map(({ path, mode, sha256: digest, size_bytes }) => ({
    path,
    mode,
    sha256: digest,
    size_bytes,
  }))
}

/** The request for one policy attempt under `<workspaceRoot>/<attempt_id>/{workspace,controls}`. */
export function taskWorldPiRequestForPolicy(
  input: Readonly<{
    policy: TaskWorldExecutionPolicy
    intent: TaskWorldTaskIntent
    claimDigest: string
    workspaceRoot: string
    workspaceIdentity: TaskWorldWorkspaceIdentity
    controlsIdentity: TaskWorldWorkspaceIdentity
    fixture: readonly TaskWorldPiFixtureStep[]
    /** The pinned daemon's user namespace; the candidate runs as container 0:0 when rootless. */
    userNamespace?: DockerUserNamespace
  }>,
): TaskWorldPiDockerRequestV5 {
  const { policy } = input
  const controls = taskWorldPiControls(policy)
  return assembleTaskWorldPiRequest({
    attemptId: policy.attempt_id,
    taskId: policy.task_id,
    policyDigest: policy.content_digest,
    claimDigest: input.claimDigest,
    instructionDigest: policy.instruction_digest,
    model: policy.model,
    instruction: taskWorldExecutionInstructionText(input.intent, policy.instruction_digest),
    workspace: {
      canonicalPath: join(input.workspaceRoot, policy.attempt_id, "workspace"),
      identity: input.workspaceIdentity,
      baseFiles: taskWorldPiBaseFiles(input.intent),
      allowedWritePaths: policy.allowed_write_paths,
      allowedNewPaths: policy.allowed_new_paths,
    },
    controls: {
      canonicalPath: join(input.workspaceRoot, policy.attempt_id, "controls"),
      identity: input.controlsIdentity,
      modelsSha256: controls.models_sha256,
      settingsSha256: controls.settings_sha256,
    },
    user: { uid: policy.candidate_uid, gid: policy.candidate_gid },
    ...(input.userNamespace === undefined ? {} : { userNamespace: input.userNamespace }),
    candidateImage: policy.pi_image_repo_digest,
    gatewayImage: policy.gateway_image_repo_digest,
    fixture: input.fixture,
    gateway: {
      maxRequests: policy.max_gateway_requests,
      maxRequestBytes: policy.max_gateway_request_bytes,
      maxOutputTokens: policy.max_output_tokens,
      deadlineMs: taskWorldPiGatewayDeadlineMs(policy),
    },
    limits: taskWorldPiLimits(policy),
  })
}

function taskWorldPiGatewayDeadlineMs(policy: TaskWorldExecutionPolicy): number {
  return policy.workload_timeout_ms + TASK_WORLD_PI_DOCKER_CLI_TIMEOUT_MS
}

function taskWorldPiLimits(policy: TaskWorldExecutionPolicy): TaskWorldPiDockerRequestV5["limits"] {
  return {
    workload_timeout_ms: policy.workload_timeout_ms,
    docker_cli_timeout_ms: TASK_WORLD_PI_DOCKER_CLI_TIMEOUT_MS,
    candidate: CANDIDATE_LIMITS,
    gateway: GATEWAY_LIMITS,
  }
}

/**
 * True when every policy-bound request field still names this policy: identities, images, write
 * roster, fixed resource limits and stdin cap, the deterministic deadline, controls, and the
 * live-form gateway source digest.
 */
export function taskWorldPiRequestMatchesPolicy(
  request: TaskWorldPiDockerRequestV5,
  policy: TaskWorldExecutionPolicy,
): boolean {
  if (!validateTaskWorldPiDockerRequestV5(request).ok) return false
  const controls = taskWorldPiControls(policy)
  let liveGatewayDigest: string
  try {
    liveGatewayDigest = taskWorldPiGatewaySourceDigest(
      taskWorldPiGatewaySource({
        taskId: request.task_id,
        attemptId: request.attempt_id,
        model: request.model,
        candidateUid: request.candidate.user.uid,
        maxRequests: request.gateway.max_requests,
        maxRequestBytes: request.gateway.max_request_bytes,
        maxOutputTokens: request.gateway.max_output_tokens,
      }),
    )
  } catch {
    return false
  }
  return (
    request.task_id === policy.task_id &&
    request.attempt_id === policy.attempt_id &&
    request.policy_digest === policy.content_digest &&
    request.instruction_digest === policy.instruction_digest &&
    request.model === policy.model &&
    request.candidate.image_repo_digest === policy.pi_image_repo_digest &&
    request.gateway.image_repo_digest === policy.gateway_image_repo_digest &&
    request.candidate.user.uid === policy.candidate_uid &&
    request.candidate.user.gid === policy.candidate_gid &&
    canonicalJson(request.workspace.allowed_write_paths) ===
      canonicalJson(policy.allowed_write_paths) &&
    canonicalJson(request.workspace.allowed_new_paths) ===
      canonicalJson(policy.allowed_new_paths) &&
    request.gateway.max_requests === policy.max_gateway_requests &&
    request.gateway.max_request_bytes === policy.max_gateway_request_bytes &&
    request.gateway.max_output_tokens === policy.max_output_tokens &&
    canonicalJson(request.limits) === canonicalJson(taskWorldPiLimits(policy)) &&
    request.stdin.max_bytes === STDIN_MAX_BYTES &&
    request.gateway.deadline_ms === taskWorldPiGatewayDeadlineMs(policy) &&
    request.controls.models_sha256 === controls.models_sha256 &&
    request.controls.settings_sha256 === controls.settings_sha256 &&
    liveGatewayDigest === policy.gateway_source_digest
  )
}

function sha256(value: string): string {
  return `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`
}
