import { expect, it } from "vitest"

import {
  classifyTaskWorldExecutionAttempt,
  taskWorldPiAttemptRoot,
  taskWorldPiJournalGate,
} from "../../src/application/task-world/execution-attempt.js"
import {
  taskWorldCandidateIdentitySupported,
  taskWorldExecutionClaimRefusal,
} from "../../src/application/task-world/execution-policy.js"
import {
  assembleTaskWorldPiRequest,
  TASK_WORLD_PI_DOCKER_CLI_TIMEOUT_MS,
  taskWorldPiRequestForPolicy,
  taskWorldPiRequestMatchesPolicy,
} from "../../src/application/task-world/execution-request.js"
import {
  checkTaskWorldExecutionGrant,
  sealTaskWorldExecutionClaim,
  sealTaskWorldExecutionGrant,
  sealTaskWorldExecutionPolicy,
  taskWorldExecutionInstructionDigest,
  taskWorldExecutionInstructionText,
  verifyTaskWorldExecutionClaim,
  verifyTaskWorldExecutionGrant,
  verifyTaskWorldExecutionPolicy,
  verifyTaskWorldExecutionReadiness,
} from "../../src/contracts/task-world-execution.js"
import { sealTaskWorldTaskIntent } from "../../src/contracts/task-world-task.js"
import {
  type TaskWorldPiDockerRequestV5,
  validateTaskWorldPiDockerRequestV5,
} from "../../src/runtime/docker-contracts.js"
import type {
  DockerAttemptSnapshot,
  DockerReservationV5,
  TaskWorldPiAttemptObservation,
} from "../../src/runtime/docker-store.js"
import {
  taskWorldPiGatewaySource,
  taskWorldPiGatewaySourceDigest,
} from "../../src/runtime/task-world-pi-gateway-source.js"
import { taskWorldPiRequest } from "../runtime/task-world-pi-request-fixture.js"

const digest = `sha256:${"a".repeat(64)}`
const taskId = `task-${"b".repeat(32)}`
const testId = `test-${"c".repeat(32)}`
const attemptId = `pi-${"d".repeat(32)}`

it("classifies a pending profile-v2 journal without claiming completion", () => {
  const historical = taskWorldPiRequest()
  const request = {
    ...historical,
    profile: "pi_socket_v2",
    gateway: {
      ...historical.gateway,
      source_digest: taskWorldPiGatewaySourceDigest(
        taskWorldPiGatewaySource({
          profile: "pi_socket_v2",
          taskId: historical.task_id,
          attemptId: historical.attempt_id,
          model: historical.model,
          candidateUid: historical.candidate.user.uid,
          maxRequests: historical.gateway.max_requests,
          maxRequestBytes: historical.gateway.max_request_bytes,
          maxOutputTokens: historical.gateway.max_output_tokens,
          deadlineMs: historical.gateway.deadline_ms,
          fixture: historical.gateway.fixture,
        }),
      ),
    },
  } as unknown as TaskWorldPiDockerRequestV5
  expect(validateTaskWorldPiDockerRequestV5(request).ok).toBe(true)
  const result = classifyTaskWorldExecutionAttempt({
    stored: {
      policy: {
        attempt_id: request.attempt_id,
        task_id: request.task_id,
        content_digest: request.policy_digest,
      },
      grant: null,
      claim: null,
    } as unknown as Parameters<typeof classifyTaskWorldExecutionAttempt>[0]["stored"],
    policyBound: true,
    snapshot: {
      reservation: {
        schema: "goppi.docker_attempt_reservation.v5",
        attempt_id: request.attempt_id,
        request,
      },
      receipt: null,
      cleanup: "pending",
      ownerScopeVerified: true,
    } as unknown as DockerAttemptSnapshot,
    observation: null,
    owner: { host: "this_host", pid_present: false },
    nowMs: Date.now(),
  })
  expect(result).toMatchObject({
    gate: "attempt_recovery_needed",
    provider: "fixture",
    model_execution: "not_performed_fixture_provider",
  })
})

