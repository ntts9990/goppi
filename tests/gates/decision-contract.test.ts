import { describe, expect, it } from "vitest"
import { ZodError } from "zod"

import { assembleEvidence } from "../../src/evidence/assemble-evidence.js"
import { calculateEvidenceBundleV2Digest } from "../../src/evidence/evidence-digest.js"
import {
  calculateGateClaimPolicyDigest,
  type GateClaimRequirement,
  sealGateClaimPolicy,
} from "../../src/evidence/gate-claim-policy.js"
import type { EvidenceSignal } from "../../src/evidence/measurement.js"
import {
  AcceptanceDecisionSchema,
  parseAcceptanceDecision,
  parseGateEvaluationRequest,
  sealAcceptanceDecision,
} from "../../src/gates/decision-contract.js"
import { GateEvaluationError, UnsupportedGateStageCause } from "../../src/gates/errors.js"
import { createAssemblyInput, createPolicy } from "../evidence/fixtures.js"

const GOLDEN_DECISION_DIGEST =
  "sha256:d55fdc07174fb6f1b50df8607ea924d9fe21c66922e022db0e1bee4c86085bc1"

const malformedHeldOutPolicies = [
  ["empty", []],
  [
    "duplicate",
    [
      { claim_id: "same", effect: "validity" },
      { claim_id: "same", effect: "disqualifying" },
    ],
  ],
  [
    "oversized",
    Array.from({ length: 65 }, (_, index) => ({
      claim_id: `claim-${index}`,
      effect: "validity" as const,
    })),
  ],
] as const satisfies readonly (readonly [string, readonly GateClaimRequirement[]])[]

describe("gate evaluation request", () => {
  it("parses an exact policy, evidence bundle, and durable state", () => {
    // Given
    const request = createRequest()

    // When
    const parsed = parseGateEvaluationRequest(request)

    // Then
    expect(parsed).toEqual(request)
  })

  it("preserves a missing required claim for later classification", () => {
    // Given
    const input = createAssemblyInput()
    const evidence = assembleEvidence({
      ...input,
      signals: input.signals.filter((signal) => signal.claim_id === "non_regression"),
    })

    // When
    const parsed = parseGateEvaluationRequest({
      schema: "goppi.gate_evaluation_request.v1",
      policy: input.policy,
      evidence,
      current_state: "proposed",
    })

    // Then
    expect(parsed.evidence.signals).toHaveLength(1)
  })

  it.each(malformedHeldOutPolicies)(
    "wraps an %s stage policy failure with its Zod cause",
    (_label, heldOut) => {
      // Given
      const valid = createRequest()
      const payload = {
        schema: valid.policy.schema,
        required_claims: { ...valid.policy.required_claims, held_out: heldOut },
      }
      const policy = { ...payload, content_digest: calculateGateClaimPolicyDigest(payload) }

      // When
      const error = captureGateError(() => parseGateEvaluationRequest({ ...valid, policy }))

      // Then
      expect(error).toMatchObject({ code: "invalid_input" })
      const cause = error.cause
      expect(cause).toBeInstanceOf(ZodError)
      if (!(cause instanceof ZodError)) {
        throw new Error("gate error must retain its Zod cause")
      }
      expect(
        cause.issues.some(
          (issue) => issue.path.includes("required_claims") && issue.path.includes("held_out"),
        ),
      ).toBe(true)
      expect(cause.issues.some((issue) => issue.path.includes("content_digest"))).toBe(false)
    },
  )

  it("rejects a policy whose digest is not the one bound into evidence", () => {
    // Given
    const request = createRequest()
    const policy = sealGateClaimPolicy({
      schema: request.policy.schema,
      required_claims: {
        ...request.policy.required_claims,
        held_out: request.policy.required_claims.held_out.map((requirement) => ({
          ...requirement,
          effect: requirement.effect === "validity" ? "disqualifying" : "validity",
        })),
      },
    })

    // When
    const error = captureGateError(() => parseGateEvaluationRequest({ ...request, policy }))

    // Then
    expect(error).toMatchObject({
      code: "policy_digest_mismatch",
      context: {
        expected_digest: request.evidence.claim_policy_digest,
        actual_digest: policy.content_digest,
      },
    })
  })

  it.each([
    ["duplicate_claim", (signal: EvidenceSignal) => [signal, signal]],
    ["unexpected_claim", (signal: EvidenceSignal) => [{ ...signal, claim_id: "undeclared" }]],
  ])("returns %s for a structurally valid but invalid signal set", (code, mutate) => {
    // Given
    const request = createRequest()
    const first = request.evidence.signals[0]
    if (first === undefined) {
      throw new Error("fixture must contain evidence signals")
    }
    const payload = { ...request.evidence, signals: mutate(first) }
    const evidence = {
      ...payload,
      content_digest: calculateEvidenceBundleV2Digest(payload),
    }

    // When
    const error = captureGateError(() => parseGateEvaluationRequest({ ...request, evidence }))

    // Then
    expect(error).toMatchObject({ code })
  })

  it("returns unsupported_stage with preserved cause and context for sealed evidence", () => {
    // Given
    const request = createRequest()
    const sealed = { ...request, evidence: { ...request.evidence, basis: "sealed_test" } }

    // When
    const error = captureGateError(() => parseGateEvaluationRequest(sealed))

    // Then
    expect(error).toMatchObject({ code: "unsupported_stage", context: { stage: "sealed_test" } })
    expect(error.cause).toBeInstanceOf(UnsupportedGateStageCause)
    expect(error.cause).toMatchObject({ stage: "sealed_test" })
  })
})

