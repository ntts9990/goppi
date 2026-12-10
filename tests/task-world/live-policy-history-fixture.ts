import { randomBytes } from "node:crypto"

import { readTaskWorldExecutionPolicyBasis } from "../../src/application/task-world/execution-policy.js"
import { taskWorldLivePolicyProgramDigests } from "../../src/application/task-world/execution-policy-live.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import { GLM_CODING_PLAN_URL } from "../../src/contracts/pi-provider.js"
import {
  sealTaskWorldExecutionClaimV2,
  TASK_WORLD_LIVE_CANDIDATE_GID,
  TASK_WORLD_LIVE_CANDIDATE_UID,
  TASK_WORLD_LIVE_WORKSPACE_LIMITS,
  type TaskWorldExecutionClaimV2,
  type TaskWorldExecutionGrantV2,
  type TaskWorldExecutionPolicyV2,
  type TaskWorldExecutionPolicyV2Body,
  verifyTaskWorldExecutionPolicyV2,
} from "../../src/contracts/task-world-execution-v2.js"
import { taskWorldHostAuthorizationReceipt } from "../../src/contracts/task-world-host-authorization.js"
import { writeImmutableProjectJson } from "../../src/project/immutable-artifacts.js"
import { canonicalProjectRoot } from "../../src/project/private-filesystem.js"
import type { DockerDaemonBinding } from "../../src/runtime/docker-store.js"
import type { TaskWorldHostAuthorizationStore } from "../../src/runtime/task-world-host-authorization-store.js"

// Live policies v2 as builds before the glm-5.3 retirement (2026-11-23) sealed them. Nothing in the
// product seals one any more, so a test that reads one writes it where those builds did, under the
// frozen content domain; `live-model-history.test.ts` pins these bytes to the earlier builds'.

/** Frozen with the records: the content domain of a live policy v2. */
const LIVE_POLICY_V2_DOMAIN = "goppi:task-world-execution-policy:v2"

/** A policy v2 record from its body and host-binding MAC: the frozen-domain digest, then verified. */
export function historicalLivePolicyV2(
  body: TaskWorldExecutionPolicyV2Body,
  hostBindingMac: string,
): TaskWorldExecutionPolicyV2 {
  const record = { ...body, host_binding_mac: hostBindingMac }
  return verifyTaskWorldExecutionPolicyV2({
    ...record,
    content_digest: calculateLengthPrefixedSha256([LIVE_POLICY_V2_DOMAIN, canonicalJson(record)]),
  })
}

/**
 * Seals and stores the task's live policy v2 (`glm-5.3`) as an earlier build's `task policy` did:
 * the task's basis, the programs generated for that model, the binding `daemon` observes here and
 * the MAC under this account's host key. The limits are the ones the task CLI tests choose.
 */
