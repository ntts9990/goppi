import { rm } from "node:fs/promises"
import { afterEach, describe, expect, it } from "vitest"
import { assessReviewedOperatorAnswerSet } from "../../../src/application/offline-assessment/service.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import type { AnyNativeProcessRequest } from "../../../src/runtime/native-contracts.js"
import {
  calculateAnyNativeRequestDigest,
  sealNativeProcessReceipt,
} from "../../../src/runtime/native-contracts.js"
import type { createLocalNativeExecutor } from "../../../src/runtime/native-executor.js"
import { inspectAssessmentVerifierRequest } from "../../../src/verifier/assessment-protocol.js"
import { capturedOutput } from "../../runtime/captured-output.js"
import {
  createSingleCaseAssessmentFixture,
  SINGLE_CASE_ASSESSMENT_ID,
} from "./single-case-fixture.js"

type Outcome =
  | "matched"
  | "mismatched"
  | "native_unavailable"
  | "verifier_timeout"
  | "verifier_exit_error"
  | "verifier_protocol_error"
  | "verifier_identity_mismatch"
  | "verifier_output_limit"
  | "verifier_process_failure"
  | "binary_true"
  | "binary_false"
  | "verifier_unknown"
  | "verifier_indeterminate"
const roots = new Set<string>()
afterEach(async () => {
  await Promise.all([...roots].map((r) => rm(r, { recursive: true, force: true })))
  roots.clear()
})
const vectors: [string, Outcome[]][] = [
  ["complete|2,0,0,0|verifier_binary_true|binary_true", ["matched", "matched", "binary_true"]],
  ["complete|2,0,0,0|verifier_binary_false|binary_false", ["matched", "matched", "binary_false"]],
  [
    "complete|2,0,0,0|verifier_unknown|verifier_unknown",
    ["matched", "matched", "verifier_unknown"],
  ],
  [
    "complete|2,0,0,0|verifier_indeterminate|verifier_indeterminate",
    ["matched", "matched", "verifier_indeterminate"],
  ],
  ...(
    [
      "native_unavailable",
      "verifier_timeout",
      "verifier_exit_error",
      "verifier_protocol_error",
      "verifier_identity_mismatch",
      "verifier_output_limit",
      "verifier_process_failure",
    ] as Outcome[]
  ).map(
    (r) =>
      [`partial_operational|2,0,0,0|operational_failure|${r}`, ["matched", "matched", r]] as [
        string,
        Outcome[],
      ],
  ),
  [
    "blocked_controls|1,1,0,0|not_started|not_started_after_control_mismatch",
    ["matched", "mismatched"],
  ],
  [
    "partial_operational|1,0,1,0|not_started|not_started_after_operational_failure",
    ["matched", "native_unavailable"],
  ],
  [
    "blocked_controls|1,1,0,0|not_started|not_started_after_control_mismatch",
    ["mismatched", "matched"],
  ],
  [
    "blocked_controls|0,2,0,0|not_started|not_started_after_control_mismatch",
    ["mismatched", "mismatched"],
  ],
  [
    "partial_operational|0,1,1,0|not_started|not_started_after_operational_failure",
    ["mismatched", "native_unavailable"],
  ],
  [
    "partial_operational|0,0,1,1|not_started|not_started_after_operational_failure",
    ["native_unavailable"],
  ],
]

describe("reviewed exchange reachable service parity", () => {
  it("drives 17 actual vectors into 16 unique terminal summaries", async () => {
    const seen: string[] = []
    for (const [expected, outcomes] of vectors) {
      const f = await createSingleCaseAssessmentFixture()
      roots.add(f.root)
      const result = await assessReviewedOperatorAnswerSet({
        projectRoot: f.root,
        assessmentId: SINGLE_CASE_ASSESSMENT_ID,
        createExecutor: factory(outcomes),
      })
      const a = result.assessment
      const row = a.cases[0]
      const c = a.controls
      const key = `${a.terminal_status}|${c.controls_matched},${c.controls_mismatched},${c.controls_operational},${c.controls_unstarted}|${row?.disposition}|${row?.reason_code}`
      expect(key).toBe(expected)
      seen.push(key)
    }
    expect(vectors).toHaveLength(17)
    expect(new Set(seen).size).toBe(16)
  }, 60_000)
  it("keeps cleanup pending activity unknown instead of fabricating cleanup_unresolved", async () => {
    const f = await createSingleCaseAssessmentFixture()
    roots.add(f.root)
    await expect(
      assessReviewedOperatorAnswerSet({
        projectRoot: f.root,
        assessmentId: SINGLE_CASE_ASSESSMENT_ID,
        createExecutor: factory(["matched"], true),
      }),
    ).rejects.toMatchObject({ code: "OFFLINE_ASSESSMENT_ACTIVITY_UNKNOWN" })
  })
})

