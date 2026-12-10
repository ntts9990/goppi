import { describe, expect, it } from "vitest"
import {
  assertLocalReceiptMatchesRequest,
  executeAnyPreparedLocalInvocation,
  normalizeDockerObservation,
  recoverAnyPreparedLocalInvocation,
} from "../../../src/application/live-execution/execution-port.js"
import {
  type DockerProcessRequest,
  sealDockerProcessReceipt,
  validateDockerProcessRequest,
} from "../../../src/runtime/docker-contracts.js"
import type {
  AnyLocalNativeExecutor,
  NativeProcessRequestV2,
} from "../../../src/runtime/native-contracts.js"

const digest = `sha256:${"a".repeat(64)}`
const request: DockerProcessRequest = {
  schema: "goppi.docker_process_request.v1",
  attempt_id: "port-attempt",
  operation: "conformance",
  image_repo_digest: `node@${digest}`,
  executable: "/usr/local/bin/node",
  argv: [],
  working_directory: "/work",
  stdin: { content: "", max_bytes: 1 },
  environment: {},
  network: "none",
  limits: {
    workload_timeout_ms: 1000,
    docker_cli_timeout_ms: 1000,
    output_bytes: 1024,
    memory_bytes: 1024,
    cpu_count: 1,
    pids: 1,
    tmpfs_bytes: 1024,
  },
}
function receipt() {
  const parsed = validateDockerProcessRequest(request)
  if (!parsed.ok) throw new Error("fixture invalid")
  return sealDockerProcessReceipt({
    schema: "goppi.docker_process_receipt.v1",
    evidence_class: "trusted_local_operator_observation",
    attempt_id: request.attempt_id,
    request_digest: parsed.requestDigest,
    image_repo_digest: request.image_repo_digest,
    image_id: digest,
    platform: "linux",
    architecture: "amd64",
    container_id: null,
    termination_reason: "completed",
    exit_code: 0,
    oom_killed: false,
    output_available: false,
    stdout_digest: null,
    stderr_digest: null,
    observed_started_at: null,
    observed_finished_at: "2026-10-08T00:00:00.000Z",
    duration_ms: null,
  })
}
describe("local execution port", () => {
  it("maps completed Docker cleanup while retaining exact receipt bytes", () => {
    // Given
    const original = receipt()
    // When
    const normalized = normalizeDockerObservation({
      kind: "recorded",
      receipt: original,
      output_available: false,
      cleanup: "removed",
    })
    // Then
    expect(normalized).toEqual({
      kind: "recorded",
      receipt: original,
      output_available: false,
      cleanup: "complete",
    })
    if (normalized.kind === "recorded") expect(normalized.receipt).toBe(original)
  })
  it("rejects a receipt whose request digest belongs to another invocation", () => {
    // Given
    const original = receipt()
    // When / Then
    expect(() =>
      assertLocalReceiptMatchesRequest({ ...request, argv: ["changed"] }, original),
    ).toThrow("EXECUTION_CONFLICT")
  })
  it("passes a v2 native request through additive execute and recovery ports", async () => {
    const nativeRequest: NativeProcessRequestV2 = {
      schema: "goppi.native_process_request.v2",
      attempt_id: "native-v2",
      operation: "runner",
      profile_identity_digest: digest,
      executable: { path: "/usr/bin/node", content_digest: digest },
      argv: [],
      harness_snapshot: {
        schema: "goppi.native_harness_snapshot_bind.v2",
        source_leaf_relative: `.goppi/cache/workspaces-v2/${digest.slice(7)}`,
        source_digest: digest,
        graph_digest: digest,
        materialization_binding_digest: digest,
        data_identity_digest: digest,
      },
      working_directory_relative: ".",
      stdin: { content: "", max_bytes: 1 },
      environment: {},
      private_environment_names: [],
      limits: {
        workload_timeout_ms: 1000,
        termination_grace_ms: 10,
        stdout_bytes: 1024,
        stderr_bytes: 1024,
      },
    }
    const executor: AnyLocalNativeExecutor = {
      execute: async (value) => ({
        kind: "unavailable",
        code: value === nativeRequest ? "ABORTED" : "INVALID_REQUEST",
        retryable: false,
      }),
      recover: async (attemptId) => ({
        kind: "unavailable",
        code: attemptId === nativeRequest.attempt_id ? "ATTEMPT_IN_PROGRESS" : "INVALID_REQUEST",
        retryable: true,
      }),
    }
    const invocation = { backend: "native" as const, request: nativeRequest, executor }
    await expect(executeAnyPreparedLocalInvocation(invocation)).resolves.toEqual({
      kind: "unavailable",
      code: "ABORTED",
      retryable: false,
    })
    await expect(recoverAnyPreparedLocalInvocation(invocation)).resolves.toEqual({
      kind: "unavailable",
      code: "ATTEMPT_IN_PROGRESS",
      retryable: true,
    })
  })
})
