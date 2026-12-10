import { describe, expect, it } from "vitest"

import {
  bindFinalVerifierEvidence,
  calculateFinalVerifierEvidenceDigest,
  type FinalizedVerifierOutcome,
  type FinalVerifierBindingContext,
  FinalVerifierBindingContextSchema,
  FinalVerifierEvidenceBundleSchema,
  projectFinalVerifierEvidenceOutcome,
} from "../../src/binding/final-verifier-evidence.js"
import { calculateTraceDigest } from "../../src/binding/trace-digest.js"
import { calculateVerifierEvidenceDigest } from "../../src/binding/verifier-evidence-digest.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import { calculateHarnessManifestDigest } from "../../src/proposals/digests.js"
import { calculateLocalVerifierInstructionDigest } from "../../src/verifier/docker-protocol.js"
import {
  V1_VERIFIER_EVIDENCE_DIGEST,
  V1_VERIFIER_EVIDENCE_DIGEST_INPUT,
} from "../content-addressing/fixtures/v1-golden.js"
import { harnessManifest } from "../contracts/fixtures.js"

const digest = (value: string) =>
  `sha256:${Buffer.from(value).toString("hex").padEnd(64, "0").slice(0, 64)}`

describe("bindFinalVerifierEvidence", () => {
  it("binds one sealed final case with explicit project, harness, trace, and verifier identities", () => {
    const fixture = finalFixture(["t-case-1"])
    const evidence = bindFinalVerifierEvidence(fixture.request)

    expect(evidence).toMatchObject({
      schema: "goppi.final_verifier_evidence.v1",
      data_role: "final",
      split: "sealed_test",
      study_id: fixture.context.study_id,
      context_digest: fixture.context.source_context_digest,
      run_id: fixture.runId,
      version_id: "H1",
      project_config_digest: fixture.context.project_config_digest,
      version_config_digest: fixture.context.versions[1]?.config_digest,
      harness_version: fixture.context.versions[1]?.harness_version,
      snapshot_digest: fixture.context.versions[1]?.snapshot_digest,
      trace_digest: calculateTraceDigest(fixture.trace),
      source_authenticity: "not_established",
      execution_finality: "not_established",
      outcomes: [
        {
          schema: "goppi.final_verifier_evidence_outcome.v1",
          case_id: "t-case-1",
          task_instruction_digest: calculateLocalVerifierInstructionDigest(
            "private instruction t-case-1",
          ),
          verifier: {
            verifier_id: "final-verifier-t-case-1",
            verifier_digest: digest("logic-t-case-1"),
            verifier_runtime_digest: digest("runtime-t-case-1"),
          },
          outcome: { kind: "binary", value: true },
        },
      ],
    })
    expect(FinalVerifierEvidenceBundleSchema.parse(evidence)).toEqual(evidence)
    expect(JSON.stringify(evidence)).not.toMatch(
      /config_hash|evalset|split_policy|assignment|approval/u,
    )
  })

  it("orders two outcomes by the context and produces a deterministic mutation-sensitive digest", () => {
    const fixture = finalFixture(["t-case-2", "t-case-1"])
    const reversed = { ...fixture.request, outcomes: [...fixture.outcomes].reverse() }
    const first = bindFinalVerifierEvidence(reversed)
    const second = bindFinalVerifierEvidence(fixture.request)

    expect(first.outcomes.map((outcome) => outcome.case_id)).toEqual(["t-case-2", "t-case-1"])
    expect(first).toEqual(second)
    const mutatedPayload = {
      ...first,
      outcomes: first.outcomes.map((outcome, index) =>
        index === 0 ? { ...outcome, outcome: { kind: "binary" as const, value: false } } : outcome,
      ),
    }
    expect(calculateFinalVerifierEvidenceDigest(mutatedPayload)).not.toBe(first.content_digest)
    expect(FinalVerifierEvidenceBundleSchema.safeParse(mutatedPayload).success).toBe(false)
  })

  it("rejects the wrong requested arm and every substituted trace or finalized identity", () => {
    const fixture = finalFixture(["t-case-1"])
    const outcome = fixture.outcomes[0]
    if (outcome === undefined) throw new TypeError("fixture outcome missing")

    expectInvalid({ ...fixture.request, versionId: "H2" })
    for (const changed of [
      { ...outcome, context_digest: digest("other-context") },
      { ...outcome, run_id: digest("other-run") },
      { ...outcome, variant_id: "H2" as const },
      { ...outcome, config_hash: digest("other-project") },
      { ...outcome, version_config_digest: digest("other-version") },
      { ...outcome, harness_version: digest("other-harness") },
      { ...outcome, snapshot_digest: digest("other-snapshot") },
      { ...outcome, trace_digest: digest("other-trace") },
      {
        ...outcome,
        verifier: { ...outcome.verifier, verifier_digest: digest("other-verifier") },
      },
    ]) {
      expectInvalid({ ...fixture.request, outcomes: [changed] })
    }

    const substitutedTrace = mutateTraceAttribute(
      fixture.trace,
      "eval.agent.version",
      digest("other-harness"),
    )
    expectInvalid({ ...fixture.request, trace: substitutedTrace })
    const substitutedManifest = mutateTraceAttribute(
      fixture.trace,
      "eval.agent.manifest",
      JSON.stringify({ ...harnessManifest, skills: digest("other-skills") }),
    )
    expectInvalid({ ...fixture.request, trace: substitutedManifest })
  })

  it("rejects duplicate, missing, and foreign cases in outcomes and traces", () => {
    const fixture = finalFixture(["t-case-1", "t-case-2"])
    const first = fixture.outcomes[0]
    if (first === undefined) throw new TypeError("fixture outcome missing")

    expectInvalid({ ...fixture.request, outcomes: [first, first] })
    expectInvalid({ ...fixture.request, outcomes: [first] })
    expectInvalid({
      ...fixture.request,
      outcomes: [{ ...first, case_id: "foreign-case" }, fixture.outcomes[1]],
    })

    const firstSpan = fixture.trace.resourceSpans[0]
    if (firstSpan === undefined) throw new TypeError("fixture trace span missing")
    expectInvalid({
      ...fixture.request,
      trace: { ...fixture.trace, resourceSpans: [firstSpan, firstSpan] },
    })
    expectInvalid({
      ...fixture.request,
      trace: mutateTraceAttribute(fixture.trace, "eval.case_id", "foreign-case", 1),
    })
  })

  it("requires an exact narrow context with ordered versions and unique cases", () => {
    const fixture = finalFixture(["t-case-1", "t-case-2"])
    const firstCase = fixture.context.cases[0]
    if (firstCase === undefined) throw new TypeError("fixture context case missing")
    const { budget: _budget, ...withoutBudget } = firstCase

    expectInvalid({
      ...fixture.request,
      context: { ...fixture.context, selection_digest: digest("selection") },
    })
    expectInvalid({
      ...fixture.request,
      context: { ...fixture.context, schema: "goppi.native_study_final_context.v1" },
    })
    expectInvalid({
      ...fixture.request,
      context: { ...fixture.context, cases: [firstCase, firstCase] },
    })
    expectInvalid({
      ...fixture.request,
      context: { ...fixture.context, versions: [...fixture.context.versions].reverse() },
    })
    expectInvalid({
      ...fixture.request,
      context: {
        ...fixture.context,
        cases: [{ ...firstCase, case_source_digest: digest("private-source") }],
      },
    })
    expectInvalid({
      ...fixture.request,
      context: { ...fixture.context, cases: [withoutBudget] },
    })
    expectInvalid({
      ...fixture.request,
      context: {
        ...fixture.context,
        cases: [{ ...firstCase, budget: { ...firstCase.budget, timeout_ms: 0 } }],
      },
    })
    expectInvalid({
      ...fixture.request,
      context: {
        ...fixture.context,
        cases: [{ ...firstCase, task_instruction_digest: "private instruction" }],
      },
    })
  })

  it("projects one validated row for engine terminal and partial outcomes", () => {
    const fixture = finalFixture(["t-case-1"])
    const finalized = fixture.outcomes[0]
    if (finalized === undefined) throw new TypeError("fixture outcome missing")
    const traceDigest = calculateTraceDigest(fixture.trace)

    const projected = projectFinalVerifierEvidenceOutcome(
      fixture.context,
      "H1",
      traceDigest,
      finalized,
    )
    expect(projected).toEqual(bindFinalVerifierEvidence(fixture.request).outcomes[0])
    expect(projected.task_instruction_digest).toBe(
      calculateLocalVerifierInstructionDigest("private instruction t-case-1"),
    )
    expect(JSON.stringify(projected)).not.toContain("private instruction t-case-1")

    expectProjectionInvalid(fixture.context, "H2", traceDigest, finalized)
    expectProjectionInvalid(fixture.context, "H1", digest("other-trace"), finalized)
    expectProjectionInvalid(fixture.context, "H1", traceDigest, {
      ...finalized,
      verifier: { ...finalized.verifier, verifier_id: "substituted-verifier" },
    })
  })

  it.each([
    ["runner timeout", { kind: "unknown", reason: "agent_timeout" }],
    ["runner budget", { kind: "unknown", reason: "agent_budget" }],
    ["runner transport", { kind: "unknown", reason: "agent_transport" }],
    ["runner infrastructure", { kind: "unknown", reason: "infra" }],
    ["verifier process", { kind: "unknown", reason: "verifier_infra" }],
    ["answer refusal", { kind: "unknown", reason: "agent_answer", detail: "answer_malformed" }],
    [
      "known verifier reason",
      {
        kind: "indeterminate",
        reason: "verifier_infra",
        detail: "companion_test_indeterminate",
      },
    ],
  ] as const)("preserves an already-finalized %s outcome", (_label, terminalOutcome) => {
    const fixture = finalFixture(["t-case-1"])
    const original = fixture.outcomes[0]
    if (original === undefined) throw new TypeError("fixture outcome missing")

    const evidence = bindFinalVerifierEvidence({
      ...fixture.request,
      outcomes: [{ ...original, outcome: terminalOutcome }],
    })
    expect(evidence.outcomes[0]?.outcome).toEqual(terminalOutcome)
  })

  it("rejects scalar results, private prose, and unsafe reason/detail combinations", () => {
    const fixture = finalFixture(["t-case-1"])
    const original = fixture.outcomes[0]
    if (original === undefined) throw new TypeError("fixture outcome missing")
    expectInvalid({
      ...fixture.request,
      outcomes: [{ ...original, outcome: { kind: "scalar", value: 0.5 } }],
    })

    const privateCanary = "PRIVATE_FINAL_VERIFIER_CANARY"
    expectInvalid({
      ...fixture.request,
      outcomes: [{ ...original, outcome: { kind: "unknown", reason: privateCanary } }],
    })
    expectInvalid({
      ...fixture.request,
      outcomes: [
        {
          ...original,
          outcome: { kind: "unknown", reason: "agent_timeout", detail: privateCanary },
        },
      ],
    })
  })

  it("uses a separate final digest domain without changing legacy v1 vectors", () => {
    const fixture = finalFixture(["t-case-1"])
    const evidence = bindFinalVerifierEvidence(fixture.request)

    expect(calculateVerifierEvidenceDigest(V1_VERIFIER_EVIDENCE_DIGEST_INPUT)).toBe(
      V1_VERIFIER_EVIDENCE_DIGEST,
    )
    expect(evidence.content_digest).not.toBe(V1_VERIFIER_EVIDENCE_DIGEST)
  })
})

