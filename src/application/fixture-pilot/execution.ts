import { bindVerifierOutcomes } from "../../binding/bind.js"
import { calculateTraceDigest } from "../../binding/trace-digest.js"
import type { VerifierEvidenceBundle } from "../../binding/types.js"
import type { DevelopmentStage } from "../../contracts/stage.js"
import { EvalTraceSchema } from "../../contracts/trace.js"
import type { ApprovedEvalsetBundle } from "../../evalset/storage.js"
import {
  createRecordedReplayEnvelope,
  createReplayAuthority,
  runRecordedReplay,
} from "../../runner/recorded-replay.js"
import type { StageExecutionRequest } from "../cycle/service.js"

export type FixtureStageExecution = Readonly<{
  readonly kind: "completed"
  readonly baseline: VerifierEvidenceBundle
  readonly candidate: VerifierEvidenceBundle
}>

export function executeFixtureStage(request: StageExecutionRequest): FixtureStageExecution {
  return {
    kind: "completed",
    baseline: replayVariant(request, "baseline"),
    candidate: replayVariant(request, "candidate"),
  }
}

function replayVariant(
  request: StageExecutionRequest,
  variant: "baseline" | "candidate",
): VerifierEvidenceBundle {
  const partition = request.approved.partition.assignments.filter(
    (assignment) => assignment.split === requiredPartition(request.stage),
  )
  const caseIds = partition.map((assignment) => assignment.case_id)
  const harness = variant === "baseline" ? request.patch.parent : request.patch.candidate
  const authority = createReplayAuthority()
  const traces = caseIds.map((caseId, index) => {
    const context = {
      case_id: caseId,
      variant_id: variant,
      split: request.stage,
      run_id: request.run_id,
      config_digest: request.project_config_digest,
      agent_digest: harness.harness_version,
      harness_manifest: harness.manifest,
    }
    const captures = fixtureCaptures(index, variant)
    const result = runRecordedReplay({
      authority,
      context,
      recording: createRecordedReplayEnvelope(authority, context, captures),
    })
    if (result.classification !== "success") {
      throw new FixtureExecutionError("REPLAY_FAILED", request.stage, variant)
    }
    return result.trace
  })
  const trace = EvalTraceSchema.parse({
    schema: "goppi.eval_trace.v1",
    resourceSpans: traces.flatMap((value, index) =>
      value.resourceSpans.map((resourceSpan) => ({
        ...resourceSpan,
        scopeSpans: resourceSpan.scopeSpans.map((scopeSpan) => ({
          spans: scopeSpan.spans.map((span) => ({
            ...span,
            spanId: `${span.spanId}-${index}`,
          })),
        })),
      })),
    ),
  })
  const traceDigest = calculateTraceDigest(trace)
  const outcomes = caseIds.map((caseId) => {
    const evalCase = findCase(request.approved, caseId)
    return {
      schema: "goppi.verifier_outcome.v1" as const,
      case_id: caseId,
      run_id: request.run_id,
      variant_id: variant,
      split: request.stage,
      agent: { version: harness.harness_version, manifest: harness.manifest },
      config_hash: request.project_config_digest,
      verifier: {
        verifier_id: evalCase.verifier.verifier_id,
        verifier_digest: evalCase.verifier.verifier_digest,
      },
      trace_digest: traceDigest,
      evalset_digest: request.approved.evalset.content_digest,
      split_policy_digest: request.approved.partition.split_policy_digest,
      assignment_digest: request.approved.partition.assignment_digest,
      outcome: {
        kind: "binary" as const,
        value: variant === "candidate" || request.stage !== "held_in",
      },
    }
  })
  return bindVerifierOutcomes({
    trace,
    evalset: request.approved.evalset,
    receipt: request.approved.partition,
    outcomes,
  })
}

function findCase(approved: ApprovedEvalsetBundle, caseId: string) {
  const evalCase = approved.evalset.cases.find((candidate) => candidate.case_id === caseId)
  if (evalCase === undefined) {
    throw new FixtureExecutionError("CASE_MISSING", "same_batch", "baseline")
  }
  return evalCase
}

function requiredPartition(stage: DevelopmentStage): "explore" | "confirm" {
  switch (stage) {
    case "same_batch":
    case "held_in":
      return "explore"
    case "held_out":
      return "confirm"
  }
}

function fixtureCaptures(index: number, variant: "baseline" | "candidate") {
  const base = 1_000_000 + index * 100 + (variant === "candidate" ? 50 : 0)
  const capture = (offset: number, event: unknown) => ({
    observed_at_unix_nano: String(base + offset),
    event,
  })
  const usage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
  return [
    capture(0, { type: "agent_start" }),
    capture(1, { type: "turn_start" }),
    capture(2, { type: "message_start", message: { role: "assistant", content: [] } }),
    capture(3, {
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "synthetic replay" }],
        api: "fixture",
        provider: "fixture",
        model: "fixture-model",
        usage,
        stopReason: "stop",
        timestamp: 0,
      },
    }),
    capture(4, { type: "turn_end", message: { role: "assistant" }, toolResults: [] }),
    capture(5, { type: "agent_end", messages: [], willRetry: false }),
    capture(6, { type: "agent_settled" }),
  ]
}

class FixtureExecutionError extends Error {
  constructor(
    readonly code: "REPLAY_FAILED" | "CASE_MISSING",
    readonly stage: DevelopmentStage,
    readonly variant: "baseline" | "candidate",
  ) {
    super(code)
    this.name = "FixtureExecutionError"
  }
}
