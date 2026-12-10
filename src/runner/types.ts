import type { EvalTrace } from "../contracts/trace.js"
import type { NormalizedProcessReceipt } from "../runtime/receipt.js"

export type RunnerStatus =
  | "completed"
  | "agent_unavailable"
  | "infrastructure_timeout"
  | "infrastructure_failure"
  | "malformed_agent_stream"
  | "replay_binding_failure"

export type RedactedRunLog = Readonly<{
  readonly schema: "goppi.redacted_run_log.v1"
  readonly mode: "recorded_replay" | "agent_json"
  readonly eventCounts: Readonly<Record<string, number>>
  readonly contentDigest: string
}>

export type RunnerReceipt = Readonly<{
  readonly schema: "goppi.runner_receipt.v1"
  readonly mode: "recorded_replay" | "agent_json"
  readonly freshness: "recorded_replay_unverified" | "live_process_observed"
  readonly traceDigest: string
  readonly captureDigest: string
  readonly redactedLogDigest: string
  readonly processReceiptDigest: string | null
  readonly contentDigest: string
}>

export type RunnerResult =
  | Readonly<{
      readonly classification: "success"
      readonly status: "completed"
      readonly trace: EvalTrace
      readonly log: RedactedRunLog
      readonly receipt: RunnerReceipt
      readonly processReceipt?: NormalizedProcessReceipt
    }>
  | Readonly<{
      readonly classification: "infrastructure" | "verifier"
      readonly status: Exclude<RunnerStatus, "completed">
      readonly processReceipt?: NormalizedProcessReceipt
    }>