function finalFixture(caseIds: readonly string[]) {
  const context = finalContext(caseIds)
  const version = context.versions[1]
  if (version === undefined) throw new TypeError("fixture version missing")
  const runId = calculateLengthPrefixedSha256([
    "goppi:native-study-final-arm-run:v1",
    context.source_context_digest,
    "H1",
  ])
  const trace = finalTrace(caseIds, runId, version.harness_version, context.project_config_digest)
  const traceDigest = calculateTraceDigest(trace)
  const outcomes: readonly FinalizedVerifierOutcome[] = context.cases.map((studyCase) => ({
    schema: "goppi.final_verifier_outcome.v1",
    data_role: "final",
    context_digest: context.source_context_digest,
    case_id: studyCase.case_id,
    run_id: runId,
    variant_id: "H1",
    split: "sealed_test",
    config_hash: context.project_config_digest,
    version_config_digest: version.config_digest,
    harness_version: version.harness_version,
    snapshot_digest: version.snapshot_digest,
    trace_digest: traceDigest,
    verifier: {
      verifier_id: studyCase.verifier_id,
      verifier_digest: studyCase.verifier_digest,
    },
    outcome: { kind: "binary", value: true },
  }))
  return { context, runId, trace, outcomes, request: { context, versionId: "H1", trace, outcomes } }
}

