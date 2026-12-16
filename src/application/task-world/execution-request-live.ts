import { join } from "node:path"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { taskWorldExecutionInstructionText } from "../../contracts/task-world-execution.js"
import {
  type TaskWorldLiveExecutionPolicy,
  taskWorldLivePolicyRetired,
} from "../../contracts/task-world-execution-v2.js"
import type { TaskWorldTaskIntent } from "../../contracts/task-world-task.js"
import type { TaskWorldWorkspaceIdentity } from "../../runtime/docker-contracts.js"
import {
  buildTaskWorldHistoricalPiDockerRequestV6,
  buildTaskWorldPiDockerRequestV6,
  type TaskWorldPiDockerRequestV6,
  validateTaskWorldPiDockerRequestV6,
} from "../../runtime/docker-pi-live-contracts.js"
import { taskWorldLiveGatewayTiming } from "./execution-policy-live.js"
import {
  TASK_WORLD_PI_DOCKER_CLI_TIMEOUT_MS,
  taskWorldPiBaseFiles,
  taskWorldPiControls,
} from "./execution-request.js"

// The v6 request of one live policy attempt, built only from the sealed live policy, the task's
// intent and the attempt copy `task run` publishes. The fixture (v5) request owner stays separate.

/**
 * The live pod's resource limits. The candidate's memory holds the 128 MiB runtime workspace, its
 * 64 MiB `/tmp` and the working-set headroom the v6 validator requires; the gateway's retained
 * output holds the ledger of the largest admitted policy (100 requests); the relay holds no state.
 */
const LIVE_LIMITS = Object.freeze({
  candidate: Object.freeze({
    memory_bytes: 1024 * 1024 * 1024,
    cpu_count: 1,
    pids: 256,
    output_bytes: 8 * 1024 * 1024,
    tmpfs_bytes: 64 * 1024 * 1024,
  }),
  gateway: Object.freeze({
    memory_bytes: 128 * 1024 * 1024,
    cpu_count: 1,
    pids: 64,
    output_bytes: 256 * 1024,
  }),
  relay: Object.freeze({ memory_bytes: 64 * 1024 * 1024, cpu_count: 1, pids: 32 }),
})

/** The request for one live policy attempt under `<workspaceRoot>/<attempt_id>/{workspace,controls}`. */
export function taskWorldPiLiveRequestForPolicy(
  input: Readonly<{
    policy: TaskWorldLiveExecutionPolicy
    intent: TaskWorldTaskIntent
    claimDigest: string
    workspaceRoot: string
    workspaceIdentity: TaskWorldWorkspaceIdentity
    controlsIdentity: TaskWorldWorkspaceIdentity
  }>,
): TaskWorldPiDockerRequestV6 {
  const { policy } = input
  const legacy = taskWorldLivePolicyRetired(policy)
  const controls = taskWorldPiControls(policy, legacy ? "historical" : "current")
  const timing = taskWorldLiveGatewayTiming(policy)
  const requestInput = structuredClone({
    attemptId: policy.attempt_id,
    taskId: policy.task_id,
    policyDigest: policy.content_digest,
    claimDigest: input.claimDigest,
    instructionDigest: policy.instruction_digest,
    model: policy.model,
    endpoint: policy.endpoint,
    credentialName: policy.gateway_credential_name,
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
    candidateImage: policy.pi_image_repo_digest,
    gatewayImage: policy.gateway_image_repo_digest,
    gateway: {
      maxRequests: policy.max_gateway_requests,
      maxRequestBytes: policy.max_gateway_request_bytes,
      maxOutputTokens: policy.max_output_tokens,
      requestTimeoutMs: timing.requestTimeoutMs,
      deadlineMs: timing.deadlineMs,
    },
    limits: {
      workload_timeout_ms: policy.workload_timeout_ms,
      docker_cli_timeout_ms: TASK_WORLD_PI_DOCKER_CLI_TIMEOUT_MS,
      ...LIVE_LIMITS,
    },
  })
  return legacy
    ? buildTaskWorldHistoricalPiDockerRequestV6(requestInput)
    : buildTaskWorldPiDockerRequestV6(requestInput)
}

/**
 * True when the request is exactly the one this policy and intent build for its own claim, attempt
 * root and copy identities, and its program digests are the ones the policy sealed. Every
 * policy-bound field is compared by rebuilding, so none can drift unnoticed.
 */
export function taskWorldPiLiveRequestMatchesPolicy(
  request: TaskWorldPiDockerRequestV6,
  policy: TaskWorldLiveExecutionPolicy,
  intent: TaskWorldTaskIntent,
): boolean {
  const workspaceRoot = taskWorldPiLiveAttemptRoot(request)
  if (!validateTaskWorldPiDockerRequestV6(request).ok || workspaceRoot === null) return false
  let expected: TaskWorldPiDockerRequestV6
  try {
    expected = taskWorldPiLiveRequestForPolicy({
      policy,
      intent,
      claimDigest: request.claim_digest,
      workspaceRoot,
      workspaceIdentity: request.workspace.identity,
      controlsIdentity: request.controls.identity,
    })
  } catch {
    return false
  }
  return (
    canonicalJson(expected) === canonicalJson(request) &&
    request.gateway.source_digest === policy.gateway_source_digest &&
    request.relay.source_digest === policy.relay_source_digest
  )
}

/** The attempt root a v6 request names, or null when its workspace path lacks its reserved leaf. */
export function taskWorldPiLiveAttemptRoot(request: TaskWorldPiDockerRequestV6): string | null {
  const path = request.workspace.canonical_path
  const suffix = `/${request.workspace.source_leaf_relative}`
  return path.length > suffix.length && path.endsWith(suffix) ? path.slice(0, -suffix.length) : null
}
