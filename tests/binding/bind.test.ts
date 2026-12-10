import { describe, expect, it } from "vitest"

import { VerifierEvidenceBundleSchema } from "../../src/binding/types.js"
import { calculateVerifierEvidenceDigest } from "../../src/binding/verifier-evidence-digest.js"
import {
  BindingFailureCode,
  bindVerifierOutcomes,
  ExternalVerifierOutcomeSchema,
} from "../../src/index.js"
import { expectBindingFailure } from "./assertions.js"
import { createBindingRequest } from "./fixtures.js"

type FixtureOutcome = ReturnType<typeof createBindingRequest>["outcomes"][number]

describe("bindVerifierOutcomes", () => {
  it("binds a determinate verifier result to the exact trace identity", () => {
    // Given
    const request = createBindingRequest()

    // When
    const evidence = bindVerifierOutcomes(request)

    // Then
    expect(evidence).toMatchObject({
      schema: "goppi.verifier_evidence.v1",
      outcomes: [
        {
          case_id: "case-001",
          run_id: "run-001",
          variant_id: "candidate",
          split: "held_in",
          outcome: { kind: "binary", value: true },
        },
      ],
    })
  })

  it.each([
    ["run", (outcome: FixtureOutcome) => ({ ...outcome, run_id: "other-run" })],
    [
      "variant",
      (outcome: FixtureOutcome) => ({
        ...outcome,
        variant_id: "baseline",
      }),
    ],
    [
      "config",
      (outcome: FixtureOutcome) => ({
        ...outcome,
        config_hash: `sha256:${"c".repeat(64)}`,
      }),
    ],
    [
      "agent version",
      (outcome: FixtureOutcome) => ({
        ...outcome,
        agent: { ...outcome.agent, version: `sha256:${"c".repeat(64)}` },
      }),
    ],
  ])("rejects a %s identity mismatch", (_label, change) => {
    // Given
    const request = createBindingRequest()
    const outcome = request.outcomes[0]
    if (outcome === undefined) {
      throw new Error("fixture must provide an outcome")
    }
    const invalid = { ...request, outcomes: [change(outcome)] }

    // When
    const invoke = () => bindVerifierOutcomes(invalid)

    // Then
    expectBindingFailure(invoke, BindingFailureCode.identityMismatch, false)
  })

  it("rejects a mismatched harness manifest", () => {
    // Given
    const request = createBindingRequest()
    const outcome = request.outcomes[0]
    if (outcome === undefined) {
      throw new Error("fixture must provide an outcome")
    }
    const invalid = {
      ...request,
      outcomes: [
        {
          ...outcome,
          agent: {
            ...outcome.agent,
            manifest: { ...outcome.agent.manifest, skills: `sha256:${"c".repeat(64)}` },
          },
        },
      ],
    }

    // When
    const invoke = () => bindVerifierOutcomes(invalid)

    // Then
    expectBindingFailure(invoke, BindingFailureCode.identityMismatch, false)
  })

  it("rejects duplicate, missing, and foreign verifier case results", () => {
    // Given
    const request = createBindingRequest()
    const outcome = request.outcomes[0]
    if (outcome === undefined) {
      throw new Error("fixture must provide an outcome")
    }
    const duplicate = { ...request, outcomes: [outcome, outcome] }
    const missing = { ...request, outcomes: [] }
    const foreign = { ...request, outcomes: [{ ...outcome, case_id: "case-404" }] }

    // When
    const duplicateInvoke = () => bindVerifierOutcomes(duplicate)
    const missingInvoke = () => bindVerifierOutcomes(missing)
    const foreignInvoke = () => bindVerifierOutcomes(foreign)

    // Then
    expectBindingFailure(duplicateInvoke, BindingFailureCode.duplicateOutcomeCase, false)
    expectBindingFailure(missingInvoke, BindingFailureCode.missingOutcomeCase, false)
    expectBindingFailure(foreignInvoke, BindingFailureCode.foreignOutcomeCase, false)
  })

  it("rejects a trace case that is absent from the evalset", () => {
    // Given
    const request = createBindingRequest()
    const resourceSpan = request.trace.resourceSpans[0]
    if (resourceSpan === undefined) {
      throw new Error("fixture must provide a trace resource span")
    }
    const foreignTrace = {
      ...request.trace,
      resourceSpans: [
        {
          ...resourceSpan,
          resource: {
            ...resourceSpan.resource,
            attributes: resourceSpan.resource.attributes.map((attribute) =>
              attribute.key === "eval.case_id"
                ? { ...attribute, value: { stringValue: "case-404" } }
                : attribute,
            ),
          },
        },
      ],
    }
    const invalid = { ...request, trace: foreignTrace }

    // When
    const invoke = () => bindVerifierOutcomes(invalid)

    // Then
    expectBindingFailure(invoke, BindingFailureCode.foreignTraceCase, false)
  })

  it("rejects a verifier identity that differs from the evalset case", () => {
    // Given
    const request = createBindingRequest()
    const outcome = request.outcomes[0]
    if (outcome === undefined) {
      throw new Error("fixture must provide an outcome")
    }
    const invalid = {
      ...request,
      outcomes: [
        { ...outcome, verifier: { ...outcome.verifier, verifier_id: "synthetic-other-v1" } },
      ],
    }

    // When
    const invoke = () => bindVerifierOutcomes(invalid)

    // Then
    expectBindingFailure(invoke, BindingFailureCode.verifierMismatch, false)
  })

  it("preserves unknown and indeterminate outcomes without inferring a result from the trace", () => {
    // Given
    const unknownRequest = createBindingRequest({
      outcomes: [{ kind: "unknown", reason: "no report" }],
    })
    const indeterminateRequest = createBindingRequest({
      outcomes: [{ kind: "indeterminate", reason: "verifier timed out" }],
    })

    // When
    const unknownEvidence = bindVerifierOutcomes(unknownRequest)
    const indeterminateEvidence = bindVerifierOutcomes(indeterminateRequest)

    // Then
    expect(unknownEvidence.outcomes[0]?.outcome).toEqual({ kind: "unknown", reason: "no report" })
    expect(indeterminateEvidence.outcomes[0]?.outcome).toEqual({
      kind: "indeterminate",
      reason: "verifier timed out",
    })
  })

  it("rejects a determinate outcome whose kind differs from the evalset verifier contract", () => {
    // Given
    const request = createBindingRequest({ outcomes: [{ kind: "scalar", value: 0.5 }] })

    // When
    const invoke = () => bindVerifierOutcomes(request)

    // Then
    expectBindingFailure(invoke, BindingFailureCode.outcomeKindMismatch, false)
  })

  /**
   * Review L1: a detail explains its routing reason, so it may stand only under a reason that
   * has a closed set, and only with a value from that set. The sealed disposition routes by the
   * same pair and would otherwise drop the detail a table still shows.
   */
  it.each([
    ["unknown", "agent_answer", "answer_path_not_allowed"],
    ["unknown", "agent_answer", "no_answer"],
    ["indeterminate", "agent_answer", "answer_byte_limit"],
    ["indeterminate", "verifier_infra", "companion_test_indeterminate"],
    ["unknown", "verifier_infra", "unrecognized_verifier_reason"],
  ] as const)("binds a %s %s outcome with detail %s", (kind, reason, detail) => {
    const evidence = bindVerifierOutcomes(
      createBindingRequest({ outcomes: [{ kind, reason, detail }] }),
    )

    expect(evidence.outcomes[0]?.outcome).toEqual({ kind, reason, detail })
    expect(VerifierEvidenceBundleSchema.parse(evidence)).toEqual(evidence)
  })

  it.each([
    ["a reason without a closed set", "infra", "no_answer"],
    ["a verifier's own reason", "cannot decide", "answer_malformed"],
    ["the other reason's set", "agent_answer", "companion_test_indeterminate"],
    ["the other reason's set", "verifier_infra", "answer_malformed"],
    ["a token outside the set", "agent_answer", "answer_too_long"],
  ])("refuses a detail under %s (%s: %s)", (_label, reason, detail) => {
    const request = createBindingRequest({ outcomes: [{ kind: "unknown", reason, detail }] })

    expectBindingFailure(() => bindVerifierOutcomes(request), BindingFailureCode.invalidInput, true)
    const [outcome] = request.outcomes
    expect(ExternalVerifierOutcomeSchema.safeParse(outcome).success).toBe(false)
  })

  it("keeps a bundle whose detail was edited to another reason's value from parsing", () => {
    const evidence = bindVerifierOutcomes(
      createBindingRequest({
        outcomes: [{ kind: "unknown", reason: "agent_answer", detail: "no_answer" }],
      }),
    )
    const [outcome] = evidence.outcomes
    if (outcome === undefined) throw new Error("expected an outcome")
    // Re-digested, so only the detail rule can refuse the edit; the unedited control parses.
    const withReason = (reason: string) => {
      const outcomes = [{ ...outcome, outcome: { ...outcome.outcome, reason } }]
      const unsealed = { ...evidence, outcomes }
      return { ...unsealed, content_digest: calculateVerifierEvidenceDigest(unsealed) }
    }

    expect(VerifierEvidenceBundleSchema.safeParse(withReason("agent_answer")).success).toBe(true)
    expect(VerifierEvidenceBundleSchema.safeParse(withReason("infra")).success).toBe(false)
  })
})
