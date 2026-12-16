import { describe, expect, it } from "vitest"

import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import { parseOpenAiCompatibleEndpoint } from "../../src/contracts/pi-provider.js"
import {
  sealTaskWorldExecutionGrantV2,
  sealTaskWorldExecutionPolicyV4,
  TASK_WORLD_LIVE_CANDIDATE_GID,
  TASK_WORLD_LIVE_CANDIDATE_UID,
  TASK_WORLD_LIVE_WORKSPACE_LIMITS,
  taskWorldExecutionGrantV2BindingMessage,
  taskWorldLiveExecutionPolicyBindingMessage,
  taskWorldLivePolicyRetired,
  verifyTaskWorldExecutionGrantV2,
  verifyTaskWorldExecutionPolicyV4,
  verifyTaskWorldLiveExecutionPolicy,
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
import {
  EXAMPLE_COMPAT_ENDPOINT,
  EXAMPLE_CREDENTIAL_ENV,
  EXAMPLE_ENDPOINT,
  EXAMPLE_MODEL,
  EXAMPLE_SECOND_CREDENTIAL_ENV,
  EXAMPLE_SECOND_MODEL,
} from "../support/provider-selection.js"

// Verifies that provider-neutral live policy v4, grant v2, and Docker request v6 bind every
// operator-declared model, endpoint, egress authority, and credential environment variable
// deterministically without hardcoding any vendor or default model.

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

function buildSelectionRecords(selection: {
  endpoint: string
  model: string
  credentialEnvName: string
}) {
  const parsed = parseOpenAiCompatibleEndpoint(selection.endpoint)
  const programs = taskWorldPiLiveProgramDigests({
    taskId,
    attemptId,
    endpoint: parsed.baseUrl,
    credentialEnvName: selection.credentialEnvName,
    model: selection.model,
    maxRequests: 8,
    maxRequestBytes: 64 * 1024,
    maxOutputTokens: 128,
    requestTimeoutMs: 60_000,
    deadlineMs: 120_000,
  })
  const policyBody = {
    schema: "goppi.task_world_execution_policy.v4" as const,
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
    pi_version_claim: "declared_1_8_0_unverified" as const,
    image_identity: "declared_unverified" as const,
    tool_policy: "pi_1_8_0_local_tools_v1" as const,
    max_fresh_pi_attempts: 1 as const,
    max_gateway_requests: 8,
    max_gateway_request_bytes: 64 * 1024,
    max_output_tokens: 128,
    workload_timeout_ms: 60_000,
    max_reported_cost_usd: 0.25,
    reported_cost_is_not_provider_billing_cap: true as const,
    independent_acceptance: "local_controls_unverified" as const,
    merge_authority: "none" as const,
    provider: "openai_compatible" as const,
    endpoint: parsed.baseUrl,
    model: selection.model,
    candidate_uid: TASK_WORLD_LIVE_CANDIDATE_UID as 61_000,
    candidate_gid: TASK_WORLD_LIVE_CANDIDATE_GID as 61_000,
    workspace_layout: "docker_tmpfs_volume_v1" as const,
    workspace_limits: { ...TASK_WORLD_LIVE_WORKSPACE_LIMITS },
    network_profile: "internal_gateway_connect_relay_v1" as const,
    egress_authority: parsed.authority,
    gateway_credential_name: selection.credentialEnvName,
    gateway_source_digest: programs.gateway_source_digest,
    relay_source_digest: programs.relay_source_digest,
    host_binding: BINDING,
  }
  const policy = sealTaskWorldExecutionPolicyV4({
    ...policyBody,
    host_binding_mac: taskWorldHostKeyMac(
      KEY,
      taskWorldLiveExecutionPolicyBindingMessage(policyBody),
    ),
  })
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
    host_binding: BINDING,
  }
  const grant = sealTaskWorldExecutionGrantV2({
    ...grantBody,
    host_binding_mac: taskWorldHostKeyMac(KEY, taskWorldExecutionGrantV2BindingMessage(grantBody)),
  })
  const request = buildTaskWorldPiDockerRequestV6({
    attemptId,
    taskId,
    policyDigest: policy.content_digest,
    claimDigest: `sha256:${"f".repeat(64)}`,
    instructionDigest: digest,
    model: selection.model,
    endpoint: parsed.baseUrl,
    credentialName: selection.credentialEnvName,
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
      maxRequests: 8,
      maxRequestBytes: 64 * 1024,
      maxOutputTokens: 128,
      requestTimeoutMs: 60_000,
      deadlineMs: 120_000,
    },
    limits: LIMITS,
  })
  return { programs, policy, grant, request }
}

