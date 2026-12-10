import type { PiCaptureEnvelope } from "../adapters/types.js"
import { calculateTraceDigest } from "../binding/trace-digest.js"
import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import type { EvalTrace } from "../contracts/trace.js"
import type { NormalizedProcessReceipt } from "../runtime/receipt.js"
import { calculateReplayEnvelopeDigest } from "./replay-envelope.js"
import type { RedactedRunLog, RunnerReceipt } from "./types.js"

const ARTIFACT_DOMAIN = "goppi:runner-artifact:v1"

export function createRunnerArtifacts(
  mode: "recorded_replay" | "agent_json",
  context: unknown,
  captures: readonly PiCaptureEnvelope[],
  trace: EvalTrace,
  processReceipt?: NormalizedProcessReceipt,
): Readonly<{ readonly log: RedactedRunLog; readonly receipt: RunnerReceipt }> {
  const eventCounts: Record<string, number> = {}
  for (const capture of captures) {
    eventCounts[capture.event.type] = (eventCounts[capture.event.type] ?? 0) + 1
  }
  const orderedCounts = Object.fromEntries(
    Object.entries(eventCounts).sort(([left], [right]) => left.localeCompare(right)),
  )
  const logPayload = {
    schema: "goppi.redacted_run_log.v1" as const,
    mode,
    eventCounts: orderedCounts,
  }
  const log = { ...logPayload, contentDigest: digest("redacted-log", canonicalJson(logPayload)) }
  const freshness =
    mode === "recorded_replay" ? "recorded_replay_unverified" : "live_process_observed"
  const receiptPayload = {
    schema: "goppi.runner_receipt.v1" as const,
    mode,
    freshness,
    traceDigest: calculateTraceDigest(trace),
    captureDigest: calculateReplayEnvelopeDigest(context, captures),
    redactedLogDigest: log.contentDigest,
    processReceiptDigest: processReceipt?.contentDigest ?? null,
  } as const
  return {
    log,
    receipt: {
      ...receiptPayload,
      contentDigest: digest("runner-receipt", canonicalJson(receiptPayload)),
    },
  }
}

function digest(kind: string, value: string): string {
  return calculateLengthPrefixedSha256([ARTIFACT_DOMAIN, kind, value])
}
