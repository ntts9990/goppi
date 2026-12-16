import { describe, expect, it } from "vitest"
import { classifyTaskWorldLiveAttempt } from "../../src/application/task-world/execution-attempt-live.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import {
  checkTaskWorldExecutionGrantV2,
  sealTaskWorldExecutionGrantV2,
  TASK_WORLD_LEGACY_LIVE,
  TASK_WORLD_LIVE_CANDIDATE_GID,
  TASK_WORLD_LIVE_CANDIDATE_UID,
  TASK_WORLD_LIVE_WORKSPACE_LIMITS,
  taskWorldExecutionGrantV2BindingMessage,
  taskWorldExecutionV2BoundHere,
  taskWorldLiveExecutionPolicyBindingMessage,
  taskWorldLivePolicyRetired,
  verifyTaskWorldLiveExecutionPolicy,
} from "../../src/contracts/task-world-execution-v2.js"
import { taskWorldHostKeyMac } from "../../src/contracts/task-world-host-authorization.js"
import {
  buildTaskWorldPiDockerRequestV6,
  taskWorldPiLiveProgramDigests,
  validateTaskWorldPiDockerRequestV6,
} from "../../src/runtime/docker-pi-live-contracts.js"
import { TASK_WORLD_PI_LIVE_LEGACY_PROFILE } from "../../src/runtime/task-world-pi-live-gateway.js"
import { taskWorldPiCandidateArgv } from "../../src/runtime/task-world-pi-socket-fixture-v1.js"

const KEY = new Uint8Array(32).fill(7)
const digest = `sha256:${"a".repeat(64)}`
const taskId = `task-${"b".repeat(32)}`
const testId = `test-${"c".repeat(32)}`
const attemptId = `pi-${"d".repeat(32)}`
const binding = {
  operator_uid: 501,
  host_identity: "host-a",
  docker_context_name: "desktop-linux",
  docker_engine_id: "engine-a",
} as const

const recordedV2 = {
  policyMac: "hmac-sha256:62374ccb5c2a68eb28fb326d20b97ddd45b635c502d9a83ed6291d22b1bfb4c9",
  policyDigest: "sha256:aa3345dd772a3af7c8f5457dc71e6631bfad62a5668593e4fe99e2d96b6e21f3",
  gatewayDigest: "sha256:c8c8767b6c1a43386e8993533336dabe4b5151d6d8b15cb5df6fd19e3875cf80",
  relayDigest: "sha256:4fa38a6e598dbc4487c94468f254952e6fcb9b65585167482199e21e4efd17ff",
  requestDigest: "sha256:0503271925f0cc376bc724bd77fabcd842118e815424fb83958d243a83762dc2",
} as const

function historicalPolicy(schema: "v2" | "v3") {
  const model = schema === "v2" ? TASK_WORLD_LEGACY_LIVE.v2Model : TASK_WORLD_LEGACY_LIVE.v3Model
  const programs = taskWorldPiLiveProgramDigests({
    profile: TASK_WORLD_PI_LIVE_LEGACY_PROFILE,
    taskId,
    attemptId,
    endpoint: TASK_WORLD_LEGACY_LIVE.endpoint,
    credentialEnvName: TASK_WORLD_LEGACY_LIVE.credentialName,
    model,
    maxRequests: 8,
    maxRequestBytes: 64 * 1024,
    maxOutputTokens: 128,
    requestTimeoutMs: 60_000,
    deadlineMs: 120_000,
  })
  const body = {
    schema: `goppi.task_world_execution_policy.${schema}`,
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
    pi_image_repo_digest: `goppi-pi@sha256:${"b".repeat(64)}`,
    gateway_image_repo_digest: `node@sha256:${"c".repeat(64)}`,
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
    provider: TASK_WORLD_LEGACY_LIVE.provider,
    endpoint: TASK_WORLD_LEGACY_LIVE.endpoint,
    model,
    candidate_uid: TASK_WORLD_LIVE_CANDIDATE_UID,
    candidate_gid: TASK_WORLD_LIVE_CANDIDATE_GID,
    workspace_layout: "docker_tmpfs_volume_v1",
    workspace_limits: { ...TASK_WORLD_LIVE_WORKSPACE_LIMITS },
    network_profile: "internal_gateway_connect_relay_v1",
    egress_authority: TASK_WORLD_LEGACY_LIVE.egressAuthority,
    gateway_credential_name: TASK_WORLD_LEGACY_LIVE.credentialName,
    gateway_source_digest: programs.gateway_source_digest,
    relay_source_digest: programs.relay_source_digest,
    host_binding: binding,
  }
  const bindingMessage = taskWorldLiveExecutionPolicyBindingMessage(body as never)
  const withMac = {
    ...body,
    host_binding_mac: taskWorldHostKeyMac(KEY, bindingMessage),
  }
  const policy = verifyTaskWorldLiveExecutionPolicy({
    ...withMac,
    content_digest: calculateLengthPrefixedSha256([
      `goppi:task-world-execution-policy:${schema}`,
      canonicalJson(withMac),
    ]),
  })
  return { policy, programs }
}

