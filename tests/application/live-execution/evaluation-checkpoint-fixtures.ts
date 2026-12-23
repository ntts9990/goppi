import type { PreparedCasePayload } from "../../../src/application/live-execution/evaluation-checkpoint-contracts.js"
import { createDockerObservationTrace } from "../../../src/application/live-execution/observation.js"
import { calculateTraceDigest } from "../../../src/binding/trace-digest.js"
import { type EvalTrace, EvalTraceSchema } from "../../../src/contracts/trace.js"
import { calculateRepeatRunId } from "../../../src/measurement/repeat-evidence.js"
import type { DockerTerminalReason } from "../../../src/runtime/docker-contracts.js"
import { piTraceContext } from "../../adapters/fixtures.js"
import { createTrace, DIGEST_A, DIGEST_B, resourceAttributes } from "../../contracts/fixtures.js"
import { dockerObservationReceipt, dockerObservationRequest } from "./docker-observation-fixture.js"

export const PREPARED_CASE_TEST_KEY = new Uint8Array(32).fill(7)

export function withTraceAttribute(trace: EvalTrace, key: string, value: string): EvalTrace {
  return EvalTraceSchema.parse({
    ...trace,
    resourceSpans: trace.resourceSpans.map((resource) => ({
      ...resource,
      scopeSpans: resource.scopeSpans.map((scope) => ({
        ...scope,
        spans: scope.spans.map((span) => ({
          ...span,
          attributes: [
            ...span.attributes.filter((attribute) => attribute.key !== key),
            { key, value: { stringValue: value } },
          ],
        })),
      })),
    })),
  })
}

export function preparedCaseFixture(
  overrides: Partial<PreparedCasePayload> = {},
): PreparedCasePayload {
  const runId = overrides.run_id ?? DIGEST_A
  const stage = overrides.stage ?? "held_in"
  const stageInputDigest = overrides.stage_input_digest ?? DIGEST_B
  const repeatCount = overrides.repeat_count ?? 1
  const repeatIndex = overrides.repeat_index ?? 0
  const arm = overrides.arm ?? "candidate"
  const caseId = overrides.case_id ?? "case-001"
  const origin = overrides.origin ?? "pi_lifecycle"
  const disposition = overrides.disposition ?? "completed"
  const runnerAttemptId = overrides.runner_attempt_id ?? "c".repeat(64)
  const evidenceRunId =
    overrides.evidence_run_id ??
    (repeatCount === 1
      ? runId
      : calculateRepeatRunId({ runId, stage, stageInputDigest, repeatIndex }))
  const produced =
    origin === "receipt_derived"
      ? receiptDerivedTrace({
          caseId,
          evidenceRunId,
          stage,
          arm,
          runnerAttemptId,
          disposition,
          detail: overrides.detail,
        })
      : undefined
  const trace =
    overrides.trace ??
    produced?.trace ??
    EvalTraceSchema.parse(
      createTrace(
        resourceAttributes.map((attribute) => {
          const value = {
            "eval.case_id": caseId,
            "eval.run_id": evidenceRunId,
            "eval.split": stage,
            "eval.variant_id": arm,
          }[attribute.key]
          return value === undefined ? attribute : { ...attribute, value: { stringValue: value } }
        }),
      ),
    )
  const runnerRequestDigest = overrides.runner_request_digest ?? produced?.requestDigest ?? DIGEST_B
  const runnerReceiptDigest = overrides.runner_receipt_digest ?? produced?.receiptDigest ?? DIGEST_A
  return {
    schema: "goppi.isolated_json_prepared_case.v1",
    run_id: runId,
    stage,
    stage_input_digest: stageInputDigest,
    repeat_count: repeatCount,
    repeat_index: repeatIndex,
    evidence_run_id: evidenceRunId,
    arm,
    case_id: caseId,
    evalset_digest: DIGEST_A,
    candidate_call_digest: DIGEST_B,
    verifier_digest: DIGEST_A,
    runner_attempt_id: runnerAttemptId,
    runner_request_digest: runnerRequestDigest,
    runner_receipt_digest: runnerReceiptDigest,
    trace,
    trace_digest: calculateTraceDigest(trace),
    origin,
    disposition,
    answer: "private candidate patch",
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, pi_reported_cost_usd: 0 },
    ...overrides,
  }
}

function receiptDerivedTrace(input: {
  caseId: string
  evidenceRunId: string
  stage: PreparedCasePayload["stage"]
  arm: PreparedCasePayload["arm"]
  runnerAttemptId: string
  disposition: PreparedCasePayload["disposition"]
  detail: PreparedCasePayload["detail"]
}) {
  const request = dockerObservationRequest({ attempt_id: input.runnerAttemptId })
  const reason: DockerTerminalReason =
    input.disposition === "agent_timeout"
      ? "timeout"
      : input.disposition === "agent_budget"
        ? "output_limit"
        : input.disposition === "infra"
          ? "start_failed"
          : "completed"
  const outputAvailable = input.disposition === "completed" || input.disposition === "agent_answer"
  const receipt = dockerObservationReceipt(request, reason, outputAvailable)
  const purpose =
    input.disposition === "completed"
      ? ({ kind: "synthetic_conformance" } as const)
      : input.disposition === "agent_transport"
        ? ({
            kind: "failure",
            disposition: "agent_transport",
            transport: {
              providerError: { kind: "connection_failed", status_code: null },
              completedAssistantMessages: 0,
            },
          } as const)
        : input.disposition === "agent_answer"
          ? ({
              kind: "failure",
              disposition: "agent_answer",
              detail: input.detail ?? "no_answer",
            } as const)
          : ({ kind: "failure", disposition: input.disposition } as const)
  return {
    trace: createDockerObservationTrace({
      context: {
        ...piTraceContext,
        case_id: input.caseId,
        run_id: input.evidenceRunId,
        split: input.stage,
        variant_id: input.arm,
      },
      request,
      receipt,
      purpose,
    }),
    requestDigest: receipt.request_digest,
    receiptDigest: receipt.content_digest,
  }
}