it("hashes only the instructions offered to Pi", () => {
  const instruction = { problem: "broken", action: "fix", expected: "pass" }
  const intent = { ...instruction, workspace_path: "/private/one" }
  expect(taskWorldExecutionInstructionDigest(intent)).toBe(
    taskWorldExecutionInstructionDigest(instruction),
  )
  expect(taskWorldExecutionInstructionDigest({ ...instruction, action: "inspect" })).not.toBe(
    taskWorldExecutionInstructionDigest(instruction),
  )
})

function policyInput() {
  return {
    schema: "goppi.task_world_execution_policy.v1",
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
    model: "example-model-1",
    candidate_uid: 501,
    candidate_gid: 20,
    gateway_source_digest: digest,
    network_profile: "none_unix_socket_v1",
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
  } as const
}

it("seals a task-bound diagnostic policy and refuses a changed model or write roster", () => {
  const policy = sealTaskWorldExecutionPolicy(policyInput())
  expect(verifyTaskWorldExecutionPolicy(policy)).toEqual(policy)
  expect(policy).toMatchObject({
    max_fresh_pi_attempts: 1,
    independent_acceptance: "local_controls_unverified",
    merge_authority: "none",
  })
  expect(() => verifyTaskWorldExecutionPolicy({ ...policy, model: "example-model-2" })).toThrow(
    "TASK_WORLD_EXECUTION_DIGEST_INVALID",
  )
  expect(() =>
    sealTaskWorldExecutionPolicy({
      ...policyInput(),
      allowed_write_paths: ["src/b.ts", "src/a.ts"],
    }),
  ).toThrow("TASK_WORLD_EXECUTION_WRITE_ROSTER_INVALID")
  expect(() =>
    sealTaskWorldExecutionPolicy({
      ...policyInput(),
      allowed_write_paths: ["src/a.ts", "src/a.ts"],
    }),
  ).toThrow("TASK_WORLD_EXECUTION_WRITE_ROSTER_INVALID")
  expect(() =>
    sealTaskWorldExecutionPolicy({ ...policyInput(), allowed_new_paths: ["src/a.ts"] }),
  ).toThrow("TASK_WORLD_EXECUTION_WRITE_ROSTER_INVALID")
})

it("seals a one-attempt grant and a claim that cannot become an approval", () => {
  const policy = sealTaskWorldExecutionPolicy(policyInput())
  const grant = sealTaskWorldExecutionGrant({
    schema: "goppi.task_world_execution_grant.v1",
    task_id: taskId,
    attempt_id: attemptId,
    policy_digest: policy.content_digest,
    authorization_id: `grant-${"e".repeat(32)}`,
    authorized_by: "operator-declared",
    authorized_at: "2026-11-13T00:00:00.000Z",
    expires_at: "2026-11-13T01:00:00.000Z",
    max_gateway_requests: 8,
    max_reported_cost_usd: 0.25,
    provenance: "operator_declared_unverified",
    accepts_unverified_local_review: true,
    reported_cost_is_not_provider_billing_cap: true,
  })
  expect(verifyTaskWorldExecutionGrant(grant)).toEqual(grant)
  const claim = sealTaskWorldExecutionClaim({
    schema: "goppi.task_world_execution_claim.v1",
    task_id: taskId,
    attempt_id: attemptId,
    policy_digest: policy.content_digest,
    grant_digest: grant.content_digest,
    claimed_at: "2026-11-13T00:10:00.000Z",
    state: "consumed_before_dispatch",
    provider_contact: "unknown_until_process_receipt",
    authorization_source: "operator_declared_unverified",
    dispatch_authority: "not_granted_by_claim",
    producer_authenticity: "project_local_not_established",
  })
  expect(verifyTaskWorldExecutionClaim(claim)).toEqual(claim)
  expect(() => verifyTaskWorldExecutionClaim({ ...claim, provider_contact: "none" })).toThrow()
})

