import { describe, expect, it } from "vitest"
import { throwAfterLocalCancellation } from "../../../src/application/live-execution/cancellation.js"
import { assertLocalReceiptMatchesRequest } from "../../../src/application/live-execution/execution-port.js"
import { createLocalObservationTrace } from "../../../src/application/live-execution/observation.js"
import {
  endedOnItsOwn,
  processDisposition,
} from "../../../src/application/live-execution/paired-attempt-classification.js"
import {
  calculateAnyNativeRequestDigest,
  calculateNativeRequestDigest,
  NativeProcessRequestSchema,
  sealNativeProcessReceipt,
} from "../../../src/runtime/native-contracts.js"
import { piTraceContext } from "../../adapters/fixtures.js"

const digest = `sha256:${"a".repeat(64)}`
const request = NativeProcessRequestSchema.parse({
  schema: "goppi.native_process_request.v1",
  attempt_id: "native-observation",
  operation: "conformance",
  profile_identity_digest: digest,
  executable: { path: process.execPath, content_digest: digest },
  argv: [],
  harness_snapshot: {
    source_leaf_relative: `.goppi/workspaces/${"a".repeat(64)}/baseline`,
    source_digest: digest,
  },
  working_directory_relative: ".",
  stdin: { content: "raw-private-task-canary", max_bytes: 1024 },
  environment: {},
  private_environment_names: [],
  limits: {
    workload_timeout_ms: 1000,
    termination_grace_ms: 10,
    stdout_bytes: 1024,
    stderr_bytes: 1024,
  },
})
function receipt(reason: "completed" | "signaled" = "completed") {
  return sealNativeProcessReceipt({
    schema: "goppi.native_process_receipt.v1",
    executable_source: "private_content_snapshot",
    backend: "native",
    evidence_class: "trusted_local_operator_observation",
    attempt_id: request.attempt_id,
    request_digest: calculateNativeRequestDigest(request),
    executable_digest: digest,
    profile_identity_digest: digest,
    snapshot_digest: digest,
    platform: "linux",
    architecture: "arm64",
    process_instance_id: null,
    observed_pid: null,
    observed_pgid: null,
    observed_start_token: null,
    termination_reason: reason,
    exit_code: reason === "completed" ? 0 : null,
    exit_signal: reason === "signaled" ? "SIGKILL" : null,
    output_available: true,
    stdout: { bytes: 0, digest, truncated: false },
    stderr: { bytes: 0, digest, truncated: false },
    observed_started_at: "2026-10-08T00:00:00.000Z",
    observed_finished_at: "2026-10-08T00:00:01.000Z",
    duration_ms: 1000,
  })
}
describe("native observation", () => {
  it("records native host identity without raw material or container assertions", () => {
    // Given / When
    const trace = createLocalObservationTrace({
      context: piTraceContext,
      request,
      receipt: receipt(),
      purpose: { kind: "synthetic_conformance" },
    })
    // Then
    const attributes = trace.resourceSpans[0]?.scopeSpans[0]?.spans[0]?.attributes
    expect(attributes).toContainEqual({
      key: "goppi.observation.backend",
      value: { stringValue: "native" },
    })
    expect(attributes).toContainEqual({
      key: "eval.step.id",
      value: { stringValue: "native_process_observation" },
    })
    expect(JSON.stringify(trace)).not.toMatch(
      /raw-private-task-canary|image_repo_digest|container_id|oom_killed/u,
    )
  })
  it("records a failure that the runner named, but not for a process that goppi stopped", () => {
    const runner = { ...request, operation: "runner" as const }
    const ended = (reason: "completed" | "signaled", exitCode: number | null) => {
      const { content_digest: _contentDigest, ...payload } = receipt(reason)
      return sealNativeProcessReceipt({
        ...payload,
        request_digest: calculateNativeRequestDigest(runner),
        exit_code: exitCode,
      })
    }
    const purposes = [
      { kind: "failure", disposition: "agent_budget" },
      { kind: "failure", disposition: "agent_answer", detail: "no_answer" },
    ] as const
    for (const purpose of purposes) {
      const record = (
        value: ReturnType<typeof receipt>,
        cause: Readonly<{ processCause?: "runner_reported_end" }>,
      ) =>
        createLocalObservationTrace({
          context: piTraceContext,
          request: runner,
          receipt: value,
          purpose: { ...purpose, ...cause },
        })
      const reported = { processCause: "runner_reported_end" } as const
      expect(JSON.stringify(record(ended("completed", 1), reported))).toContain(
        '{"key":"goppi.observation.process_cause","value":{"stringValue":"runner_reported_end"}}',
      )
      expect(() => record(ended("completed", 1), {})).toThrow("DOCKER_OBSERVATION_CAUSE_MISMATCH")
      expect(() => record(ended("signaled", null), reported)).toThrow(
        "DOCKER_OBSERVATION_CAUSE_MISMATCH",
      )
      // Without the stored output, nothing shows what the runner named.
      const { content_digest: _contentDigest, ...payload } = ended("completed", 1)
      const unstored = sealNativeProcessReceipt({
        ...payload,
        output_available: false,
        stdout: { ...payload.stdout, digest: null },
        stderr: { ...payload.stderr, digest: null },
      })
      expect(() => record(unstored, reported)).toThrow("DOCKER_OBSERVATION_CAUSE_MISMATCH")
    }
  })
  it("refuses a receipt after the immutable executable identity changes", () => {
    // Given / When / Then
    expect(() =>
      assertLocalReceiptMatchesRequest(
        {
          ...request,
          executable: { ...request.executable, content_digest: `sha256:${"b".repeat(64)}` },
        },
        receipt(),
      ),
    ).toThrow("EXECUTION_CONFLICT")
  })
  it("matches a v2 request against the unchanged native receipt contract", () => {
    const requestV2 = {
      ...request,
      schema: "goppi.native_process_request.v2" as const,
      harness_snapshot: {
        schema: "goppi.native_harness_snapshot_bind.v2" as const,
        source_leaf_relative: `.goppi/cache/workspaces-v2/${digest.slice(7)}`,
        source_digest: digest,
        graph_digest: `sha256:${"b".repeat(64)}`,
        materialization_binding_digest: `sha256:${"c".repeat(64)}`,
        data_identity_digest: `sha256:${"d".repeat(64)}`,
      },
    }
    const { content_digest: _contentDigest, ...payload } = receipt()
    const v2Receipt = sealNativeProcessReceipt({
      ...payload,
      request_digest: calculateAnyNativeRequestDigest(requestV2),
    })
    expect(() => assertLocalReceiptMatchesRequest(requestV2, v2Receipt)).not.toThrow()
  })
  it("classifies a spontaneous signal as infrastructure rather than a settled answer", () => {
    // Given
    const value = receipt("signaled")
    // When / Then
    expect(
      processDisposition({
        receipt: value,
        process: { kind: "signaled", signal: "SIGKILL" },
      }),
    ).toBe("infra")
    expect(endedOnItsOwn(value, { captures: [], malformed: false, turnStarts: 0 })).toBe(false)
  })
  it("carries complete native cleanup into the shared cancellation result", () => {
    // Given
    const controller = new AbortController()
    controller.abort()
    // When / Then
    expect(() => throwAfterLocalCancellation(controller.signal, "complete")).toThrow(
      "LOCAL_EXECUTION_CANCELLED",
    )
  })
})
