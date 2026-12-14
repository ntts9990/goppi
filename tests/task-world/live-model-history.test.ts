import { describe, expect, it } from "vitest"

import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import { GLM_CODING_PLAN_URL } from "../../src/contracts/pi-provider.js"
import {
  TASK_WORLD_LIVE_CANDIDATE_GID,
  TASK_WORLD_LIVE_CANDIDATE_UID,
  TASK_WORLD_LIVE_WORKSPACE_LIMITS,
  taskWorldExecutionGrantV2BindingMessage,
  taskWorldExecutionPolicyV2BindingMessage,
  verifyTaskWorldExecutionGrantV2,
  verifyTaskWorldExecutionPolicyV2,
} from "../../src/contracts/task-world-execution-v2.js"
import {
  type TaskWorldHostBinding,
  taskWorldHostKeyMac,
} from "../../src/contracts/task-world-host-authorization.js"
import {
  buildTaskWorldPiDockerRequestV6,
  taskWorldPiLiveProgramDigests,
  taskWorldPiLiveRequestBindsPolicy,
  validateTaskWorldPiDockerRequestV6,
} from "../../src/runtime/docker-pi-live-contracts.js"

// The live records a glm-5.3 attempt sealed before the live model became glm-5.3-flash
// (2026-11-23). Every expected byte and digest below was recorded from the code before that switch
// (integration tip b51a1b9), so the readers that keep such records readable and verifiable are
// checked against an oracle outside the changed path. The records are rebuilt here from their
// frozen domains, not through a current writer, which no longer seals them.

/** Frozen with the records: the content domains of a policy and grant v2. */
const POLICY_V2_DOMAIN = "goppi:task-world-execution-policy:v2"
const GRANT_V2_DOMAIN = "goppi:task-world-execution-grant:v2"
/** A host key standing in for an account's: these records verify only under it. */
const KEY = new Uint8Array(32).fill(7)
const digest = `sha256:${"a".repeat(64)}`
const taskId = `task-${"b".repeat(32)}`
const testId = `test-${"c".repeat(32)}`
const attemptId = `pi-${"d".repeat(32)}`
const BINDING: TaskWorldHostBinding = {
  operator_uid: 501,
  host_identity: "host-a",
  docker_context_name: "desktop-linux",
  docker_engine_id: "engine-a",
}
const PI_IMAGE = `goppi-pi@sha256:${"b".repeat(64)}`
const GATEWAY_IMAGE = `node@sha256:${"c".repeat(64)}`
/** The program fields of the attempt below; its policy chose a 60 s workload. */
const PROGRAM_FIELDS = {
  taskId,
  attemptId,
  model: "glm-5.3",
  maxRequests: 8,
  maxRequestBytes: 64 * 1024,
  maxOutputTokens: 128,
  requestTimeoutMs: 60_000,
  deadlineMs: 60_000 + 60_000,
} as const

/** Recorded for Pi 1.8.0 (0.0.3 compatibility baseline). */
const RECORDED = {
  gateway_source_digest: "sha256:c8c8767b6c1a43386e8993533336dabe4b5151d6d8b15cb5df6fd19e3875cf80",
  relay_source_digest: "sha256:4fa38a6e598dbc4487c94468f254952e6fcb9b65585167482199e21e4efd17ff",
  policy_mac: "hmac-sha256:62374ccb5c2a68eb28fb326d20b97ddd45b635c502d9a83ed6291d22b1bfb4c9",
  policy_digest: "sha256:aa3345dd772a3af7c8f5457dc71e6631bfad62a5668593e4fe99e2d96b6e21f3",
  grant_mac: "hmac-sha256:538a94237a437368f9d00cccc0c0fe31fd22d3243beb8f112c942e0b89904cda",
  grant_digest: "sha256:c8676782c0bf78373b6f76917ef7e782c1a781cb33302bf4d2c828294d9e9c7d",
  request_digest: "sha256:0503271925f0cc376bc724bd77fabcd842118e815424fb83958d243a83762dc2",
} as const

