import { describe, expect, it } from "vitest"
import { sealGateClaimPolicy } from "../../src/evidence/gate-claim-policy.js"
import { assessRegression } from "../../src/gates/assess-regression.js"
import {
  GateEvaluationError,
  InvalidRegressionLifecycleCause,
  UnsupportedGateStageCause,
} from "../../src/gates/errors.js"
import {
  parseRegressionAssessment,
  RegressionAssessmentSchema,
  sealRegressionAssessment,
} from "../../src/gates/regression-contract.js"
import { calculateRegressionAssessmentDigest } from "../../src/gates/regression-digest.js"
import {
  captureGateError,
  createRegressionRequest,
  expectedRegressionAssessment,
  regressionEffects,
  regressionReads,
  resealRegressionEvidence,
} from "./regression-fixtures.js"

const GOLDEN_REGRESSION_DIGEST =
  "sha256:916c527294bdad9e60d21c41309c85a2d0f799f8e38c01221f6aef2fd1d075b8"

describe("assessRegression", () => {
  it.each(regressionEffects.flatMap((effect) => regressionReads.map((read) => ({ effect, read }))))(
    "assesses $effect/$read without changing confirmed state",
    ({ effect, read }) => {
      // Given
      const request = createRegressionRequest({ effect, read })

      // When
      const assessment = assessRegression(request)

      // Then
      expect(assessment).toMatchObject({
        assessment: expectedRegressionAssessment(effect, read),
        durable_state: "confirmed",
        human_review: "required",
        merge_authorized: false,
        revert_authorized: false,
      })
      expect(request.current_state).toBe("confirmed")
    },
  )

  it("seals deterministic stable evidence with a literal digest", () => {
    // Given
    const request = createRegressionRequest({ effect: "validity", read: "pass" })

    // When
    const first = assessRegression(request)
    const second = assessRegression(request)

    // Then
    expect(second).toEqual(first)
    expect(first).toMatchObject({
      assessment: "stable",
      reason_codes: ["all_required_claims_passed"],
    })
    expect(first.content_digest).toBe(GOLDEN_REGRESSION_DIGEST)
    expect(RegressionAssessmentSchema.safeParse(first).success).toBe(true)
  })

  it("gives hard failure precedence over otherwise passing evidence", () => {
    // Given
    const request = createRegressionRequest({
      effect: "validity",
      read: "pass",
      hardFailure: true,
    })

    // When
    const assessment = assessRegression(request)

    // Then
    expect(assessment).toMatchObject({
      assessment: "revert_candidate",
      durable_state: "confirmed",
      reason_codes: ["hard_failure"],
    })
  })

  it("sorts every applicable reason deterministically under revert precedence", () => {
    // Given
    const request = createRegressionRequest({
      effect: "validity",
      read: "warn",
      hardFailure: true,
    })

    // When
    const assessment = assessRegression(request)

    // Then
    expect(assessment).toMatchObject({
      assessment: "revert_candidate",
      reason_codes: ["hard_failure", "claim_warn"],
    })
  })

  it("returns indeterminate when a required claim is missing", () => {
    // Given
    const request = createRegressionRequest({
      effect: "validity",
      read: "pass",
      missingSelectedClaim: true,
    })

    // When
    const assessment = assessRegression(request)

    // Then
    expect(assessment).toMatchObject({
      assessment: "indeterminate",
      durable_state: "confirmed",
      reason_codes: ["missing_required_claim"],
    })
  })

  it.each(["same_batch", "held_in", "sealed_test"] as const)(
    "rejects %s through the typed unsupported-stage boundary",
    (stage) => {
      // Given
      const request = createRegressionRequest({ effect: "validity", read: "pass" })
      const invalid = { ...request, evidence: { ...request.evidence, basis: stage } }

      // When
      const error = captureGateError(() => assessRegression(invalid))

      // Then
      expect(error).toMatchObject({ code: "unsupported_stage", context: { stage } })
      expect(error.cause).toBeInstanceOf(UnsupportedGateStageCause)
    },
  )

  it.each([
    ["duplicate_claim", "duplicate"],
    ["unexpected_claim", "unexpected"],
  ] as const)("rejects %s evidence", (code, invalidity) => {
    // Given
    const request = createRegressionRequest({ effect: "validity", read: "pass" })
    const first = request.evidence.signals[0]
    if (first === undefined) {
      throw new Error("fixture must contain a signal")
    }
    const signals =
      invalidity === "duplicate" ? [first, first] : [{ ...first, claim_id: "unexpected" }]
    const evidence = resealRegressionEvidence({ ...request.evidence, signals })

    // When
    const error = captureGateError(() => assessRegression({ ...request, evidence }))

    // Then
    expect(error.code).toBe(code)
  })

  it("requires a digest-matched policy", () => {
    // Given
    const request = createRegressionRequest({ effect: "validity", read: "pass" })
    const policy = sealGateClaimPolicy({
      schema: request.policy.schema,
      required_claims: {
        ...request.policy.required_claims,
        held_out: [{ claim_id: "replacement", effect: "validity" }],
      },
    })

    // When
    const error = captureGateError(() => assessRegression({ ...request, policy }))

    // Then
    expect(error).toMatchObject({ code: "policy_digest_mismatch" })
  })

  it("requires the current durable state to be confirmed", () => {
    // Given
    const request = createRegressionRequest({ effect: "validity", read: "pass" })

    // When
    const error = captureGateError(() =>
      assessRegression({ ...request, current_state: "screened" }),
    )

    // Then
    expect(error).toMatchObject({
      code: "invalid_lifecycle",
      context: { current_state: "screened", required_state: "confirmed" },
    })
    expect(error.cause).toBeInstanceOf(InvalidRegressionLifecycleCause)
  })

  it.each([
    ["schema", "goppi.regression_assessment.v2"],
    ["patch_id", "other-patch"],
    ["stage", "held_in"],
    ["assessment", "indeterminate"],
    ["durable_state", "screened"],
    ["evidence_digest", `sha256:${"a".repeat(64)}`],
    ["claim_policy_digest", `sha256:${"b".repeat(64)}`],
    ["reason_codes", ["claim_warn"]],
    ["human_review", "optional"],
    ["merge_authorized", true],
    ["revert_authorized", true],
    ["content_digest", `sha256:${"c".repeat(64)}`],
  ] as const)("rejects %s tampering", (field, value) => {
    // Given
    const sealed = assessRegression(createRegressionRequest({ effect: "validity", read: "pass" }))

    // When
    const invoke = () => parseRegressionAssessment({ ...sealed, [field]: value })

    // Then
    expect(invoke).toThrowError(GateEvaluationError)
  })

  it("rejects contradictory assessment and reason semantics before sealing", () => {
    // Given
    const stable = assessRegression(createRegressionRequest({ effect: "validity", read: "pass" }))

    // When
    const invoke = () =>
      sealRegressionAssessment({
        schema: stable.schema,
        patch_id: stable.patch_id,
        stage: stable.stage,
        assessment: "stable",
        durable_state: stable.durable_state,
        evidence_digest: stable.evidence_digest,
        claim_policy_digest: stable.claim_policy_digest,
        reason_codes: ["hard_failure"],
        human_review: stable.human_review,
        merge_authorized: stable.merge_authorized,
        revert_authorized: stable.revert_authorized,
      })

    // Then
    expect(invoke).toThrowError(GateEvaluationError)
  })

  it("rejects a self-digested report with contradictory reason semantics", () => {
    // Given
    const stable = assessRegression(createRegressionRequest({ effect: "validity", read: "pass" }))
    const payload = {
      schema: stable.schema,
      patch_id: stable.patch_id,
      stage: stable.stage,
      assessment: "stable" as const,
      durable_state: stable.durable_state,
      evidence_digest: stable.evidence_digest,
      claim_policy_digest: stable.claim_policy_digest,
      reason_codes: ["hard_failure"] as const,
      human_review: stable.human_review,
      merge_authorized: stable.merge_authorized,
      revert_authorized: stable.revert_authorized,
    }
    const contradictory = {
      ...payload,
      content_digest: calculateRegressionAssessmentDigest(payload),
    }

    // When
    const invoke = () => parseRegressionAssessment(contradictory)

    // Then
    expect(invoke).toThrowError(GateEvaluationError)
  })
})
