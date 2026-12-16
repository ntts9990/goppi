import { describe, expect, it } from "vitest"

import {
  sealTaskWorldExecutionClaim,
  sealTaskWorldExecutionGrant,
  sealTaskWorldExecutionPolicy,
  type TaskWorldExecutionClaim,
} from "../../src/contracts/task-world-execution.js"
import {
  checkTaskWorldExecutionGrantV2,
  isTaskWorldLivePolicyModel,
  sealTaskWorldExecutionClaimV2,
  sealTaskWorldExecutionGrantV2,
  sealTaskWorldExecutionPolicyV4,
  TASK_WORLD_LIVE_CANDIDATE_GID,
  TASK_WORLD_LIVE_CANDIDATE_UID,
  TASK_WORLD_LIVE_WORKSPACE_LIMITS,
  type TaskWorldExecutionClaimV2,
  type TaskWorldExecutionGrantV2,
  type TaskWorldLiveExecutionPolicy,
  taskWorldExecutionGrantV2BindingMessage,
  taskWorldExecutionV2BoundHere,
  taskWorldLiveExecutionPolicyBindingMessage,
  verifyTaskWorldExecutionClaimV2,
  verifyTaskWorldExecutionGrantV2,
  verifyTaskWorldExecutionPolicyV4,
  verifyTaskWorldLiveExecutionPolicy,
} from "../../src/contracts/task-world-execution-v2.js"
import {
  type TaskWorldHostBinding,
  taskWorldHostAuthorizationKeys,
  taskWorldHostAuthorizationReceipt,
  taskWorldHostKeyMac,
  taskWorldHostKeyMacMatches,
} from "../../src/contracts/task-world-host-authorization.js"
import {
  EXAMPLE_COMPAT_ENDPOINT,
  EXAMPLE_CREDENTIAL_ENV,
  EXAMPLE_ENDPOINT,
  EXAMPLE_ENDPOINT_AUTHORITY,
  EXAMPLE_MODEL,
  EXAMPLE_SECOND_CREDENTIAL_ENV,
  EXAMPLE_SECOND_MODEL,
} from "../support/provider-selection.js"

const digest = `sha256:${"a".repeat(64)}`
const taskId = `task-${"b".repeat(32)}`
const testId = `test-${"c".repeat(32)}`
const attemptId = `pi-${"d".repeat(32)}`
const authorizationId = `grant-${"e".repeat(32)}`
// Host keys stand in for the store's: the decision under test only ever sees a verifier.
const KEY = new Uint8Array(32).fill(7)
const OTHER_KEY = new Uint8Array(32).fill(9)
const BINDING: TaskWorldHostBinding = {
  operator_uid: 501,
  host_identity: "host-a",
  docker_context_name: "desktop-linux",
  docker_engine_id: "engine-a",
}
/** The fields a v1 record lacks, removed from a live body. */
function without(value: Readonly<Record<string, unknown>>, keys: readonly string[]) {
  return Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)))
}
const LIVE_ONLY_POLICY_FIELDS = [
  "provider",
  "endpoint",
  "workspace_layout",
  "workspace_limits",
  "egress_authority",
  "gateway_credential_name",
  "relay_source_digest",
  "host_binding",
]
const verifierFor = (key: Uint8Array) => (message: string, mac: string) =>
  taskWorldHostKeyMacMatches(key, message, mac)

function policyBody(overrides: Readonly<Record<string, unknown>> = {}) {
  return {
    schema: "goppi.task_world_execution_policy.v4",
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
    provider: "openai_compatible",
    endpoint: EXAMPLE_ENDPOINT,
    model: EXAMPLE_MODEL,
    candidate_uid: TASK_WORLD_LIVE_CANDIDATE_UID,
    candidate_gid: TASK_WORLD_LIVE_CANDIDATE_GID,
    workspace_layout: "docker_tmpfs_volume_v1",
    workspace_limits: { ...TASK_WORLD_LIVE_WORKSPACE_LIMITS },
    network_profile: "internal_gateway_connect_relay_v1",
    egress_authority: "api.example-provider.test:443",
    gateway_credential_name: "EXAMPLE_PROVIDER_API_KEY",
    gateway_source_digest: `sha256:${"1".repeat(64)}`,
    relay_source_digest: `sha256:${"2".repeat(64)}`,
    host_binding: BINDING,
    ...overrides,
  } as const
}