function grantInput(policyDigest: string, overrides: Readonly<Record<string, unknown>> = {}) {
  return {
    schema: "goppi.task_world_execution_grant.v1",
    task_id: taskId,
    attempt_id: attemptId,
    policy_digest: policyDigest,
    authorization_id: `grant-${"e".repeat(32)}`,
    authorized_by: "operator-declared",
    authorized_at: "2026-11-13T00:00:00.000Z",
    expires_at: "2026-11-13T01:00:00.000Z",
    max_gateway_requests: 8,
    max_reported_cost_usd: 0.25,
    provenance: "operator_declared_unverified",
    accepts_unverified_local_review: true,
    reported_cost_is_not_provider_billing_cap: true,
    ...overrides,
  }
}

it("decides a grant in one order: binding, an earlier grant or claim, then its window", () => {
  const policy = sealTaskWorldExecutionPolicy(policyInput())
  const grant = sealTaskWorldExecutionGrant(grantInput(policy.content_digest))
  const other = sealTaskWorldExecutionGrant(
    grantInput(policy.content_digest, { authorization_id: `grant-${"f".repeat(32)}` }),
  )
  const claim = sealTaskWorldExecutionClaim({
    schema: "goppi.task_world_execution_claim.v1",
    task_id: taskId,
    attempt_id: attemptId,
    policy_digest: policy.content_digest,
    grant_digest: grant.content_digest,
    claimed_at: "2026-11-13T00:10:00.000Z",
    state: "consumed_before_dispatch",
    provider_contact: "unknown_until_process_receipt",
    authorization_source: "operator_declared_unverified",
    dispatch_authority: "not_granted_by_claim",
    producer_authenticity: "project_local_not_established",
  })
  const inside = Date.parse("2026-11-13T00:30:00.000Z")
  const check = (input: Partial<Parameters<typeof checkTaskWorldExecutionGrant>[0]>) =>
    checkTaskWorldExecutionGrant({
      policy,
      grant,
      storedGrant: null,
      storedClaim: null,
      nowMs: inside,
      ...input,
    })
  expect(check({})).toBeNull()
  expect(check({ nowMs: Date.parse("2026-11-12T23:59:00.000Z") })).toBe("grant_not_yet_valid")
  expect(check({ nowMs: Date.parse("2026-11-13T01:00:01.000Z") })).toBe("grant_expired")
  for (const changed of [
    { max_gateway_requests: 9 },
    { max_reported_cost_usd: 0.5 },
    { policy_digest: digest },
    { expires_at: "2026-11-14T00:00:01.000Z" },
  ])
    expect(
      check({ grant: sealTaskWorldExecutionGrant(grantInput(policy.content_digest, changed)) }),
    ).toBe("grant_invalid")
  // An existing claim answers before the window: the claimed grant may already have expired.
  expect(
    check({ storedGrant: grant, storedClaim: claim, nowMs: Date.parse("2026-11-14T00:00:00Z") }),
  ).toBe("grant_already_claimed")
  expect(check({ grant: other, storedGrant: grant, storedClaim: claim })).toBe("grant_conflict")
  expect(check({ grant: other, storedGrant: grant })).toBe("grant_conflict")
  const stored = { policy, grant: null, claim: null }
  const facts = { stored, grant, nowMs: inside, taskReady: true, attemptStateExists: false }
  expect(taskWorldExecutionClaimRefusal(facts)).toBeNull()
  expect(taskWorldExecutionClaimRefusal({ ...facts, stored: { ...stored, policy: null } })).toBe(
    "policy_missing",
  )
  expect(taskWorldExecutionClaimRefusal({ ...facts, grant: null })).toBe("grant_invalid")
  expect(taskWorldExecutionClaimRefusal({ ...facts, taskReady: false })).toBe("task_not_ready")
  expect(taskWorldExecutionClaimRefusal({ ...facts, attemptStateExists: true })).toBe(
    "attempt_conflict",
  )
  expect(
    taskWorldExecutionClaimRefusal({ ...facts, taskReady: false, nowMs: Date.parse("2027-01-01") }),
  ).toBe("grant_expired")
})

