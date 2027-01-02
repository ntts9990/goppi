import { describe, expect, it } from "vitest"
import { classifyEvidence } from "../../src/gates/classify-evidence.js"
import { AcceptanceDecisionSchema } from "../../src/gates/decision-contract.js"
import { GateEvaluationError, InvalidGateLifecycleCause } from "../../src/gates/errors.js"
import { evaluateAcceptance } from "../../src/gates/evaluate-acceptance.js"
import {
  acceptanceScenarios,
  captureGateError,
  createAcceptanceRequest,
  expectedAcceptanceDecision,
  expectedAcceptanceReasons,
  resealAcceptanceEvidence,
} from "./acceptance-fixtures.js"

describe("evaluateAcceptance", () => {
  it("keeps every native classification equal through the narrow internal read", () => {
    for (const scenario of acceptanceScenarios) {
      const request = createAcceptanceRequest(scenario)
      expect(
        classifyEvidence(request.policy, {
          basis: request.evidence.basis,
          signals: request.evidence.signals,
          hard_failures: request.evidence.hard_failures,
        }),
      ).toEqual(classifyEvidence(request.policy, request.evidence))
    }
  })
  it.each(acceptanceScenarios)(
    "classifies $stage $effect/$read with hard=$hardFailure from $state",
    ({ stage, effect, read, hardFailure, state }) => {
      // Given
      const request = createAcceptanceRequest({ stage, effect, read, hardFailure, state })

      // When
      const decision = evaluateAcceptance(request)

      // Then
      const expected = expectedAcceptanceDecision({ stage, effect, read, hardFailure, state })
      expect(decision).toMatchObject(expected)
      expect(decision.reason_codes).toEqual(
        expectedAcceptanceReasons({
          stage,
          effect,
          read,
          hardFailure,
          state,
        }),
      )
      expect(decision.human_review).toBe("required")
      expect(decision.merge_authorized).toBe(false)
      expect(AcceptanceDecisionSchema.safeParse(decision).success).toBe(true)
    },
  )

  it("returns a sealed confirmed decision for screened held-out all-pass evidence", () => {
    // Given
    const request = createAcceptanceRequest({
      stage: "held_out",
      effect: "validity",
      read: "pass",
      hardFailure: false,
      state: "screened",
    })
    const before = structuredClone(request)

    // When
    const decision = evaluateAcceptance(request)

    // Then
    expect(decision).toMatchObject({
      classification: "confirmed",
      from_state: "screened",
      next_state: "confirmed",
      reason_codes: ["stage_confirmed"],
      human_review: "required",
      merge_authorized: false,
    })
    expect(decision.patch_id).toBe(request.evidence.patch_id)
    expect(decision.evidence_digest).toBe(request.evidence.content_digest)
    expect(decision.claim_policy_digest).toBe(request.policy.content_digest)
    expect(evaluateAcceptance(request)).toEqual(decision)
    expect(request).toEqual(before)
  })

  it("orders hard failure before all applicable measurement reasons", () => {
    // Given
    const request = createAcceptanceRequest({
      stage: "held_out",
      effect: "validity",
      read: "warn",
      hardFailure: true,
      state: "screened",
    })

    // When
    const decision = evaluateAcceptance(request)

    // Then
    expect(decision).toMatchObject({
      classification: "rejected",
      next_state: "rejected",
      reason_codes: ["hard_failure", "claim_warn"],
    })
  })

  it("preserves proposed when held-out confirmation is lifecycle-ineligible", () => {
    // Given
    const request = createAcceptanceRequest({
      stage: "held_out",
      effect: "disqualifying",
      read: "pass",
      hardFailure: false,
      state: "proposed",
    })

    // When
    const decision = evaluateAcceptance(request)

    // Then
    expect(decision).toMatchObject({
      classification: "indeterminate",
      from_state: "proposed",
      next_state: "proposed",
      reason_codes: ["lifecycle_ineligible"],
    })
  })

  it.each([
    ["confirmed", false, "confirmed", ["stage_confirmed"]],
    ["confirmed", true, "rejected", ["hard_failure"]],
    ["rejected", false, "confirmed", ["stage_confirmed"]],
    ["rejected", true, "rejected", ["hard_failure"]],
  ] as const)(
    "returns invalid_lifecycle from %s with hard=%s",
    (state, hardFailure, classification, reasonCodes) => {
      // Given
      const request = createAcceptanceRequest({
        stage: "held_out",
        effect: "validity",
        read: "pass",
        hardFailure,
        state,
      })

      // When
      const error = captureGateError(() => evaluateAcceptance(request))

      // Then
      expect(error).toMatchObject({
        code: "invalid_lifecycle",
        context: {
          current_state: state,
          attempted_classification: classification,
          reason_codes: reasonCodes,
        },
      })
      expect(error.cause).toBeInstanceOf(InvalidGateLifecycleCause)
      expect(error.cause).toMatchObject({
        current_state: state,
        attempted_classification: classification,
        reason_codes: reasonCodes,
      })
    },
  )

  it("returns indeterminate when a required claim is missing", () => {
    // Given
    const request = createAcceptanceRequest({
      stage: "held_in",
      effect: "validity",
      read: "pass",
      hardFailure: false,
      state: "proposed",
      missingSelectedClaim: true,
    })

    // When
    const decision = evaluateAcceptance(request)

    // Then
    expect(decision).toMatchObject({
      classification: "indeterminate",
      from_state: "proposed",
      next_state: "proposed",
      reason_codes: ["missing_required_claim"],
    })
  })

  it.each([
    ["duplicate_claim", "duplicate"],
    ["unexpected_claim", "unexpected"],
  ] as const)("keeps %s as a typed request error", (code, invalidity) => {
    // Given
    const request = createAcceptanceRequest({
      stage: "same_batch",
      effect: "validity",
      read: "pass",
      hardFailure: false,
      state: "proposed",
    })
    const first = request.evidence.signals[0]
    if (first === undefined) {
      throw new Error("fixture must contain a signal")
    }
    const signals =
      invalidity === "duplicate" ? [first, first] : [{ ...first, claim_id: "unexpected-claim" }]
    const evidence = resealAcceptanceEvidence({ ...request.evidence, signals })

    // When
    const invoke = () => evaluateAcceptance({ ...request, evidence })

    // Then
    expect(invoke).toThrowError(GateEvaluationError)
    try {
      invoke()
    } catch (error) {
      if (!(error instanceof GateEvaluationError)) {
        throw error
      }
      expect(error.code).toBe(code)
    }
  })
})