describe("provider-neutral live policy, grant, and request binding", () => {
  it.each([
    {
      name: "default neutral fixture selection",
      endpoint: EXAMPLE_ENDPOINT,
      model: EXAMPLE_MODEL,
      credentialEnvName: EXAMPLE_CREDENTIAL_ENV,
    },
    {
      name: "alternate endpoint, port, model, and credential env",
      endpoint: EXAMPLE_COMPAT_ENDPOINT,
      model: EXAMPLE_SECOND_MODEL,
      credentialEnvName: EXAMPLE_SECOND_CREDENTIAL_ENV,
    },
  ])("deterministically seals and verifies $name", (selection) => {
    const first = buildSelectionRecords(selection)
    const second = buildSelectionRecords(selection)
    expect(first.policy).toEqual(second.policy)
    expect(first.policy.schema).toBe("goppi.task_world_execution_policy.v4")
    const { content_digest: policyDigest, ...withMac } = first.policy
    const { host_binding_mac: policyMac, ...body } = withMac
    expect(policyMac).toBe(
      taskWorldHostKeyMac(
        KEY,
        calculateLengthPrefixedSha256([
          "goppi:task-world-execution-policy-host-binding:v4",
          canonicalJson(body),
        ]),
      ),
    )
    expect(policyDigest).toBe(
      calculateLengthPrefixedSha256([
        "goppi:task-world-execution-policy:v4",
        canonicalJson(withMac),
      ]),
    )
    expect(policyDigest).not.toBe(
      calculateLengthPrefixedSha256([
        "goppi:task-world-execution-policy:v3",
        canonicalJson(withMac),
      ]),
    )
    expect(taskWorldLivePolicyRetired(first.policy)).toBe(false)
    expect(first.grant).toEqual(second.grant)
    expect(first.request).toEqual(second.request)
    expect(verifyTaskWorldExecutionPolicyV4(JSON.parse(canonicalJson(first.policy)))).toEqual(
      first.policy,
    )
    expect(verifyTaskWorldLiveExecutionPolicy(JSON.parse(canonicalJson(first.policy)))).toEqual(
      first.policy,
    )
    expect(verifyTaskWorldExecutionGrantV2(JSON.parse(canonicalJson(first.grant)))).toEqual(
      first.grant,
    )
    expect(first.request.candidate.argv.at(-1)).toContain(
      `--model goppi_gateway/${selection.model}`,
    )
    const validated = validateTaskWorldPiDockerRequestV6(JSON.parse(canonicalJson(first.request)))
    expect(validated.ok).toBe(true)
    expect(taskWorldPiLiveRequestBindsPolicy(first.request, first.policy)).toBe(true)
  })

  it("never lets a request built for one provider selection bind a policy for another", () => {
    const primary = buildSelectionRecords({
      endpoint: EXAMPLE_ENDPOINT,
      model: EXAMPLE_MODEL,
      credentialEnvName: EXAMPLE_CREDENTIAL_ENV,
    })
    const alternate = buildSelectionRecords({
      endpoint: EXAMPLE_COMPAT_ENDPOINT,
      model: EXAMPLE_SECOND_MODEL,
      credentialEnvName: EXAMPLE_SECOND_CREDENTIAL_ENV,
    })
    expect(taskWorldPiLiveRequestBindsPolicy(primary.request, alternate.policy)).toBe(false)
    expect(taskWorldPiLiveRequestBindsPolicy(alternate.request, primary.policy)).toBe(false)
    expect(primary.programs.gateway_source_digest).not.toBe(
      alternate.programs.gateway_source_digest,
    )
    expect(primary.programs.relay_source_digest).not.toBe(alternate.programs.relay_source_digest)
  })
})