/** Seals a frozen record as its version did: MAC over its binding message, then its digest. */
function sealed(
  domain: string,
  body: Readonly<Record<string, unknown>>,
  bindingMessage: (body: never) => string,
): Readonly<Record<string, unknown>> {
  const withMac = {
    ...body,
    host_binding_mac: taskWorldHostKeyMac(KEY, bindingMessage(body as never)),
  }
  return {
    ...withMac,
    content_digest: calculateLengthPrefixedSha256([domain, canonicalJson(withMac)]),
  }
}

function historicalPolicy(): Readonly<Record<string, unknown>> {
  return sealed(
    POLICY_V2_DOMAIN,
    {
      schema: "goppi.task_world_execution_policy.v2",
      task_id: taskId,
      test_id: testId,
      attempt_id: attemptId,
      task_intent_digest: digest,
      task_created_digest: digest,
      file_review_digest: digest,
      selected_file_manifest_digest: digest,
      workspace_content_digest: digest,
      workspace_binding_digest: digest,
      acceptance_candidate_digest: digest,
      acceptance_seal_digest: digest,
      calibration_result_digest: digest,
      instruction_digest: digest,
      allowed_write_paths: ["src/a.ts", "src/b.ts"],
      allowed_new_paths: ["src/new.ts"],
      pi_image_repo_digest: PI_IMAGE,
      gateway_image_repo_digest: GATEWAY_IMAGE,
      pi_version_claim: "declared_1_8_0_unverified",
      image_identity: "declared_unverified",
      tool_policy: "pi_1_8_0_local_tools_v1",
      max_fresh_pi_attempts: 1,
      max_gateway_requests: 8,
      max_gateway_request_bytes: 64 * 1024,
      max_output_tokens: 128,
      workload_timeout_ms: 60_000,
      max_reported_cost_usd: 0.25,
      reported_cost_is_not_provider_billing_cap: true,
      independent_acceptance: "local_controls_unverified",
      merge_authority: "none",
      provider: "zai_coding_plan",
      endpoint: GLM_CODING_PLAN_URL,
      model: "glm-5.3",
      candidate_uid: TASK_WORLD_LIVE_CANDIDATE_UID,
      candidate_gid: TASK_WORLD_LIVE_CANDIDATE_GID,
      workspace_layout: "docker_tmpfs_volume_v1",
      workspace_limits: { ...TASK_WORLD_LIVE_WORKSPACE_LIMITS },
      network_profile: "internal_gateway_connect_relay_v1",
      egress_authority: "api.z.ai:443",
      gateway_credential_name: "ZAI_API_KEY",
      gateway_source_digest: RECORDED.gateway_source_digest,
      relay_source_digest: RECORDED.relay_source_digest,
      host_binding: BINDING,
    },
    taskWorldExecutionPolicyV2BindingMessage,
  )
}

function historicalGrant(policyDigest: string): Readonly<Record<string, unknown>> {
  return sealed(
    GRANT_V2_DOMAIN,
    {
      schema: "goppi.task_world_execution_grant.v2",
      task_id: taskId,
      attempt_id: attemptId,
      policy_digest: policyDigest,
      authorization_id: `grant-${"e".repeat(32)}`,
      authorized_by: "operator-declared",
      authorized_at: "2026-11-19T00:00:00.000Z",
      expires_at: "2026-11-19T01:00:00.000Z",
      max_gateway_requests: 8,
      max_reported_cost_usd: 0.25,
      provenance: "operator_declared_unverified",
      accepts_unverified_local_review: true,
      reported_cost_is_not_provider_billing_cap: true,
      host_binding: BINDING,
    },
    taskWorldExecutionGrantV2BindingMessage,
  )
}