function finalContext(caseIds: readonly string[]): FinalVerifierBindingContext {
  return FinalVerifierBindingContextSchema.parse({
    schema: "goppi.final_verifier_binding_context.v1" as const,
    data_role: "final" as const,
    study_id: "final-evidence-fixture",
    source_context_digest: digest("context"),
    project_config_digest: digest("project"),
    versions: (["H0", "H1", "H2"] as const).map((versionId) => ({
      version_id: versionId,
      config_digest: digest(`config-${versionId}`),
      harness_version:
        versionId === "H1"
          ? calculateHarnessManifestDigest(harnessManifest)
          : digest(`harness-${versionId}`),
      snapshot_digest: digest(`snapshot-${versionId}`),
    })),
    cases: caseIds.map((caseId) => ({
      case_id: caseId,
      verifier_id: `final-verifier-${caseId}`,
      verifier_digest: digest(`logic-${caseId}`),
      verifier_runtime_digest: digest(`runtime-${caseId}`),
      task_instruction_digest: calculateLocalVerifierInstructionDigest(
        `private instruction ${caseId}`,
      ),
      budget: { max_steps: 2, max_tokens: 100, max_cost_usd: 1, timeout_ms: 1_000 },
    })),
  })
}

function finalTrace(
  caseIds: readonly string[],
  runId: string,
  harnessVersion: string,
  projectConfigDigest: string,
) {
  return {
    schema: "goppi.eval_trace.v1" as const,
    resourceSpans: caseIds.map((caseId, index) => ({
      resource: {
        attributes: [
          stringAttribute("eval.case_id", caseId),
          stringAttribute("eval.run_id", runId),
          stringAttribute("eval.agent.version", harnessVersion),
          stringAttribute("eval.agent.manifest", JSON.stringify(harnessManifest)),
          stringAttribute("eval.config_hash", projectConfigDigest),
          stringAttribute("eval.split", "sealed_test"),
          stringAttribute("eval.variant_id", "H1"),
        ],
      },
      scopeSpans: [
        {
          spans: [
            {
              spanId: `span-${index}`,
              startTimeUnixNano: "1",
              endTimeUnixNano: "2",
              attributes: [
                stringAttribute("openinference.span.kind", "TOOL"),
                stringAttribute("eval.step.id", `step-${index}`),
              ],
            },
          ],
        },
      ],
    })),
  }
}

