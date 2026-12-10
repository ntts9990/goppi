import { describe, expect, it } from "vitest"

import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import {
  ASSESSMENT_VERIFIER_STDIN_LIMIT_BYTES,
  AssessmentVerifierProtocolError,
  AssessmentVerifierRequestSchema,
  calculateAssessmentVerifierRequestDigest,
  createAssessmentVerifierRequest,
  encodeAssessmentVerifierRequest,
  inspectAssessmentVerifierRequest,
  parseAssessmentVerifierResponse,
} from "../../src/verifier/assessment-protocol.js"

const digest = (character: string) => `sha256:${character.repeat(64)}`

describe("neutral assessment verifier protocol", () => {
  it("binds exact assessment, case, slot, input, source, submission, verifier, and runtime identities", () => {
    const request = requestFixture("answer with a trailing newline\n")
    const encoded = encodeAssessmentVerifierRequest(request)

    expect(inspectAssessmentVerifierRequest(encoded)).toEqual(request)
    expect(inspectAssessmentVerifierRequest(encoded).task.assistant_output).toBe(
      "answer with a trailing newline\n",
    )
    expect(request.request_digest).toBe(calculateAssessmentVerifierRequestDigest(request))
    expect(encoded).not.toContain("same_batch")
    expect(encoded).not.toContain("trace_digest")
    expect(encoded).not.toContain("split_policy_digest")
    expect(encoded).not.toContain("assignment_digest")
    expect(encoded).not.toContain("evalset_digest")

    const trimmed = requestFixture("answer with a trailing newline")
    expect(trimmed.request_digest).not.toBe(request.request_digest)
  })

  it("preserves a legal 1 MiB answer through create, encode, and inspect", () => {
    const assistantOutput = "x".repeat(1_048_576)
    const request = requestFixture(assistantOutput)
    const encoded = encodeAssessmentVerifierRequest(request)

    expect(Buffer.byteLength(encoded, "utf8")).toBeGreaterThan(1_048_576)
    expect(Buffer.byteLength(encoded, "utf8")).toBeLessThanOrEqual(
      ASSESSMENT_VERIFIER_STDIN_LIMIT_BYTES,
    )
    expect(inspectAssessmentVerifierRequest(encoded).task.assistant_output).toBe(assistantOutput)
    expect(ASSESSMENT_VERIFIER_STDIN_LIMIT_BYTES).toBeLessThan(64 * 1024 * 1024)
  })

  it("uses the shared Unicode case identity while keeping slot topology strict", () => {
    const unicodeCaseId = "사례 α"
    const subject = createAssessmentVerifierRequest({
      ...requestPayload("answer"),
      case_id: unicodeCaseId,
      slot_id: unicodeCaseId,
    })
    expect(subject.case_id).toBe(unicodeCaseId)
    expect(subject.slot_id).toBe(unicodeCaseId)

    expect(() =>
      createAssessmentVerifierRequest({
        ...requestPayload("answer"),
        case_id: unicodeCaseId,
        slot_id: "different-case",
      }),
    ).toThrow(/subject slot ID must equal case ID/u)
    expect(() =>
      createAssessmentVerifierRequest({
        ...requestPayload("answer"),
        case_id: unicodeCaseId,
        slot_kind: "control",
        slot_id: unicodeCaseId,
      }),
    ).toThrow(/control slot ID must be a token/u)
    expect(
      createAssessmentVerifierRequest({
        ...requestPayload("answer"),
        case_id: unicodeCaseId,
        slot_kind: "control",
        slot_id: "control:known-true",
      }).slot_id,
    ).toBe("control:known-true")
  })

  it("calculates the self digest from the strict payload without including request_digest", () => {
    const request = requestFixture("answer")
    const { request_digest: _requestDigest, ...payload } = request

    expect(calculateAssessmentVerifierRequestDigest(payload)).toBe(request.request_digest)
    expect(() =>
      AssessmentVerifierRequestSchema.parse({ ...request, request_digest: digest("0") }),
    ).toThrow(/request digest does not match/u)
    expect(() =>
      calculateAssessmentVerifierRequestDigest({ ...payload, extra: true } as never),
    ).toThrow()
  })

  it("rejects extra, comparative, malformed, noncanonical, and oversized request input", () => {
    const request = requestFixture("answer")

    for (const extra of [
      { same_batch: true },
      { trace_digest: digest("0") },
      { split_policy_digest: digest("0") },
      { assignment_digest: digest("0") },
      { evalset_digest: digest("0") },
    ]) {
      expect(() => AssessmentVerifierRequestSchema.parse({ ...request, ...extra })).toThrow()
    }
    expect(() =>
      AssessmentVerifierRequestSchema.parse({
        ...request,
        case_source: { ...request.case_source, extra: true },
      }),
    ).toThrow()
    expect(() => inspectAssessmentVerifierRequest(JSON.stringify(request, null, 2))).toThrowError(
      AssessmentVerifierProtocolError,
    )
    expect(() => inspectAssessmentVerifierRequest(`${canonicalJson(request)}\n`)).toThrowError(
      AssessmentVerifierProtocolError,
    )
    expect(() => inspectAssessmentVerifierRequest("not JSON")).toThrow(SyntaxError)
    expect(() => requestFixture("x".repeat(1_048_577))).toThrow()
  })

  it.each([
    [{ kind: "binary", value: true } as const, "success", "pass"],
    [{ kind: "binary", value: false } as const, "verifier", "fail"],
  ])("parses binary outcome %j", (outcome, classification, verdict) => {
    const request = requestFixture("answer")

    expect(parseAssessmentVerifierResponse(responseFor(request, outcome), request)).toEqual({
      classification,
      verdict,
      outcome,
    })
  })

  it.each([
    { kind: "unknown", reason: "verifier cannot decide" } as const,
    { kind: "indeterminate", reason: "evidence conflicts" } as const,
  ])("parses $kind without converting it to binary", (outcome) => {
    const request = requestFixture("answer")

    expect(parseAssessmentVerifierResponse(responseFor(request, outcome), request)).toEqual({
      classification: "verifier",
      status: "unknown_outcome",
      outcome,
    })
  })

  it("accepts one strict JSON response with ordinary emitter whitespace", () => {
    const request = requestFixture("answer")
    const canonical = responseFor(request, { kind: "binary", value: true })
    const expected = {
      classification: "success",
      verdict: "pass",
      outcome: { kind: "binary", value: true },
    }

    expect(parseAssessmentVerifierResponse(canonical, request)).toEqual(expected)
    expect(parseAssessmentVerifierResponse(`${canonical}\n`, request)).toEqual(expected)
    expect(
      parseAssessmentVerifierResponse(
        JSON.stringify(responseObject(request, { kind: "binary", value: true })),
        request,
      ),
    ).toEqual(expected)
    expect(parseAssessmentVerifierResponse(`\n${canonical}\n\n`, request)).toEqual(expected)
    expect(
      parseAssessmentVerifierResponse(
        JSON.stringify(responseObject(request, { kind: "binary", value: true }), null, 2),
        request,
      ),
    ).toEqual(expected)
  })

  it("rejects wrong request and runtime echoes as identity mismatches", () => {
    const request = requestFixture("answer")
    const response = responseObject(request, { kind: "binary", value: true })

    expect(
      parseAssessmentVerifierResponse(
        canonicalJson({ ...response, request_digest: digest("0") }),
        request,
      ),
    ).toEqual({ classification: "verifier", status: "verifier_identity_mismatch" })
    expect(
      parseAssessmentVerifierResponse(
        canonicalJson({ ...response, verifier_runtime_digest: digest("1") }),
        request,
      ),
    ).toEqual({ classification: "verifier", status: "verifier_identity_mismatch" })
  })

  it("rejects scalar, extra-field, wrong-schema, malformed, multiple, and oversized responses", () => {
    const request = requestFixture("answer")
    const response = responseObject(request, { kind: "binary", value: true })
    const protocolError = { classification: "verifier", status: "verifier_protocol_error" }

    for (const stdout of [
      canonicalJson({ ...response, outcome: { kind: "scalar", value: 0.5 } }),
      canonicalJson({ ...response, extra: true }),
      canonicalJson({ ...response, schema: "goppi.verifier_response.v2" }),
      "not JSON",
      "",
      "\n",
      `${canonicalJson(response)}\n${canonicalJson(response)}`,
      "x".repeat(1_048_577),
    ]) {
      expect(parseAssessmentVerifierResponse(stdout, request)).toEqual(protocolError)
    }
  })
})