export async function writeHistoricalLivePolicyV2(
  input: Readonly<{
    projectRoot: string
    taskId: string
    testId: string
    piImage: string
    gatewayImage: string
    hostStore: TaskWorldHostAuthorizationStore
    daemon: DockerDaemonBinding
  }>,
): Promise<TaskWorldExecutionPolicyV2> {
  const basis = await readTaskWorldExecutionPolicyBasis(
    input.projectRoot,
    input.taskId,
    input.testId,
  )
  if (basis.state !== "ready") throw new Error(`task not ready: ${basis.refusal}`)
  const observed = input.hostStore.observeBinding(input.daemon)
  if (observed.state !== "observed") throw new Error("host binding not observable")
  const fields = {
    task_id: input.taskId,
    attempt_id: `pi-${randomBytes(16).toString("hex")}`,
    model: "glm-5.3",
    max_gateway_requests: 4,
    max_gateway_request_bytes: 64 * 1024,
    max_output_tokens: 256,
    workload_timeout_ms: 60_000,
  } as const
  const body: TaskWorldExecutionPolicyV2Body = {
    schema: "goppi.task_world_execution_policy.v2",
    ...basis.fields,
    ...fields,
    allowed_new_paths: ["src/new.js"],
    pi_image_repo_digest: input.piImage,
    gateway_image_repo_digest: input.gatewayImage,
    pi_version_claim: "declared_1_5_0_unverified",
    image_identity: "declared_unverified",
    tool_policy: "pi_1_5_0_local_tools_v1",
    max_fresh_pi_attempts: 1,
    max_reported_cost_usd: 0.25,
    reported_cost_is_not_provider_billing_cap: true,
    independent_acceptance: "local_controls_unverified",
    merge_authority: "none",
    provider: "zai_coding_plan",
    endpoint: GLM_CODING_PLAN_URL,
    candidate_uid: TASK_WORLD_LIVE_CANDIDATE_UID,
    candidate_gid: TASK_WORLD_LIVE_CANDIDATE_GID,
    workspace_layout: "docker_tmpfs_volume_v1",
    workspace_limits: { ...TASK_WORLD_LIVE_WORKSPACE_LIMITS },
    network_profile: "internal_gateway_connect_relay_v1",
    egress_authority: "api.z.ai:443",
    gateway_credential_name: "ZAI_API_KEY",
    ...taskWorldLivePolicyProgramDigests(fields),
    host_binding: observed.binding,
  }
  const sealed = await input.hostStore.sealPolicyBinding(body)
  if (sealed.state !== "sealed") throw new Error(`host key cannot seal: ${sealed.state}`)
  const policy = historicalLivePolicyV2(body, sealed.host_binding_mac)
  const root = await canonicalProjectRoot(input.projectRoot)
  await writeImmutableProjectJson(
    root,
    `.goppi/task-world-tasks/${input.taskId}/31-live-execution-policy.json`,
    policy,
    { parent: "require_existing" },
  )
  return policy
}

/**
 * Claims a policy v2's grant as an earlier build's `task run` did before dispatching: both host
 * records under this account's key, then the project's grant and claim. No current path claims a
 * retired policy, so a test that reads such an attempt records it here.
 */
export async function writeHistoricalLiveClaimV2(
  input: Readonly<{
    projectRoot: string
    policy: TaskWorldExecutionPolicyV2
    grant: TaskWorldExecutionGrantV2
    hostStore: TaskWorldHostAuthorizationStore
    daemon: DockerDaemonBinding
  }>,
): Promise<TaskWorldExecutionClaimV2> {
  const { policy, grant } = input
  const subject = {
    authorization_id: grant.authorization_id,
    grant_digest: grant.content_digest,
    policy_digest: policy.content_digest,
    attempt_id: policy.attempt_id,
  }
  const acquired = await input.hostStore.acquire({
    daemon: input.daemon,
    authorizationId: subject.authorization_id,
    grantDigest: subject.grant_digest,
    policyDigest: subject.policy_digest,
    attemptId: subject.attempt_id,
  })
  if (acquired.state !== "acquired") throw new Error(`host records not acquired: ${acquired.state}`)
  const claim = sealTaskWorldExecutionClaimV2({
    schema: "goppi.task_world_execution_claim.v2",
    task_id: policy.task_id,
    attempt_id: policy.attempt_id,
    policy_digest: policy.content_digest,
    grant_digest: grant.content_digest,
    claimed_at: new Date().toISOString(),
    state: "consumed_before_dispatch",
    provider_contact: "unknown_until_process_receipt",
    authorization_source: "operator_declared_unverified",
    dispatch_authority: "not_granted_by_claim",
    producer_authenticity: "project_local_not_established",
    host_authorization: taskWorldHostAuthorizationReceipt(subject, acquired.record_digests),
  })
  const root = await canonicalProjectRoot(input.projectRoot)
  const task = `.goppi/task-world-tasks/${policy.task_id}`
  for (const [name, record] of [
    ["36-live-execution-grant.json", grant],
    ["41-live-execution-claim.json", claim],
  ] as const)
    await writeImmutableProjectJson(root, `${task}/${name}`, record, { parent: "require_existing" })
  return claim
}