describe("stored 0.0.3 live policy bytes", () => {
  it("reads the recorded v2 policy and its program and request digests", () => {
    const { policy, programs } = historicalPolicy("v2")
    expect(policy.host_binding_mac).toBe(recordedV2.policyMac)
    expect(policy.content_digest).toBe(recordedV2.policyDigest)
    expect(programs).toEqual({
      gateway_source_digest: recordedV2.gatewayDigest,
      relay_source_digest: recordedV2.relayDigest,
    })
    expect(
      taskWorldExecutionV2BoundHere(
        policy,
        binding,
        (message, mac) => taskWorldHostKeyMac(KEY, message) === mac,
      ),
    ).toBe(true)
    expect(taskWorldLivePolicyRetired(policy)).toBe(true)

    const draft = buildTaskWorldPiDockerRequestV6({
      attemptId,
      taskId,
      policyDigest: policy.content_digest,
      claimDigest: `sha256:${"f".repeat(64)}`,
      instructionDigest: digest,
      model: TASK_WORLD_LEGACY_LIVE.v2Model,
      endpoint: TASK_WORLD_LEGACY_LIVE.endpoint,
      credentialName: TASK_WORLD_LEGACY_LIVE.credentialName,
      instruction: "Make src/a.ts export the pending state.",
      workspace: {
        canonicalPath: `/private/attempts/${attemptId}/workspace`,
        identity: { dev: "16777234", ino: "1234", uid: 501, gid: 20, mode: 0o40700 },
        baseFiles: [
          { path: "src/a.ts", mode: "100644", sha256: digest, size_bytes: 12 },
          { path: "src/b.ts", mode: "100644", sha256: digest, size_bytes: 34 },
        ],
        allowedWritePaths: ["src/a.ts", "src/b.ts"],
        allowedNewPaths: ["src/new.ts"],
      },
      controls: {
        canonicalPath: `/private/attempts/${attemptId}/controls`,
        identity: { dev: "16777234", ino: "1234", uid: 501, gid: 20, mode: 0o40700 },
        modelsSha256: `sha256:${"1".repeat(64)}`,
        settingsSha256: `sha256:${"2".repeat(64)}`,
      },
      candidateImage: `goppi-pi@sha256:${"b".repeat(64)}`,
      gatewayImage: `node@sha256:${"c".repeat(64)}`,
      gateway: {
        maxRequests: 8,
        maxRequestBytes: 64 * 1024,
        maxOutputTokens: 128,
        requestTimeoutMs: 60_000,
        deadlineMs: 120_000,
      },
      limits: {
        workload_timeout_ms: 60_000,
        docker_cli_timeout_ms: 60_000,
        candidate: {
          memory_bytes: 1024 * 1024 * 1024,
          cpu_count: 1,
          pids: 256,
          output_bytes: 8 * 1024 * 1024,
          tmpfs_bytes: 64 * 1024 * 1024,
        },
        gateway: {
          memory_bytes: 128 * 1024 * 1024,
          cpu_count: 1,
          pids: 64,
          output_bytes: 256 * 1024,
        },
        relay: { memory_bytes: 64 * 1024 * 1024, cpu_count: 1, pids: 32 },
      },
    })
    const request = {
      ...draft,
      profile: TASK_WORLD_PI_LIVE_LEGACY_PROFILE,
      candidate: {
        ...draft.candidate,
        argv: taskWorldPiCandidateArgv(TASK_WORLD_LEGACY_LIVE.v2Model, "historical"),
      },
      gateway: { ...draft.gateway, source_digest: programs.gateway_source_digest },
      relay: { ...draft.relay, source_digest: programs.relay_source_digest },
    }
    const verified = validateTaskWorldPiDockerRequestV6(request)
    expect(verified.ok).toBe(true)
    if (verified.ok) expect(verified.requestDigest).toBe(recordedV2.requestDigest)
  })

  it("reads an earlier v3 only under its original provider and digest domain", () => {
    const { policy } = historicalPolicy("v3")
    expect(policy.schema).toBe("goppi.task_world_execution_policy.v3")
    expect(taskWorldLivePolicyRetired(policy)).toBe(true)
    expect(
      taskWorldExecutionV2BoundHere(
        policy,
        binding,
        (message, mac) => taskWorldHostKeyMac(KEY, message) === mac,
      ),
    ).toBe(true)
    expect(() =>
      verifyTaskWorldLiveExecutionPolicy({ ...policy, provider: "openai_compatible" }),
    ).toThrow()
    expect(() =>
      verifyTaskWorldLiveExecutionPolicy({ ...policy, content_digest: digest }),
    ).toThrow()
  })

  it.each(["v2", "v3"] as const)(
    "keeps an unclaimed %s policy readable but refuses new execution",
    (version) => {
      const { policy } = historicalPolicy(version)
      const grantBody = {
        schema: "goppi.task_world_execution_grant.v2" as const,
        task_id: taskId,
        attempt_id: attemptId,
        policy_digest: policy.content_digest,
        authorization_id: `grant-${"e".repeat(32)}`,
        authorized_by: "operator-declared",
        authorized_at: "2026-11-19T00:00:00.000Z",
        expires_at: "2026-11-19T01:00:00.000Z",
        max_gateway_requests: 8,
        max_reported_cost_usd: 0.25,
        provenance: "operator_declared_unverified" as const,
        accepts_unverified_local_review: true as const,
        reported_cost_is_not_provider_billing_cap: true as const,
        host_binding: binding,
      }
      const grant = sealTaskWorldExecutionGrantV2({
        ...grantBody,
        host_binding_mac: taskWorldHostKeyMac(
          KEY,
          taskWorldExecutionGrantV2BindingMessage(grantBody),
        ),
      })
      expect(
        checkTaskWorldExecutionGrantV2({
          policy,
          grant,
          observed: binding,
          verifyHostBindingMac: (message, mac) => taskWorldHostKeyMac(KEY, message) === mac,
          storedGrant: null,
          storedClaim: null,
          nowMs: Date.parse("2026-11-19T00:30:00.000Z"),
        }),
      ).toBe("policy_model_retired")
      expect(
        classifyTaskWorldLiveAttempt({
          policy,
          grant: null,
          claim: null,
          snapshot: null,
          hostRecords: "not_consumed",
          nowMs: Date.parse("2026-11-19T00:30:00.000Z"),
        }).policy_attempt,
      ).toBe("model_retired")
    },
  )
})