it("serializes Pi stdin only from the three fields bound by the instruction digest", () => {
  const fields = { problem: "broken", action: "fix it", expected: "tests pass" }
  const sealed = taskWorldExecutionInstructionDigest(fields)
  expect(taskWorldExecutionInstructionText(fields, sealed)).toBe(
    "Problem:\nbroken\n\nAction:\nfix it\n\nExpected result:\ntests pass\n",
  )
  expect(() => taskWorldExecutionInstructionText({ ...fields, action: "other" }, sealed)).toThrow(
    "TASK_WORLD_EXECUTION_INSTRUCTION_MISMATCH",
  )
})

it("keeps a readiness record ready only without refusals", () => {
  const readiness = {
    schema: "goppi.task_world_execution_readiness.v1",
    task_id: taskId,
    attempt_id: attemptId,
    provider: "fixture",
    status: "ready",
    checks: {
      policy: "observed",
      grant: "declared",
      attempt_inputs: "observed",
      pi_image: { state: "observed", image_id: digest },
      gateway_image: { state: "observed", image_id: digest },
      pi_version: {
        state: "observed",
        expected: "1.8.0",
        observed: "1.8.0",
        probe_attempt_id: `pv-${"0".repeat(32)}`,
        probe_record: "reused",
      },
      credential: { state: "not_required", readiness: "not_required" },
    },
    refusals: [],
    grant_consumed: false,
    provider_contact: "none",
  }
  expect(verifyTaskWorldExecutionReadiness(readiness)).toEqual(readiness)
  expect(() =>
    verifyTaskWorldExecutionReadiness({ ...readiness, refusals: ["docker_unavailable"] }),
  ).toThrow("TASK_WORLD_EXECUTION_READINESS_INVALID")
  expect(() => verifyTaskWorldExecutionReadiness({ ...readiness, grant_consumed: true })).toThrow()
})

