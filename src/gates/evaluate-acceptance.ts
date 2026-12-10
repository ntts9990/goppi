import { projectLifecycle } from "../lifecycle/project.js"
import { classifyEvidence } from "./classify-evidence.js"
import {
  type AcceptanceDecision,
  parseGateEvaluationRequest,
  sealAcceptanceDecision,
} from "./decision-contract.js"
import {
  GateEvaluationError,
  GateEvaluationErrorCode,
  InvalidGateLifecycleCause,
} from "./errors.js"

/** Evaluates one immutable request without persisting or mutating patch state. */
export function evaluateAcceptance(input: unknown): AcceptanceDecision {
  const request = parseGateEvaluationRequest(input)
  const result = classifyEvidence(request.policy, request.evidence)
  const projection = projectLifecycle(request.current_state, result.classification)

  if (!projection.ok) {
    if (
      request.current_state === "proposed" &&
      request.evidence.basis === "held_out" &&
      result.classification === "confirmed"
    ) {
      return sealAcceptanceDecision({
        schema: "goppi.acceptance_decision.v1",
        patch_id: request.evidence.patch_id,
        stage: request.evidence.basis,
        classification: "indeterminate",
        from_state: request.current_state,
        next_state: request.current_state,
        evidence_digest: request.evidence.content_digest,
        claim_policy_digest: request.policy.content_digest,
        reason_codes: ["lifecycle_ineligible"],
        human_review: "required",
        merge_authorized: false,
      })
    }
    const cause = new InvalidGateLifecycleCause(
      request.current_state,
      result.classification,
      result.reason_codes,
    )
    throw new GateEvaluationError(GateEvaluationErrorCode.invalidLifecycle, cause.message, {
      cause,
      context: {
        current_state: cause.current_state,
        attempted_classification: cause.attempted_classification,
        reason_codes: cause.reason_codes,
      },
    })
  }

  return sealAcceptanceDecision({
    schema: "goppi.acceptance_decision.v1",
    patch_id: request.evidence.patch_id,
    stage: request.evidence.basis,
    classification: result.classification,
    from_state: request.current_state,
    next_state: projection.state,
    evidence_digest: request.evidence.content_digest,
    claim_policy_digest: request.policy.content_digest,
    reason_codes: result.reason_codes,
    human_review: "required",
    merge_authorized: false,
  })
}
