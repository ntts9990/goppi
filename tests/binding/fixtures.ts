import { calculateTraceDigest, partitionEvalset, type SplitName } from "../../src/index.js"
import { createTrace, DIGEST_A, DIGEST_B, harnessManifest } from "../contracts/fixtures.js"
import { createEvalset } from "../evalset/fixtures.js"

export type FixtureStage = "same_batch" | "held_in" | "held_out" | "sealed_test"

type TraceCase = Readonly<{ readonly caseId: string; readonly split: FixtureStage }>

export function createBindingRequest(
  overrides: Readonly<{
    readonly caseIds?: readonly string[]
    readonly stages?: ReadonlyMap<string, FixtureStage>
    readonly outcomes?: readonly VerifierOutcomeValue[]
  }> = {},
) {
  const evalset = createEvalset()
  const receipt = partitionEvalset(evalset).receipt
  const caseIds = overrides.caseIds ?? ["case-001"]
  const traceCases = caseIds.map((caseId) => ({
    caseId,
    split: overrides.stages?.get(caseId) ?? stageForAssignment(receipt.assignments, caseId),
  }))
  const trace = createTraceForCases(traceCases)
  const traceDigest = calculateTraceDigest(trace)
  const outcomes = traceCases.map((traceCase, index) =>
    createVerifierOutcome({
      caseId: traceCase.caseId,
      split: traceCase.split,
      traceDigest,
      receipt,
      outcome: overrides.outcomes?.[index] ?? { kind: "binary", value: true },
    }),
  )
  return { trace, evalset, receipt, outcomes }
}

export type VerifierOutcomeValue =
  | Readonly<{ readonly kind: "binary"; readonly value: boolean }>
  | Readonly<{ readonly kind: "scalar"; readonly value: number }>
  | Readonly<{ readonly kind: "unknown"; readonly reason: string; readonly detail?: string }>
  | Readonly<{ readonly kind: "indeterminate"; readonly reason: string; readonly detail?: string }>

export function createVerifierOutcome(input: {
  readonly caseId: string
  readonly split: FixtureStage
  readonly traceDigest: string
  readonly receipt: Readonly<{
    readonly evalset_digest: string
    readonly split_policy_digest: string
    readonly assignment_digest: string
  }>
  readonly outcome: VerifierOutcomeValue
}) {
  return {
    schema: "goppi.verifier_outcome.v1" as const,
    case_id: input.caseId,
    run_id: "run-001",
    variant_id: "candidate",
    split: input.split,
    agent: { version: DIGEST_A, manifest: harnessManifest },
    config_hash: DIGEST_B,
    verifier: {
      verifier_id: "synthetic-exit-code-v1",
      verifier_digest: DIGEST_A,
    },
    trace_digest: input.traceDigest,
    evalset_digest: input.receipt.evalset_digest,
    split_policy_digest: input.receipt.split_policy_digest,
    assignment_digest: input.receipt.assignment_digest,
    outcome: input.outcome,
  }
}

function stageForAssignment(
  assignments: readonly Readonly<{ readonly case_id: string; readonly split: SplitName }>[],
  caseId: string,
): FixtureStage {
  const assignment = assignments.find((candidate) => candidate.case_id === caseId)
  if (assignment?.split === "confirm") {
    return "held_out"
  }
  return "held_in"
}

function createTraceForCases(cases: readonly TraceCase[]) {
  const template = createTrace().resourceSpans[0]
  if (template === undefined) {
    throw new Error("fixture must provide a trace resource span")
  }
  return {
    schema: "goppi.eval_trace.v1" as const,
    resourceSpans: cases.map((traceCase) => ({
      ...template,
      resource: {
        ...template.resource,
        attributes: template.resource.attributes.map((attribute) => {
          switch (attribute.key) {
            case "eval.case_id":
              return { ...attribute, value: { stringValue: traceCase.caseId } }
            case "eval.split":
              return { ...attribute, value: { stringValue: traceCase.split } }
            default:
              return attribute
          }
        }),
      },
      scopeSpans: template.scopeSpans.map((scopeSpan) => ({
        ...scopeSpan,
        spans: scopeSpan.spans.map((span) => ({
          ...span,
          spanId: `${span.spanId}-${traceCase.caseId}`,
        })),
      })),
    })),
  }
}