function requestFixture(assistantOutput: string) {
  return createAssessmentVerifierRequest(requestPayload(assistantOutput))
}

function requestPayload(assistantOutput: string) {
  return {
    schema: "goppi.assessment_verifier_request.v1" as const,
    assessment_id: "assessment-1",
    case_id: "case-1",
    slot_kind: "subject" as const,
    slot_id: "case-1",
    input_binding_digest: digest("a"),
    case_source: {
      kind: "reviewed_inventory" as const,
      inventory_id: "inventory-1",
      inventory_digest: digest("b"),
      private_closure_tag: digest("c"),
      review_receipt_tag: digest("d"),
    },
    submission_fingerprint: `hmac-sha256:${"e".repeat(64)}`,
    verifier: {
      verifier_id: "binary-answer-verifier",
      verifier_identity_digest: digest("f"),
      source_digest: digest("1"),
      profile_identity_digest: digest("2"),
      runtime_digest: digest("3"),
    },
    task: { assistant_output: assistantOutput },
    material: {
      instruction: "Return the exact requested answer.",
      private_material: "private expected material\n",
    },
  }
}

function responseFor(
  request: ReturnType<typeof requestFixture>,
  outcome:
    | { readonly kind: "binary"; readonly value: boolean }
    | { readonly kind: "unknown" | "indeterminate"; readonly reason: string },
) {
  return canonicalJson(responseObject(request, outcome))
}

function responseObject(
  request: ReturnType<typeof requestFixture>,
  outcome:
    | { readonly kind: "binary"; readonly value: boolean }
    | { readonly kind: "unknown" | "indeterminate"; readonly reason: string },
) {
  return {
    schema: "goppi.assessment_verifier_response.v1" as const,
    request_digest: request.request_digest,
    verifier_runtime_digest: request.verifier.runtime_digest,
    outcome,
  }
}