const IDENTITY = { dev: "16777234", ino: "1234", uid: 501, gid: 20, mode: 0o40700 } as const
const LIMITS = {
  workload_timeout_ms: 60_000,
  docker_cli_timeout_ms: 60_000,
  candidate: {
    memory_bytes: 1024 * 1024 * 1024,
    cpu_count: 1,
    pids: 256,
    output_bytes: 8 * 1024 * 1024,
    tmpfs_bytes: 64 * 1024 * 1024,
  },
  gateway: { memory_bytes: 128 * 1024 * 1024, cpu_count: 1, pids: 64, output_bytes: 256 * 1024 },
  relay: { memory_bytes: 64 * 1024 * 1024, cpu_count: 1, pids: 32 },
} as const

function historicalRequest() {
  return buildTaskWorldPiDockerRequestV6({
    attemptId,
    taskId,
    policyDigest: RECORDED.policy_digest,
    claimDigest: `sha256:${"f".repeat(64)}`,
    instructionDigest: digest,
    model: "glm-5.3",
    instruction: "Make src/a.ts export the pending state.",
    workspace: {
      canonicalPath: `/private/attempts/${attemptId}/workspace`,
      identity: IDENTITY,
      baseFiles: [
        { path: "src/a.ts", mode: "100644", sha256: digest, size_bytes: 12 },
        { path: "src/b.ts", mode: "100644", sha256: digest, size_bytes: 34 },
      ],
      allowedWritePaths: ["src/a.ts", "src/b.ts"],
      allowedNewPaths: ["src/new.ts"],
    },
    controls: {
      canonicalPath: `/private/attempts/${attemptId}/controls`,
      identity: IDENTITY,
      modelsSha256: `sha256:${"1".repeat(64)}`,
      settingsSha256: `sha256:${"2".repeat(64)}`,
    },
    candidateImage: PI_IMAGE,
    gatewayImage: GATEWAY_IMAGE,
    gateway: {
      maxRequests: PROGRAM_FIELDS.maxRequests,
      maxRequestBytes: PROGRAM_FIELDS.maxRequestBytes,
      maxOutputTokens: PROGRAM_FIELDS.maxOutputTokens,
      requestTimeoutMs: PROGRAM_FIELDS.requestTimeoutMs,
      deadlineMs: PROGRAM_FIELDS.deadlineMs,
    },
    limits: LIMITS,
  })
}

describe("live records sealed for glm-5.3", () => {
  it("regenerates the attempt's gateway and relay programs byte for byte", () => {
    expect(taskWorldPiLiveProgramDigests(PROGRAM_FIELDS)).toEqual({
      gateway_source_digest: RECORDED.gateway_source_digest,
      relay_source_digest: RECORDED.relay_source_digest,
    })
  })

  it("keeps the policy and grant v2 verifiable with their recorded MACs and digests", () => {
    const policy = verifyTaskWorldExecutionPolicyV2(historicalPolicy())
    expect(policy.model).toBe("glm-5.3")
    expect(policy.host_binding_mac).toBe(RECORDED.policy_mac)
    expect(policy.content_digest).toBe(RECORDED.policy_digest)
    const grant = verifyTaskWorldExecutionGrantV2(historicalGrant(policy.content_digest))
    expect(grant.host_binding_mac).toBe(RECORDED.grant_mac)
    expect(grant.content_digest).toBe(RECORDED.grant_digest)
  })

  it("validates and rebuilds the attempt's v6 request with its recorded digest", () => {
    const request = historicalRequest()
    expect(request.model).toBe("glm-5.3")
    expect(request.candidate.argv.at(-1)).toContain("--model zai/glm-5.3:low")
    expect(request.gateway.source_digest).toBe(RECORDED.gateway_source_digest)
    expect(request.relay.source_digest).toBe(RECORDED.relay_source_digest)
    const validated = validateTaskWorldPiDockerRequestV6(JSON.parse(canonicalJson(request)))
    expect(validated.ok && validated.requestDigest).toBe(RECORDED.request_digest)
    // The recorded request reads as the recorded policy's attempt: its model and both programs.
    const policy = verifyTaskWorldExecutionPolicyV2(historicalPolicy())
    expect(taskWorldPiLiveRequestBindsPolicy(request, policy)).toBe(true)
  })
})
