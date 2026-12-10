import { describe, expect, it } from "vitest"

import {
  BindingFailureCode,
  bindVerifierOutcomes,
  calculateEvalsetDigest,
  calculateVerifierEvidenceDigest,
  VerifierEvidenceBundleSchema,
} from "../../src/index.js"
import { DIGEST_C } from "../contracts/fixtures.js"
import { captureBindingError, expectBindingFailure } from "./assertions.js"
import { createBindingRequest } from "./fixtures.js"

describe("verifier evidence provenance", () => {
  it("wraps malformed input and receipt failures without masking binding failure codes", () => {
    // Given
    const request = createBindingRequest()
    const malformed = captureBindingError(() => bindVerifierOutcomes({}))
    const receiptFailure = captureBindingError(() =>
      bindVerifierOutcomes({
        ...request,
        receipt: { ...request.receipt, assignment_digest: DIGEST_C },
      }),
    )
    const provenanceFailure = captureBindingError(() =>
      bindVerifierOutcomes({
        ...request,
        outcomes: [{ ...firstOutcome(request), trace_digest: DIGEST_C }],
      }),
    )

    // When
    const codes = [malformed.code, receiptFailure.code, provenanceFailure.code]

    // Then
    expect(codes).toEqual([
      BindingFailureCode.invalidInput,
      BindingFailureCode.invalidPartitionReceipt,
      BindingFailureCode.provenanceMismatch,
    ])
    expect(malformed.cause).toBeDefined()
    expect(receiptFailure.cause).toBeDefined()
    expect(provenanceFailure.cause).toBeUndefined()
  })

  it("requires a partition receipt before binding any verifier result", () => {
    // Given
    const request = createBindingRequest()
    const { receipt: _receipt, ...withoutReceipt } = request

    // When
    const invoke = () => bindVerifierOutcomes(withoutReceipt)

    // Then
    expectBindingFailure(invoke, BindingFailureCode.invalidPartitionReceipt, true)
  })

  it("emits verified provenance and a digest over canonical evidence contents", () => {
    // Given
    const request = createBindingRequest()
    const outcome = firstOutcome(request)

    // When
    const evidence = bindVerifierOutcomes(request)

    // Then
    expect(evidence).toMatchObject({
      trace_digest: outcome.trace_digest,
      evalset_digest: request.receipt.evalset_digest,
      split_policy_digest: request.receipt.split_policy_digest,
      assignment_digest: request.receipt.assignment_digest,
    })
    expect(evidence.content_digest).toBe(calculateVerifierEvidenceDigest(evidence))
  })

  it("rejects evidence whose declared content digest is not self-consistent", () => {
    // Given
    const evidence = bindVerifierOutcomes(createBindingRequest())
    const tampered = { ...evidence, content_digest: DIGEST_C }

    // When
    const result = VerifierEvidenceBundleSchema.safeParse(tampered)

    // Then
    expect(result.success).toBe(false)
  })

  it("rejects duplicate standalone evidence outcomes after content digest recomputation", () => {
    // Given
    const evidence = bindVerifierOutcomes(createBindingRequest())
    const outcome = firstEvidenceOutcome(evidence)
    const outcomes = [outcome, outcome]
    const tampered = {
      ...evidence,
      outcomes,
      content_digest: calculateVerifierEvidenceDigest({ ...evidence, outcomes }),
    }

    // When
    const result = VerifierEvidenceBundleSchema.safeParse(tampered)

    // Then
    expect(result.success).toBe(false)
  })

  it.each([
    [
      "trace",
      (outcome: ReturnType<typeof firstEvidenceOutcome>) => ({
        ...outcome,
        trace_digest: DIGEST_C,
      }),
    ],
    [
      "evalset",
      (outcome: ReturnType<typeof firstEvidenceOutcome>) => ({
        ...outcome,
        evalset_digest: DIGEST_C,
      }),
    ],
    [
      "split policy",
      (outcome: ReturnType<typeof firstEvidenceOutcome>) => ({
        ...outcome,
        split_policy_digest: DIGEST_C,
      }),
    ],
    [
      "assignment",
      (outcome: ReturnType<typeof firstEvidenceOutcome>) => ({
        ...outcome,
        assignment_digest: DIGEST_C,
      }),
    ],
  ])("rejects a nested %s digest mismatch after content digest recomputation", (_label, change) => {
    // Given
    const evidence = bindVerifierOutcomes(createBindingRequest())
    const outcomes = [change(firstEvidenceOutcome(evidence))]
    const tampered = {
      ...evidence,
      outcomes,
      content_digest: calculateVerifierEvidenceDigest({ ...evidence, outcomes }),
    }

    // When
    const result = VerifierEvidenceBundleSchema.safeParse(tampered)

    // Then
    expect(result.success).toBe(false)
  })

  it.each([
    [
      "trace",
      (outcome: ReturnType<typeof firstOutcome>) => ({ ...outcome, trace_digest: DIGEST_C }),
    ],
    [
      "evalset",
      (outcome: ReturnType<typeof firstOutcome>) => ({ ...outcome, evalset_digest: DIGEST_C }),
    ],
    [
      "split policy",
      (outcome: ReturnType<typeof firstOutcome>) => ({
        ...outcome,
        split_policy_digest: DIGEST_C,
      }),
    ],
    [
      "assignment",
      (outcome: ReturnType<typeof firstOutcome>) => ({ ...outcome, assignment_digest: DIGEST_C }),
    ],
  ])("rejects a %s provenance digest mismatch", (_label, change) => {
    // Given
    const request = createBindingRequest()
    const invalid = { ...request, outcomes: [change(firstOutcome(request))] }

    // When
    const invoke = () => bindVerifierOutcomes(invalid)

    // Then
    expectBindingFailure(invoke, BindingFailureCode.provenanceMismatch, false)
  })

  it("rejects an altered evalset and a mismatched partition receipt", () => {
    // Given
    const request = createBindingRequest()
    const reversedCases = [...request.evalset.cases].reverse()
    const changedEvalset = {
      ...request.evalset,
      cases: reversedCases,
      content_digest: calculateEvalsetDigest({ ...request.evalset, cases: reversedCases }),
    }
    const alteredEvalset = { ...request, evalset: changedEvalset }
    const alteredReceipt = {
      ...request,
      receipt: { ...request.receipt, assignment_digest: DIGEST_C },
    }

    // When
    const evalsetFailure = captureBindingError(() => bindVerifierOutcomes(alteredEvalset))
    const receiptFailure = captureBindingError(() => bindVerifierOutcomes(alteredReceipt))

    // Then
    expect(evalsetFailure.code).toBe(BindingFailureCode.invalidPartitionReceipt)
    expect(receiptFailure.code).toBe(BindingFailureCode.invalidPartitionReceipt)
  })

  it("rejects a trace changed after the verifier outcome was emitted", () => {
    // Given
    const request = createBindingRequest()
    const resourceSpan = request.trace.resourceSpans[0]
    if (resourceSpan === undefined) {
      throw new Error("fixture must provide a trace resource span")
    }
    const changedTrace = {
      ...request.trace,
      resourceSpans: [
        {
          ...resourceSpan,
          scopeSpans: resourceSpan.scopeSpans.map((scopeSpan) => ({
            ...scopeSpan,
            spans: scopeSpan.spans.map((span) => ({ ...span, spanId: "span-after-verifier" })),
          })),
        },
      ],
    }
    const invalid = { ...request, trace: changedTrace }

    // When
    const invoke = () => bindVerifierOutcomes(invalid)

    // Then
    expectBindingFailure(invoke, BindingFailureCode.provenanceMismatch, false)
  })

  it("rejects explore-to-confirm and confirm-to-explore relabels plus sealed development tests", () => {
    // Given
    const relabeled = createBindingRequest({
      stages: new Map([["case-001", "held_out"]]),
    })
    const partition = createBindingRequest()
    const confirmCaseId = partition.receipt.confirm_case_ids[0]
    if (confirmCaseId === undefined) {
      throw new Error("fixture must provide a confirm case")
    }
    const inverseRelabeled = createBindingRequest({
      caseIds: [confirmCaseId],
      stages: new Map([[confirmCaseId, "held_in"]]),
    })
    const sealed = createBindingRequest({
      stages: new Map([["case-001", "sealed_test"]]),
    })

    // When
    const relabelInvoke = () => bindVerifierOutcomes(relabeled)
    const inverseRelabelInvoke = () => bindVerifierOutcomes(inverseRelabeled)
    const sealedInvoke = () => bindVerifierOutcomes(sealed)

    // Then
    expectBindingFailure(relabelInvoke, BindingFailureCode.partitionMismatch, false)
    expectBindingFailure(inverseRelabelInvoke, BindingFailureCode.partitionMismatch, false)
    expectBindingFailure(sealedInvoke, BindingFailureCode.sealedTestUnavailable, false)
  })

  it("orders multi-case output by evalset order and rejects incomplete outcome batches", () => {
    // Given
    const request = createBindingRequest({ caseIds: ["case-001", "case-002"] })
    const first = request.outcomes[0]
    const second = request.outcomes[1]
    if (first === undefined || second === undefined) {
      throw new Error("fixture must provide two outcomes")
    }
    const permuted = { ...request, outcomes: [second, first] }
    const incomplete = { ...request, outcomes: [first] }

    // When
    const evidence = bindVerifierOutcomes(permuted)
    const incompleteInvoke = () => bindVerifierOutcomes(incomplete)

    // Then
    expect(evidence.outcomes.map((outcome) => outcome.case_id)).toEqual(["case-001", "case-002"])
    expectBindingFailure(incompleteInvoke, BindingFailureCode.missingOutcomeCase, false)
  })
})

function firstOutcome(request: ReturnType<typeof createBindingRequest>) {
  const outcome = request.outcomes[0]
  if (outcome === undefined) {
    throw new Error("fixture must provide an outcome")
  }
  return outcome
}

function firstEvidenceOutcome(evidence: ReturnType<typeof bindVerifierOutcomes>) {
  const outcome = evidence.outcomes[0]
  if (outcome === undefined) {
    throw new Error("evidence must provide an outcome")
  }
  return outcome
}