/** Seals a body as the store would: MAC under `key` over the contract's message, then digest. */
function sealPolicy(
  overrides: Readonly<Record<string, unknown>> = {},
  key: Uint8Array = KEY,
): TaskWorldLiveExecutionPolicy {
  const body = policyBody(overrides)
  return sealTaskWorldExecutionPolicyV4({
    ...body,
    host_binding_mac: taskWorldHostKeyMac(
      key,
      taskWorldLiveExecutionPolicyBindingMessage(body as never),
    ),
  })
}

function grantBody(policyDigest: string, overrides: Readonly<Record<string, unknown>> = {}) {
  return {
    schema: "goppi.task_world_execution_grant.v2",
    task_id: taskId,
    attempt_id: attemptId,
    policy_digest: policyDigest,
    authorization_id: authorizationId,
    authorized_by: "operator-declared",
    authorized_at: "2026-11-18T00:00:00.000Z",
    expires_at: "2026-11-18T01:00:00.000Z",
    max_gateway_requests: 8,
    max_reported_cost_usd: 0.25,
    provenance: "operator_declared_unverified",
    accepts_unverified_local_review: true,
    reported_cost_is_not_provider_billing_cap: true,
    host_binding: BINDING,
    ...overrides,
  } as const
}

function sealGrant(
  policyDigest: string,
  overrides: Readonly<Record<string, unknown>> = {},
  key: Uint8Array = KEY,
): TaskWorldExecutionGrantV2 {
  const body = grantBody(policyDigest, overrides)
  return sealTaskWorldExecutionGrantV2({
    ...body,
    host_binding_mac: taskWorldHostKeyMac(
      key,
      taskWorldExecutionGrantV2BindingMessage(body as never),
    ),
  })
}

function claimV2(policy: TaskWorldLiveExecutionPolicy, grant: TaskWorldExecutionGrantV2) {
  return sealTaskWorldExecutionClaimV2({
    schema: "goppi.task_world_execution_claim.v2",
    task_id: taskId,
    attempt_id: attemptId,
    policy_digest: policy.content_digest,
    grant_digest: grant.content_digest,
    claimed_at: "2026-11-18T00:10:00.000Z",
    state: "consumed_before_dispatch",
    provider_contact: "unknown_until_process_receipt",
    authorization_source: "operator_declared_unverified",
    dispatch_authority: "not_granted_by_claim",
    producer_authenticity: "project_local_not_established",
    host_authorization: {
      authorization_id_record_digest: `sha256:${"3".repeat(64)}`,
      policy_attempt_record_digest: `sha256:${"4".repeat(64)}`,
    },
  })
}

const inside = Date.parse("2026-11-18T00:30:00.000Z")

function decide(
  input: Partial<Parameters<typeof checkTaskWorldExecutionGrantV2>[0]> = {},
): ReturnType<typeof checkTaskWorldExecutionGrantV2> {
  const policy = input.policy ?? sealPolicy()
  return checkTaskWorldExecutionGrantV2({
    policy,
    grant: sealGrant(policy.content_digest),
    observed: BINDING,
    verifyHostBindingMac: verifierFor(KEY),
    storedGrant: null,
    storedClaim: null,
    nowMs: inside,
    ...input,
  })
}