function factory(outcomes: Outcome[], cleanupPending = false): typeof createLocalNativeExecutor {
  return (() => ({
    execute: async (request: AnyNativeProcessRequest) => {
      const outcome = outcomes.shift() ?? "binary_true"
      if (outcome === "native_unavailable")
        return {
          kind: "unavailable" as const,
          code: "NATIVE_PLATFORM_UNSUPPORTED" as const,
          retryable: false,
        }
      const parsed = inspectAssessmentVerifierRequest(request.stdin.content)
      const expected = parsed.task.assistant_output === "known correct\n"
      const value =
        outcome === "matched"
          ? expected
          : outcome === "mismatched"
            ? !expected
            : outcome === "binary_true"
      let stdout = canonicalJson({
        schema: "goppi.assessment_verifier_response.v1",
        request_digest:
          outcome === "verifier_identity_mismatch"
            ? `sha256:${"0".repeat(64)}`
            : parsed.request_digest,
        verifier_runtime_digest: parsed.verifier.runtime_digest,
        outcome:
          outcome === "verifier_unknown"
            ? { kind: "unknown", reason: "test" }
            : outcome === "verifier_indeterminate"
              ? { kind: "indeterminate", reason: "test" }
              : { kind: "binary", value },
      })
      if (outcome === "verifier_protocol_error") stdout = "{}"
      const kind =
        outcome === "verifier_timeout"
          ? "timeout"
          : outcome === "verifier_output_limit"
            ? "output_limit"
            : outcome === "verifier_process_failure"
              ? "spawn_error"
              : "completed"
      const process =
        kind === "completed"
          ? { kind, exitCode: outcome === "verifier_exit_error" ? 1 : 0, stdout, stderr: "" }
          : kind === "spawn_error"
            ? { kind, code: "EIO", stdout: "", stderr: "" }
            : { kind, stdout, stderr: "" }
      const termination =
        kind === "timeout"
          ? "timeout"
          : kind === "output_limit"
            ? "output_limit"
            : kind === "spawn_error"
              ? "start_failed"
              : "completed"
      const receipt = sealNativeProcessReceipt({
        schema: "goppi.native_process_receipt.v1",
        backend: "native",
        evidence_class: "trusted_local_operator_observation",
        attempt_id: request.attempt_id,
        request_digest: calculateAnyNativeRequestDigest(request),
        executable_digest: request.executable.content_digest,
        executable_source: "verified_host_system_path",
        profile_identity_digest: request.profile_identity_digest,
        snapshot_digest: request.harness_snapshot.source_digest,
        platform: "darwin",
        architecture: "arm64",
        process_instance_id: "00000000-0000-4000-8000-000000000001",
        observed_pid: 100,
        observed_pgid: 100,
        observed_start_token: "start",
        termination_reason: termination,
        exit_code: kind === "completed" ? (outcome === "verifier_exit_error" ? 1 : 0) : null,
        exit_signal: null,
        output_available: true,
        stdout: {
          bytes: Buffer.byteLength(stdout),
          digest: `sha256:${"6".repeat(64)}`,
          truncated: false,
        },
        stderr: { bytes: 0, digest: `sha256:${"7".repeat(64)}`, truncated: false },
        observed_started_at: "2026-11-03T02:00:00.000Z",
        observed_finished_at: "2026-11-03T02:00:01.000Z",
        duration_ms: 1000,
      })
      return {
        kind: "observed" as const,
        process,
        output: capturedOutput(stdout),
        cleanup: cleanupPending ? ("pending" as const) : ("complete" as const),
        receipt,
      }
    },
    recover: async () => ({
      kind: "unavailable" as const,
      code: "INVALID_REQUEST" as const,
      retryable: false,
    }),
  })) as typeof createLocalNativeExecutor
}