it("activates profile v2 in both request assemblers while preserving the unbound policy source", () => {
  const intent = sealTaskWorldTaskIntent({
    schema: "goppi.task_world_task_intent.v1",
    task_id: taskId,
    repository_path: "/private/source",
    reference_fix_commit: "f".repeat(40),
    source_base_commit: "a".repeat(40),
    source_base_tree_oid: "b".repeat(40),
    scope_digest: digest,
    exposure_digest: digest,
    selected_files: [
      { path: "src/a.ts", mode: "100644", blob_oid: "c".repeat(40), sha256: digest, size_bytes: 3 },
      { path: "src/b.ts", mode: "100755", blob_oid: "d".repeat(40), sha256: digest, size_bytes: 4 },
    ],
    workspace_path: "/private/workspace/task",
    problem: "broken",
    action: "fix",
    expected: "pass",
  })
  const fixture = [{ kind: "final", text: "done" }] as const
  const deadlineMs = policyInput().workload_timeout_ms + TASK_WORLD_PI_DOCKER_CLI_TIMEOUT_MS
  const policyGatewaySource = taskWorldPiGatewaySource({
    taskId,
    attemptId,
    model: "example-model-1",
    candidateUid: 501,
    maxRequests: 8,
    maxRequestBytes: 64 * 1024,
    maxOutputTokens: 128,
  })
  const requestGatewaySource = taskWorldPiGatewaySource({
    profile: "pi_socket_v2",
    taskId,
    attemptId,
    model: "example-model-1",
    candidateUid: 501,
    maxRequests: 8,
    maxRequestBytes: 64 * 1024,
    maxOutputTokens: 128,
    deadlineMs,
    fixture,
  })
  const policy = sealTaskWorldExecutionPolicy({
    ...policyInput(),
    instruction_digest: taskWorldExecutionInstructionDigest(intent),
    // The policy predates fixture selection and keeps the frozen unbound live-source meaning.
    gateway_source_digest: taskWorldPiGatewaySourceDigest(policyGatewaySource),
  })
  const identity = { dev: "1", ino: "2", uid: 501, gid: 20, mode: 0o40755 }
  const request = taskWorldPiRequestForPolicy({
    policy,
    intent,
    claimDigest: digest,
    workspaceRoot: "/private/attempts",
    workspaceIdentity: identity,
    controlsIdentity: { ...identity, ino: "3" },
    fixture,
  })
  expect(validateTaskWorldPiDockerRequestV5(request).ok).toBe(true)
  expect(request).toMatchObject({
    profile: "pi_socket_v2",
    workspace: { canonical_path: `/private/attempts/${attemptId}/workspace` },
    controls: { canonical_path: `/private/attempts/${attemptId}/controls` },
    gateway: {
      source_digest: taskWorldPiGatewaySourceDigest(requestGatewaySource),
      deadline_ms: deadlineMs,
      fixture,
    },
    stdin: { content: taskWorldExecutionInstructionText(intent, policy.instruction_digest) },
  })
  expect(policy.gateway_source_digest).toBe(taskWorldPiGatewaySourceDigest(policyGatewaySource))
  expect(request.gateway.source_digest).toBe(taskWorldPiGatewaySourceDigest(requestGatewaySource))
  expect(request.gateway.source_digest).not.toBe(policy.gateway_source_digest)
  expect(taskWorldPiRequestMatchesPolicy(request, policy)).toBe(true)

  const direct = assembleTaskWorldPiRequest({
    attemptId,
    taskId,
    policyDigest: policy.content_digest,
    claimDigest: digest,
    instructionDigest: policy.instruction_digest,
    model: policy.model,
    instruction: taskWorldExecutionInstructionText(intent, policy.instruction_digest),
    workspace: {
      canonicalPath: `/private/attempts/${attemptId}/workspace`,
      identity,
      baseFiles: request.workspace.base_files,
      allowedWritePaths: policy.allowed_write_paths,
      allowedNewPaths: policy.allowed_new_paths,
    },
    controls: {
      canonicalPath: `/private/attempts/${attemptId}/controls`,
      identity: { ...identity, ino: "3" },
      modelsSha256: request.controls.models_sha256,
      settingsSha256: request.controls.settings_sha256,
    },
    user: { uid: policy.candidate_uid, gid: policy.candidate_gid },
    candidateImage: policy.pi_image_repo_digest,
    gatewayImage: policy.gateway_image_repo_digest,
    fixture,
    gateway: {
      maxRequests: policy.max_gateway_requests,
      maxRequestBytes: policy.max_gateway_request_bytes,
      maxOutputTokens: policy.max_output_tokens,
      deadlineMs,
    },
    limits: request.limits,
  })
  expect(direct).toEqual(request)
  expect(validateTaskWorldPiDockerRequestV5(direct).ok).toBe(true)

  const other = `sha256:${"9".repeat(64)}`
  for (const drift of [
    { ...request, profile: "pi_socket_fixture_v1" as const },
    { ...request, task_id: `task-${"9".repeat(32)}` },
    { ...request, attempt_id: `pi-${"9".repeat(32)}` },
    { ...request, policy_digest: other },
    { ...request, instruction_digest: other },
    { ...request, stdin: { ...request.stdin, max_bytes: request.stdin.max_bytes - 1 } },
    { ...request, gateway: { ...request.gateway, image_repo_digest: `node@${other}` } },
    { ...request, gateway: { ...request.gateway, source_digest: other } },
    { ...request, gateway: { ...request.gateway, max_request_bytes: 1 } },
    { ...request, gateway: { ...request.gateway, max_output_tokens: 64 } },
    { ...request, candidate: { ...request.candidate, user: { uid: 501, gid: 21 } } },
    { ...request, controls: { ...request.controls, models_sha256: other } },
    { ...request, workspace: { ...request.workspace, allowed_write_paths: ["src/a.ts"] } },
    { ...request, limits: { ...request.limits, workload_timeout_ms: 30_000 } },
    { ...request, limits: { ...request.limits, docker_cli_timeout_ms: 1_000 } },
    {
      ...request,
      limits: { ...request.limits, candidate: { ...request.limits.candidate, pids: 4_096 } },
    },
    { ...request, model: "example-model-2" as const },
    { ...request, gateway: { ...request.gateway, deadline_ms: request.gateway.deadline_ms + 1 } },
    { ...request, gateway: { ...request.gateway, max_requests: 9 } },
    { ...request, candidate: { ...request.candidate, image_repo_digest: `goppi-pi@${digest}` } },
    { ...request, candidate: { ...request.candidate, user: { uid: 502, gid: 20 } } },
    { ...request, controls: { ...request.controls, settings_sha256: digest } },
    { ...request, workspace: { ...request.workspace, allowed_new_paths: [] } },
  ])
    expect(taskWorldPiRequestMatchesPolicy(drift, policy)).toBe(false)
})