function stringAttribute(key: string, value: string) {
  return { key, value: { stringValue: value } }
}

function mutateTraceAttribute(
  trace: ReturnType<typeof finalTrace>,
  key: string,
  value: string,
  resourceIndex = 0,
) {
  return {
    ...trace,
    resourceSpans: trace.resourceSpans.map((resourceSpan, index) =>
      index === resourceIndex
        ? {
            ...resourceSpan,
            resource: {
              attributes: resourceSpan.resource.attributes.map((attribute) =>
                attribute.key === key ? stringAttribute(key, value) : attribute,
              ),
            },
          }
        : resourceSpan,
    ),
  }
}

function expectInvalid(input: unknown): void {
  let error: unknown
  try {
    bindFinalVerifierEvidence(input)
  } catch (cause) {
    error = cause
  }
  expect(error).toBeInstanceOf(TypeError)
  expect((error as Error).message).toBe("FINAL_VERIFIER_EVIDENCE_INVALID")
}

function expectProjectionInvalid(
  context: unknown,
  versionId: unknown,
  traceDigest: unknown,
  outcome: unknown,
): void {
  let error: unknown
  try {
    projectFinalVerifierEvidenceOutcome(context, versionId, traceDigest, outcome)
  } catch (cause) {
    error = cause
  }
  expect(error).toBeInstanceOf(TypeError)
  expect((error as Error).message).toBe("FINAL_VERIFIER_EVIDENCE_INVALID")
}