describe("AcceptanceDecisionSchema", () => {
  it("seals the same payload to the same self-validating envelope", () => {
    // Given
    const payload = createDecisionPayload()

    // When
    const first = sealAcceptanceDecision(payload)
    const second = sealAcceptanceDecision({
      ...payload,
      reason_codes: [...payload.reason_codes].reverse(),
    })

    // Then
    expect(second).toEqual(first)
    expect(AcceptanceDecisionSchema.safeParse(first).success).toBe(true)
    expect(first.reason_codes).toEqual(["claim_warn", "stage_screened"])
    expect(first.content_digest).toBe(GOLDEN_DECISION_DIGEST)
  })

  it("requires human review and never authorizes merge", () => {
    // Given
    const payload = createDecisionPayload()

    // When
    const decision = sealAcceptanceDecision(payload)

    // Then
    expect(decision).toMatchObject({ human_review: "required", merge_authorized: false })
  })

  it.each([
    ["patch_id", "patch-other"],
    ["stage", "held_in"],
    ["classification", "rejected"],
    ["from_state", "screened"],
    ["next_state", "rejected"],
    ["evidence_digest", `sha256:${"c".repeat(64)}`],
    ["claim_policy_digest", `sha256:${"d".repeat(64)}`],
    ["reason_codes", ["hard_failure"]],
    ["human_review", "optional"],
    ["merge_authorized", true],
  ])("rejects %s tampering", (field, value) => {
    // Given
    const sealed = sealAcceptanceDecision(createDecisionPayload())

    // When
    const invoke = () => parseAcceptanceDecision({ ...sealed, [field]: value })

    // Then
    expect(invoke).toThrowError(GateEvaluationError)
  })

  it("wraps decision boundary failures with the original Zod cause", () => {
    // Given
    const invalid = { ...createDecisionPayload(), reason_codes: [] }

    // When
    const error = captureGateError(() => sealAcceptanceDecision(invalid))

    // Then
    expect(error).toMatchObject({ code: "invalid_input" })
    expect(error.cause).toBeInstanceOf(ZodError)
  })
})

function createRequest() {
  const input = createAssemblyInput()
  return {
    schema: "goppi.gate_evaluation_request.v1" as const,
    policy: createPolicy(),
    evidence: assembleEvidence(input),
    current_state: "proposed" as const,
  }
}

function createDecisionPayload() {
  return {
    schema: "goppi.acceptance_decision.v1" as const,
    patch_id: "patch-001",
    stage: "held_out" as const,
    classification: "screened" as const,
    from_state: "proposed" as const,
    next_state: "screened" as const,
    evidence_digest: `sha256:${"a".repeat(64)}`,
    claim_policy_digest: `sha256:${"b".repeat(64)}`,
    reason_codes: ["stage_screened", "claim_warn"] as const,
    human_review: "required" as const,
    merge_authorized: false as const,
  }
}

function captureGateError(invoke: () => unknown): GateEvaluationError {
  try {
    invoke()
  } catch (error) {
    if (error instanceof GateEvaluationError) {
      return error
    }
    throw error
  }
  throw new Error("expected gate evaluation to fail")
}