it("admits only this user and one of its nonzero groups as the candidate identity", () => {
  const uid = process.geteuid?.()
  const gid = process.getegid?.()
  if (uid === undefined || gid === undefined) return
  expect(taskWorldCandidateIdentitySupported(uid, gid)).toBe(uid >= 1 && gid >= 1)
  expect(taskWorldCandidateIdentitySupported(uid, 0)).toBe(false)
  expect(taskWorldCandidateIdentitySupported(uid + 1, gid)).toBe(false)
  expect(taskWorldCandidateIdentitySupported(0, gid)).toBe(false)
  const foreign = Math.max(0, ...(process.getgroups?.() ?? []), gid) + 1
  expect(taskWorldCandidateIdentitySupported(uid, foreign)).toBe(false)
})

it("judges a journal the same way for the view and recovery, and records an underivable delta", () => {
  const request = (canonical_path: string) =>
    ({
      profile: "pi_socket_fixture_v1",
      workspace: { canonical_path, source_leaf_relative: `${attemptId}/workspace` },
    }) as unknown as TaskWorldPiDockerRequestV5
  expect(taskWorldPiAttemptRoot(request(`/private/attempts/${attemptId}/workspace`))).toBe(
    "/private/attempts",
  )
  expect(taskWorldPiAttemptRoot(request(`/private/elsewhere/${attemptId}/work`))).toBeNull()
  const gate = (
    snapshot: Readonly<{ receipt: unknown; cleanup: string; ownerScopeVerified?: boolean }>,
    observation: unknown,
    owner: Readonly<{ host: "this_host" | "other_host"; pid_present: boolean }>,
    path = `/private/attempts/${attemptId}/workspace`,
  ) =>
    taskWorldPiJournalGate({
      reservation: { request: request(path) } as unknown as DockerReservationV5,
      snapshot: {
        ...snapshot,
        ownerScopeVerified: snapshot.ownerScopeVerified ?? true,
      } as unknown as DockerAttemptSnapshot,
      observation: observation as TaskWorldPiAttemptObservation | null,
      owner,
    })
  const here = { host: "this_host", pid_present: false } as const
  const live = { host: "this_host", pid_present: true } as const
  const elsewhere = { host: "other_host", pid_present: false } as const
  const receipt = { termination_reason: "completed" }
  const observation = { delta_status: "no_changes_observed" }
  expect(gate({ receipt: null, cleanup: "pending" }, null, here)).toBe("attempt_recovery_needed")
  // Darwin cannot distinguish a dead same-host PID from an unrelated PID namespace without a
  // verified attempt-local owner scope, so the view must not offer recovery.
  expect(gate({ receipt: null, cleanup: "pending", ownerScopeVerified: false }, null, here)).toBe(
    "execution_evidence_invalid",
  )
  expect(gate({ receipt: null, cleanup: "pending" }, null, live)).toBe("attempt_in_progress")
  expect(gate({ receipt: null, cleanup: "pending" }, null, elsewhere)).toBe(
    "attempt_owner_other_host",
  )
  expect(gate({ receipt, cleanup: "pending" }, observation, here)).toBe("attempt_recovery_needed")
  expect(gate({ receipt, cleanup: "removed" }, null, live)).toBe("attempt_in_progress")
  expect(gate({ receipt, cleanup: "removed" }, observation, elsewhere)).toBe("attempt_recorded")
  // Settled, but no root to derive the delta from: recorded, not an endless recovery prompt.
  expect(gate({ receipt, cleanup: "removed" }, null, here, "/private/elsewhere/work")).toBe(
    "attempt_recorded",
  )
  expect(
    gate({ receipt, cleanup: "retained_for_operator" }, null, here, "/private/elsewhere/work"),
  ).toBe("attempt_recorded")
})
