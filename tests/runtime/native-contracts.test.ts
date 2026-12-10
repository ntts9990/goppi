import { describe, expect, it } from "vitest"
import {
  calculateAnyNativeRequestDigest,
  calculateNativeRequestDigest,
  type NativeErrorCode,
  type NativeProcessRequest,
  type NativeProcessRequestV2,
  validateAnyNativeProcessRequest,
  validateNativeProcessRequest,
} from "../../src/runtime/native-contracts.js"

const digest = `sha256:${"a".repeat(64)}`
const request: NativeProcessRequest = {
  schema: "goppi.native_process_request.v1",
  attempt_id: "attempt",
  operation: "runner",
  profile_identity_digest: digest,
  executable: { path: process.execPath, content_digest: digest },
  argv: [],
  harness_snapshot: {
    source_leaf_relative: `.goppi/workspaces/${"a".repeat(64)}/baseline`,
    source_digest: digest,
  },
  working_directory_relative: ".",
  stdin: { content: "", max_bytes: 1024 },
  environment: {},
  private_environment_names: [],
  limits: {
    workload_timeout_ms: 2000,
    termination_grace_ms: 50,
    stdout_bytes: 1024,
    stderr_bytes: 1024,
  },
}
const requestV2: NativeProcessRequestV2 = {
  ...request,
  schema: "goppi.native_process_request.v2",
  harness_snapshot: {
    schema: "goppi.native_harness_snapshot_bind.v2",
    source_leaf_relative: `.goppi/cache/workspaces-v2/${"a".repeat(64)}`,
    source_digest: digest,
    graph_digest: `sha256:${"b".repeat(64)}`,
    materialization_binding_digest: `sha256:${"c".repeat(64)}`,
    data_identity_digest: `sha256:${"d".repeat(64)}`,
  },
}
describe("native request boundary", () => {
  it("exposes authenticated state capacity refusal as a stable native error code", () => {
    const code: NativeErrorCode = "STATE_TOO_LARGE"
    expect(code).toBe("STATE_TOO_LARGE")
  })
  it("accepts the bounded native request and rejects runtime environment injection", () => {
    // Given
    expect(validateNativeProcessRequest(request).ok).toBe(true)
    // When
    const result = validateNativeProcessRequest({
      ...request,
      environment: { NODE_OPTIONS: "--require=host-file" },
    })
    // Then
    expect(result).toEqual({ ok: false, code: "INVALID_REQUEST" })
  })
  it("rejects oversized multibyte stdin before reserving an attempt", () => {
    // Given
    const input = { ...request, stdin: { content: "😀", max_bytes: 3 } }
    // When
    const result = validateNativeProcessRequest(input)
    // Then
    expect(result).toEqual({ ok: false, code: "INPUT_LIMIT" })
  })
  it("allows reviewed v2 verifier envelopes beyond the legacy one-megabyte text cap", () => {
    const content = "x".repeat(1024 * 1024 + 1)
    const stdin = { content, max_bytes: 20 * 1024 * 1024 }
    expect(validateNativeProcessRequest({ ...request, stdin })).toEqual({
      ok: false,
      code: "INVALID_REQUEST",
    })
    expect(validateAnyNativeProcessRequest({ ...requestV2, stdin }).ok).toBe(true)
  })
  it("binds actual execution and profile inputs into request identity", () => {
    // Given
    const first = validateNativeProcessRequest(request)
    // When
    const second = validateNativeProcessRequest({
      ...request,
      profile_identity_digest: `sha256:${"b".repeat(64)}`,
    })
    // Then
    expect(first.ok && second.ok && first.requestDigest !== second.requestDigest).toBe(true)
  })
  it("preserves the v1 validator and digest while dispatching v2 through a new domain", () => {
    expect(
      calculateNativeRequestDigest({
        ...request,
        executable: { ...request.executable, path: "/usr/bin/node" },
      }),
    ).toBe("sha256:c805e55c17d114b10358bd97303f01306279fd0bf563eb463762e7a31331d68a")
    const legacy = validateNativeProcessRequest(request)
    const anyLegacy = validateAnyNativeProcessRequest(request)
    const next = validateAnyNativeProcessRequest(requestV2)
    expect(legacy).toEqual(anyLegacy)
    expect(legacy.ok && legacy.requestDigest).toBe(calculateNativeRequestDigest(request))
    expect(next.ok).toBe(true)
    expect(next.ok && next.requestDigest).toBe(calculateAnyNativeRequestDigest(requestV2))
    expect(next.ok && legacy.ok && next.requestDigest).not.toBe(legacy.ok && legacy.requestDigest)
    expect(validateNativeProcessRequest(requestV2)).toEqual({
      ok: false,
      code: "INVALID_REQUEST",
    })
  })
  it("binds graph, materialization and data identities in v2 requests", () => {
    const original = validateAnyNativeProcessRequest(requestV2)
    for (const [field, value] of [
      ["graph_digest", `sha256:${"e".repeat(64)}`],
      ["materialization_binding_digest", `sha256:${"f".repeat(64)}`],
      ["data_identity_digest", `sha256:${"0".repeat(64)}`],
    ] as const) {
      const changed = validateAnyNativeProcessRequest({
        ...requestV2,
        harness_snapshot: { ...requestV2.harness_snapshot, [field]: value },
      })
      expect(original.ok && changed.ok && original.requestDigest !== changed.requestDigest).toBe(
        true,
      )
    }
  })
  it("rejects v2 cache paths that are not derived cache leaves", () => {
    expect(
      validateAnyNativeProcessRequest({
        ...requestV2,
        harness_snapshot: {
          ...requestV2.harness_snapshot,
          source_leaf_relative: `.goppi/workspaces/${"b".repeat(64)}/baseline`,
        },
      }),
    ).toEqual({ ok: false, code: "INVALID_REQUEST" })
    expect(
      validateAnyNativeProcessRequest({
        ...requestV2,
        harness_snapshot: {
          ...requestV2.harness_snapshot,
          source_leaf_relative: `.goppi/cache/workspaces-v2/${"9".repeat(64)}`,
        },
      }),
    ).toEqual({ ok: false, code: "INVALID_REQUEST" })
  })
})
