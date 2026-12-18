import { randomUUID } from "node:crypto"
import {
  type AnyNativeProcessRequest,
  type NativeExecutableSource,
  type NativeProcessReceipt,
  type NativeTerminalReason,
  sealNativeProcessReceipt,
} from "./native-contracts.js"
import type { NativeKernelObservation } from "./native-kernel.js"
import type { NativeAttemptSnapshot } from "./native-store.js"
import type { ProcessResult } from "./process-executor.js"

export function receiptForObservation(
  input: Readonly<{
    request: AnyNativeProcessRequest
    requestDigest: string
    observed: NativeKernelObservation
    executableSource: NativeExecutableSource
    libraryClosureDigest?: string
  }>,
): NativeProcessReceipt {
  const { request, requestDigest, observed, executableSource, libraryClosureDigest } = input
  const reason = nativeTerminalReason(observed.process, observed.started_at)
  const outputAvailable = observed.started_at !== null && observed.process.kind !== "spawn_error"
  return sealNativeProcessReceipt({
    schema:
      libraryClosureDigest === undefined
        ? "goppi.native_process_receipt.v1"
        : "goppi.native_process_receipt.v2",
    ...(libraryClosureDigest === undefined ? {} : { library_closure_digest: libraryClosureDigest }),
    backend: "native",
    evidence_class: "trusted_local_operator_observation",
    attempt_id: request.attempt_id,
    request_digest: requestDigest,
    executable_digest: request.executable.content_digest,
    executable_source: executableSource,
    profile_identity_digest: request.profile_identity_digest,
    snapshot_digest: request.harness_snapshot.source_digest,
    platform: process.platform === "darwin" ? "darwin" : "linux",
    architecture: process.arch,
    process_instance_id: observed.started_at === null ? null : randomUUID(),
    observed_pid: observed.pid,
    observed_pgid: observed.pgid,
    observed_start_token: null,
    termination_reason: reason,
    exit_code:
      reason === "completed" && observed.process.kind === "completed"
        ? observed.process.exitCode
        : null,
    exit_signal: observed.signal,
    output_available: outputAvailable,
    stdout: outputAvailable ? observed.stdout : { bytes: 0, digest: null, truncated: false },
    stderr: outputAvailable ? observed.stderr : { bytes: 0, digest: null, truncated: false },
    observed_started_at: observed.started_at,
    observed_finished_at: observed.finished_at,
    duration_ms: observed.duration_ms,
  })
}
export function unknownReceipt(snapshot: NativeAttemptSnapshot): NativeProcessReceipt {
  const metadata = snapshot.reservation.metadata
  return sealNativeProcessReceipt({
    schema:
      metadata.library_closure_digest === undefined
        ? "goppi.native_process_receipt.v1"
        : "goppi.native_process_receipt.v2",
    ...(metadata.library_closure_digest === undefined
      ? {}
      : { library_closure_digest: metadata.library_closure_digest }),
    backend: "native",
    evidence_class: "trusted_local_operator_observation",
    attempt_id: metadata.attempt_id,
    request_digest: metadata.request_digest,
    executable_digest: metadata.executable_digest,
    executable_source: metadata.executable_source,
    profile_identity_digest: metadata.profile_identity_digest,
    snapshot_digest: metadata.snapshot_digest,
    platform: process.platform === "darwin" ? "darwin" : "linux",
    architecture: process.arch,
    process_instance_id: null,
    observed_pid: null,
    observed_pgid: null,
    observed_start_token: null,
    termination_reason: "outcome_unknown_after_start",
    exit_code: null,
    exit_signal: null,
    output_available: false,
    stdout: { bytes: 0, digest: null, truncated: false },
    stderr: { bytes: 0, digest: null, truncated: false },
    observed_started_at: null,
    observed_finished_at: new Date().toISOString(),
    duration_ms: null,
  })
}

export function nativeTerminalReason(
  result: ProcessResult,
  startedAt: string | null,
): NativeTerminalReason {
  switch (result.kind) {
    case "completed":
      return "completed"
    case "signaled":
      return "signaled"
    case "spawn_error":
      return startedAt === null ? "start_failed" : "outcome_unknown_after_start"
    case "invalid_request":
    case "input_limit":
      return "start_failed"
    case "timeout":
    case "aborted":
    case "output_limit":
    case "stdin_error":
      return result.kind
    default: {
      const unreachable: never = result
      throw new TypeError(String(unreachable))
    }
  }
}