describe("live execution policy v3", () => {
  it("binds the live provider, candidate identity, workspace and egress as literals", () => {
    const policy = sealPolicy()
    expect(verifyTaskWorldExecutionPolicyV4(policy)).toEqual(policy)
    expect(policy).toMatchObject({
      provider: "openai_compatible",
      endpoint: "https://api.example-provider.test/v1",
      model: "example-model-1",
      candidate_uid: 61_000,
      candidate_gid: 61_000,
      workspace_layout: "docker_tmpfs_volume_v1",
      workspace_limits: {
        initial_bytes: 67_108_864,
        initial_entries: 5_000,
        runtime_bytes: 134_217_728,
        runtime_entries: 10_000,
      },
      network_profile: "internal_gateway_connect_relay_v1",
      egress_authority: "api.example-provider.test:443",
      gateway_credential_name: "EXAMPLE_PROVIDER_API_KEY",
      max_fresh_pi_attempts: 1,
      merge_authority: "none",
    })
    for (const [field, value] of [
      ["model", "bad model!"],
      ["model", ""],
      ["endpoint", "http://api.example-provider.test/v1"],
      ["endpoint", "https://127.0.0.1/v1"],
      ["endpoint", "https://api.example-provider.test/v1?x=1"],
      ["provider", "fixture"],
      ["provider", "example-provider"],
      ["candidate_uid", 501],
      ["candidate_gid", 20],
      ["workspace_layout", "host_bind_v1"],
      ["workspace_limits", { ...TASK_WORLD_LIVE_WORKSPACE_LIMITS, runtime_bytes: 134_217_729 }],
      ["network_profile", "none_unix_socket_v1"],
      ["egress_authority", "api.example-provider.test:80"],
      ["egress_authority", "other.example-provider.test:443"],
      ["gateway_credential_name", "PATH"],
      ["gateway_credential_name", "DOCKER_HOST"],
      ["gateway_credential_name", "lowercase"],
      ["unexpected", true],
    ] as const)
      expect(() => sealPolicy({ [field]: value }), `${field} ${String(value)}`).toThrow()
    const { relay_source_digest: _relay, ...missing } = policyBody()
    expect(() =>
      sealTaskWorldExecutionPolicyV4({
        ...missing,
        host_binding_mac: `hmac-sha256:${"0".repeat(64)}`,
      }),
    ).toThrow()
  })

  it("refuses a policy that binds the candidate's UID as the operator", () => {
    expect(() =>
      sealPolicy({ host_binding: { ...BINDING, operator_uid: TASK_WORLD_LIVE_CANDIDATE_UID } }),
    ).toThrow("TASK_WORLD_EXECUTION_CANDIDATE_IDENTITY_INVALID")
  })

  it("refuses a v1 policy, grant or claim as a live record", () => {
    const { schema: _schema, ...rest } = sealPolicy()
    expect(() =>
      verifyTaskWorldLiveExecutionPolicy({
        ...rest,
        schema: "goppi.task_world_execution_policy.v1",
      }),
    ).toThrow()
    const v1Grant = sealTaskWorldExecutionGrant({
      ...without(grantBody(digest), ["host_binding"]),
      schema: "goppi.task_world_execution_grant.v1",
    })
    expect(() => verifyTaskWorldExecutionGrantV2(v1Grant)).toThrow()
    expect(() => verifyTaskWorldExecutionClaimV2(v1Claim(v1Grant.content_digest))).toThrow()
  })
})

describe("provider-neutral live policy bindings", () => {
  it("accepts any valid operator-chosen model, canonical HTTPS endpoint, and credential name", () => {
    expect(isTaskWorldLivePolicyModel(EXAMPLE_MODEL)).toBe(true)
    expect(isTaskWorldLivePolicyModel(EXAMPLE_SECOND_MODEL)).toBe(true)
    expect(isTaskWorldLivePolicyModel("org/model:v2")).toBe(true)
    expect(isTaskWorldLivePolicyModel("bad model!")).toBe(false)

    const alternate = sealPolicy({
      model: EXAMPLE_SECOND_MODEL,
      endpoint: EXAMPLE_COMPAT_ENDPOINT,
      egress_authority: "compat.example-provider.test:8443",
      gateway_credential_name: EXAMPLE_SECOND_CREDENTIAL_ENV,
    })
    expect(verifyTaskWorldLiveExecutionPolicy(alternate)).toEqual(alternate)
    expect(taskWorldExecutionV2BoundHere(alternate, BINDING, verifierFor(KEY))).toBe(true)
    expect(alternate.egress_authority).toBe("compat.example-provider.test:8443")
    expect(alternate.gateway_credential_name).toBe(EXAMPLE_SECOND_CREDENTIAL_ENV)
    expect(decide({ policy: alternate, grant: sealGrant(alternate.content_digest) })).toBeNull()
  })

  it("binds endpoint, egress_authority, model, and gateway_credential_name in the MAC and digest", () => {
    const first = sealPolicy()
    const differentModel = sealPolicy({ model: EXAMPLE_SECOND_MODEL })
    const differentEndpoint = sealPolicy({
      endpoint: EXAMPLE_COMPAT_ENDPOINT,
      egress_authority: "compat.example-provider.test:8443",
    })
    const differentCred = sealPolicy({ gateway_credential_name: EXAMPLE_SECOND_CREDENTIAL_ENV })
    expect(first.endpoint).toBe(EXAMPLE_ENDPOINT)
    expect(first.egress_authority).toBe(EXAMPLE_ENDPOINT_AUTHORITY)
    expect(first.gateway_credential_name).toBe(EXAMPLE_CREDENTIAL_ENV)
    for (const other of [differentModel, differentEndpoint, differentCred]) {
      expect(other.host_binding_mac).not.toBe(first.host_binding_mac)
      expect(other.content_digest).not.toBe(first.content_digest)
    }
  })

  it("refuses a policy whose endpoint does not match its egress_authority", () => {
    expect(() =>
      sealPolicy({
        endpoint: EXAMPLE_COMPAT_ENDPOINT,
        egress_authority: EXAMPLE_ENDPOINT_AUTHORITY,
      }),
    ).toThrow("TASK_WORLD_EXECUTION_EGRESS_MISMATCH")
  })
})

