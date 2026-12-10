import { access, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import {
  calculateNativeRequestDigest,
  type NativeProcessRequest,
} from "../../src/runtime/native-contracts.js"
import { createLocalNativeExecutor } from "../../src/runtime/native-executor.js"
import type { NativeKernelObservation } from "../../src/runtime/native-kernel.js"
import { receiptForObservation, unknownReceipt } from "../../src/runtime/native-receipt.js"
import {
  createNativeAttemptStore,
  NATIVE_AUTHENTICATED_STATE_MAX_BYTES,
  type NativeAttemptSnapshot,
  openNativeAttemptReader,
} from "../../src/runtime/native-store.js"
import { capturedOutput } from "./captured-output.js"

const digest = `sha256:${"f".repeat(64)}`
const maximumAttemptId = `a${"z".repeat(127)}`
const request = {
  schema: "goppi.native_process_request.v1",
  attempt_id: maximumAttemptId,
  operation: "runner",
  profile_identity_digest: digest,
  executable: { path: "/usr/bin/node", content_digest: digest },
  argv: [],
  harness_snapshot: {
    source_leaf_relative: `.goppi/workspaces/${"a".repeat(64)}/baseline`,
    source_digest: digest,
  },
  working_directory_relative: ".",
  stdin: { content: "", max_bytes: 64 * 1024 * 1024 },
  environment: {},
  private_environment_names: [],
  limits: {
    workload_timeout_ms: 86_400_000,
    termination_grace_ms: 10_000,
    stdout_bytes: 64 * 1024 * 1024,
    stderr_bytes: 64 * 1024 * 1024,
  },
} satisfies NativeProcessRequest

describe("production native receipt envelope bounds", () => {
  it.each([
    [
      "completed",
      { kind: "completed", exitCode: 255, stdout: "x".repeat(1024 * 1024), stderr: "" },
    ],
    ["signaled", { kind: "signaled", signal: "SIGRTMAX", stdout: "", stderr: "" }],
    ["timeout", { kind: "timeout", stdout: "", stderr: "" }],
    ["aborted", { kind: "aborted", stdout: "", stderr: "" }],
    ["output_limit", { kind: "output_limit", stdout: "", stderr: "" }],
    ["stdin_error", { kind: "stdin_error", stdout: "", stderr: "" }],
    ["start_failed", { kind: "input_limit", stdout: "", stderr: "" }],
    [
      "start_failed",
      { kind: "invalid_request", code: "INVALID_OUTPUT_LIMIT", stdout: "", stderr: "" },
    ],
    ["start_failed", { kind: "spawn_error", code: "SPAWN_FAILED", stdout: "", stderr: "" }],
    [
      "outcome_unknown_after_start",
      { kind: "spawn_error", code: "SUPERVISOR_FAILED", stdout: "", stderr: "" },
    ],
  ] as const)(
    "fits the reader for the maximum-width %s producer variant",
    (reason, processResult) => {
      const started = reason === "start_failed" ? null : "9999-12-31T23:59:59.999Z"
      const receipt = receiptForObservation({
        request,
        requestDigest: digest,
        executableSource: "verified_host_system_path",
        observed: observation(processResult, started),
      })
      expect(receipt.termination_reason).toBe(reason)
      expect(authenticatedBytes(receipt)).toBeLessThanOrEqual(NATIVE_AUTHENTICATED_STATE_MAX_BYTES)
      expect(canonicalJson(receipt)).not.toContain("x".repeat(1024))
    },
  )

  it("does not let raw process stdout inflate the published receipt", () => {
    const observed = observation(
      { kind: "completed", exitCode: 0, stdout: "", stderr: "" },
      "9999-12-31T23:59:59.999Z",
    )
    const empty = receiptForObservation({
      request,
      requestDigest: digest,
      executableSource: "verified_host_system_path",
      observed,
    })
    const large = receiptForObservation({
      request,
      requestDigest: digest,
      executableSource: "verified_host_system_path",
      observed: {
        ...observed,
        process: {
          kind: "completed",
          exitCode: 0,
          stdout: "x".repeat(1024 * 1024),
          stderr: "",
        },
      },
    })
    expect(authenticatedBytes(large)).toBe(authenticatedBytes(empty))
  })

  it("fits the reader for the production unknown-outcome recovery receipt", () => {
    const snapshot: NativeAttemptSnapshot = {
      reservation: {
        schema: "goppi.native_reservation.v1",
        metadata: {
          attempt_id: maximumAttemptId,
          request_digest: digest,
          executable_digest: digest,
          executable_source: "verified_host_system_path",
          profile_identity_digest: digest,
          snapshot_digest: digest,
        },
        owner_instance_id: "ffffffff-ffff-4fff-bfff-ffffffffffff",
        owner_pid: Number.MAX_SAFE_INTEGER,
        owner_hostname: "x".repeat(255),
        project_root_digest: digest,
      },
      receipt: null,
      cleanup: "pending",
    }
    const receipt = unknownReceipt(snapshot)
    expect(receipt).toMatchObject({
      termination_reason: "outcome_unknown_after_start",
      output_available: false,
      observed_start_token: null,
    })
    expect(authenticatedBytes(receipt)).toBeLessThanOrEqual(NATIVE_AUTHENTICATED_STATE_MAX_BYTES)
  })

  it("persists and replays a maximum production receipt through fresh public entrypoints", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-native-max-receipt-replay-"))
    const marker = join(root, "redispatched")
    try {
      const replayRequest = {
        ...request,
        executable: { ...request.executable, path: process.execPath },
        argv: ["-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`],
      }
      const requestDigest = calculateNativeRequestDigest(replayRequest)
      const store = await createNativeAttemptStore(root)
      await store.reserve({
        attempt_id: replayRequest.attempt_id,
        request_digest: requestDigest,
        executable_digest: replayRequest.executable.content_digest,
        executable_source: "verified_host_system_path",
        profile_identity_digest: replayRequest.profile_identity_digest,
        snapshot_digest: replayRequest.harness_snapshot.source_digest,
      })
      const receipt = receiptForObservation({
        request: replayRequest,
        requestDigest,
        executableSource: "verified_host_system_path",
        observed: observation(
          { kind: "completed", exitCode: 255, stdout: "x".repeat(1024 * 1024), stderr: "" },
          "9999-12-31T23:59:59.999Z",
        ),
      })
      await expect(store.persistReceipt(replayRequest.attempt_id, receipt)).resolves.toEqual(
        receipt,
      )

      const reader = await openNativeAttemptReader(root)
      await expect(reader.inspect(replayRequest.attempt_id)).resolves.toMatchObject({ receipt })
      const executor = createLocalNativeExecutor({
        projectRoot: root,
        snapshotValidator: async () => {
          throw new Error("recorded evidence must not validate or redispatch")
        },
      })
      await expect(executor.execute(replayRequest)).resolves.toMatchObject({
        kind: "recorded",
        receipt,
      })
      await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

function observation(
  processResult: NativeKernelObservation["process"],
  startedAt: string | null,
): NativeKernelObservation {
  return {
    process: processResult,
    output: capturedOutput(processResult.stdout, processResult.stderr),
    pid: startedAt === null ? null : Number.MAX_SAFE_INTEGER,
    pgid: startedAt === null ? null : Number.MAX_SAFE_INTEGER,
    signal: processResult.kind === "signaled" ? "SIGRTMAX" : null,
    started_at: startedAt,
    finished_at: "9999-12-31T23:59:59.999Z",
    duration_ms: 86_411_000,
    stdout: { bytes: 64 * 1024 * 1024, digest, truncated: true },
    stderr: { bytes: 64 * 1024 * 1024, digest, truncated: true },
    cleanup: "pending",
  }
}

function authenticatedBytes(payload: unknown): number {
  return Buffer.byteLength(
    `${canonicalJson({
      schema: "goppi.native_authenticated_state.v1",
      payload,
      authentication: "0".repeat(64),
    })}\n`,
  )
}