function v1Claim(grantDigest: string): TaskWorldExecutionClaim {
  return sealTaskWorldExecutionClaim({
    schema: "goppi.task_world_execution_claim.v1",
    task_id: taskId,
    attempt_id: attemptId,
    policy_digest: digest,
    grant_digest: grantDigest,
    claimed_at: "2026-11-18T00:10:00.000Z",
    state: "consumed_before_dispatch",
    provider_contact: "unknown_until_process_receipt",
    authorization_source: "operator_declared_unverified",
    dispatch_authority: "not_granted_by_claim",
    producer_authenticity: "project_local_not_established",
  })
}

describe("live grant decision", () => {
  it("accepts only a grant bound to this policy, operator, host and daemon under this host key", () => {
    expect(decide()).toBeNull()
    for (const observed of [
      { ...BINDING, operator_uid: 502 },
      { ...BINDING, host_identity: "renamed" },
      { ...BINDING, docker_context_name: "default" },
      { ...BINDING, docker_engine_id: "engine-b" },
    ])
      expect(decide({ observed }), JSON.stringify(observed)).toBe("host_binding_mismatch")
    // Another account's host key sealed both: neither MAC verifies under this one.
    const foreign = sealPolicy({}, OTHER_KEY)
    expect(
      decide({ policy: foreign, grant: sealGrant(foreign.content_digest, {}, OTHER_KEY) }),
    ).toBe("host_binding_mismatch")
    // Only the grant was sealed under another key.
    const policy = sealPolicy()
    expect(decide({ policy, grant: sealGrant(policy.content_digest, {}, OTHER_KEY) })).toBe(
      "host_binding_mismatch",
    )
  })

  it("refuses a policy whose bytes changed after its MAC, even with a recomputed digest", () => {
    const original = sealPolicy()
    const { content_digest: _digest, ...body } = original
    const edited = sealTaskWorldExecutionPolicyV4({ ...body, max_output_tokens: 129 })
    expect(edited.host_binding_mac).toBe(original.host_binding_mac)
    expect(decide({ policy: edited, grant: sealGrant(edited.content_digest) })).toBe(
      "host_binding_mismatch",
    )
    // A grant rebound to another binding without a new MAC is refused the same way.
    const grant = sealGrant(original.content_digest)
    const { content_digest: _grantDigest, ...grantFields } = grant
    const rebound = sealTaskWorldExecutionGrantV2({
      ...grantFields,
      authorized_by: "someone-else",
    })
    expect(decide({ policy: original, grant: rebound })).toBe("host_binding_mismatch")
  })

  it("refuses when the observed operator is the dedicated candidate identity", () => {
    expect(decide({ observed: { ...BINDING, operator_uid: TASK_WORLD_LIVE_CANDIDATE_UID } })).toBe(
      "candidate_identity_unsupported",
    )
  })

  it("decides in one order: policy binding, host binding, stored grant or claim, then window", () => {
    const policy = sealPolicy()
    const grant = sealGrant(policy.content_digest)
    expect(decide({ policy, grant: sealGrant(digest) })).toBe("grant_invalid")
    expect(
      decide({
        policy,
        grant: sealGrant(policy.content_digest, {
          host_binding: { ...BINDING, docker_engine_id: "engine-b" },
        }),
      }),
    ).toBe("grant_invalid")
    // A binding mismatch is reported before the stored claim or the window.
    expect(
      decide({
        policy,
        grant,
        observed: { ...BINDING, host_identity: "renamed" },
        storedGrant: grant,
        storedClaim: claimV2(policy, grant),
        nowMs: Date.parse("2027-01-01T00:00:00.000Z"),
      }),
    ).toBe("host_binding_mismatch")
    expect(decide({ policy, grant, storedGrant: grant, storedClaim: claimV2(policy, grant) })).toBe(
      "grant_already_claimed",
    )
    const other = sealGrant(policy.content_digest, { authorization_id: `grant-${"f".repeat(32)}` })
    expect(decide({ policy, grant, storedGrant: other })).toBe("grant_conflict")
    expect(decide({ policy, grant, nowMs: Date.parse("2026-11-17T23:59:59.000Z") })).toBe(
      "grant_not_yet_valid",
    )
    expect(decide({ policy, grant, nowMs: Date.parse("2026-11-18T01:00:01.000Z") })).toBe(
      "grant_expired",
    )
  })

  it("never lets a v1 claim stand in for a live claim", () => {
    const policy = sealPolicy()
    const grant = sealGrant(policy.content_digest)
    const v1 = v1Claim(grant.content_digest)
    // @ts-expect-error A v1 claim is not a live claim.
    const storedClaim: TaskWorldExecutionClaimV2 = v1
    expect(decide({ policy, grant, storedClaim })).not.toBeNull()
    expect(() => verifyTaskWorldExecutionClaimV2(v1)).toThrow()
    expect(verifyTaskWorldExecutionClaimV2(claimV2(policy, grant)).schema).toBe(
      "goppi.task_world_execution_claim.v2",
    )
  })
})

it("names each host record digest by its key in a live claim's receipt", () => {
  const subject = {
    authorization_id: authorizationId,
    grant_digest: digest,
    policy_digest: digest,
    attempt_id: attemptId,
  }
  const kinds = taskWorldHostAuthorizationKeys(subject).map(({ key_kind }) => key_kind)
  const first = `sha256:${"5".repeat(64)}`
  const second = `sha256:${"6".repeat(64)}`
  const receipt = taskWorldHostAuthorizationReceipt(subject, [first, second])
  expect(receipt).toEqual({
    authorization_id_record_digest: kinds[0] === "authorization_id" ? first : second,
    policy_attempt_record_digest: kinds[0] === "policy_attempt" ? first : second,
  })
})

it("keeps the neutral v1 fixture policy, grant and claim bytes pinned", () => {
  const v1Policy = sealTaskWorldExecutionPolicy({
    ...without(policyBody(), LIVE_ONLY_POLICY_FIELDS),
    schema: "goppi.task_world_execution_policy.v1",
    model: "example-model-1",
    candidate_uid: 501,
    candidate_gid: 20,
    gateway_source_digest: digest,
    network_profile: "none_unix_socket_v1",
  })
  // Neutral synthetic v1 fixture; historical records retain their own sealed bytes.
  expect(v1Policy.content_digest).toBe(
    "sha256:e26ab4b06df891d3acdf8e9e3b05affcab7989721eb65444f6c73552870e3280",
  )
  const v1Grant = sealTaskWorldExecutionGrant({
    ...without(grantBody(v1Policy.content_digest), ["host_binding"]),
    schema: "goppi.task_world_execution_grant.v1",
    authorized_at: "2026-11-13T00:00:00.000Z",
    expires_at: "2026-11-13T01:00:00.000Z",
  })
  expect(v1Grant.content_digest).toBe(
    "sha256:27b3bc75841b90772bc0f89c02e50d597c7e632067c4cebd41829df85c4e333d",
  )
  expect(
    sealTaskWorldExecutionClaim({
      ...without(v1Claim(v1Grant.content_digest), ["content_digest"]),
      policy_digest: v1Policy.content_digest,
      claimed_at: "2026-11-13T00:10:00.000Z",
    }).content_digest,
  ).toBe("sha256:98fd43b3555ae633568b8b7be1528c0dfe0de144d343217ae8e33bb23f02c4a9")
})
