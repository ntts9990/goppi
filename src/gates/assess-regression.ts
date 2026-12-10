import { ZodError, z } from "zod"

import { TraceReportStageSchema } from "../contracts/stage.js"
import { summarizeEvidence } from "./classify-evidence.js"
import { parseGateEvaluationRequest } from "./decision-contract.js"
import {
  GateEvaluationError,
  GateEvaluationErrorCode,
  InvalidRegressionLifecycleCause,
  UnsupportedGateStageCause,
} from "./errors.js"
import {
  type RegressionAssessment,
  type RegressionAssessmentKind,
  type RegressionReasonCode,
  sealRegressionAssessment,
} from "./regression-contract.js"

/** Assesses post-confirm evidence without changing or persisting durable state. */
export function assessRegression(input: unknown): RegressionAssessment {
  requireHeldOut(probeStage(input))
  const request = parseGateEvaluationRequest(input)
  requireConfirmed(request.current_state)
  const summary = summarizeEvidence(request.policy, request.evidence)
  const assessment = classifySummary(summary)

  return sealRegressionAssessment({
    schema: "goppi.regression_assessment.v1",
    patch_id: request.evidence.patch_id,
    stage: request.evidence.basis,
    assessment: assessment.kind,
    durable_state: "confirmed",
    evidence_digest: request.evidence.content_digest,
    claim_policy_digest: request.policy.content_digest,
    reason_codes: assessment.reason_codes,
    human_review: "required",
    merge_authorized: false,
    revert_authorized: false,
  })
}

const RegressionStageProbeSchema = z
  .object({ evidence: z.object({ basis: TraceReportStageSchema }).passthrough() })
  .passthrough()

function probeStage(input: unknown): z.output<typeof TraceReportStageSchema> {
  try {
    return RegressionStageProbeSchema.parse(input).evidence.basis
  } catch (error) {
    if (error instanceof ZodError) {
      throw new GateEvaluationError(
        GateEvaluationErrorCode.invalidInput,
        "regression assessment input failed stage validation",
        { cause: error },
      )
    }
    throw error
  }
}

type Summary = ReturnType<typeof summarizeEvidence>
type RegressionClassification = Readonly<{
  kind: RegressionAssessmentKind
  reason_codes: readonly RegressionReasonCode[]
}>

function classifySummary(summary: Summary): RegressionClassification {
  const reasons = regressionReasons(summary)
  if (summary.has_hard_failure || summary.has_disqualifying_failure) {
    return { kind: "revert_candidate", reason_codes: reasons }
  }
  if (
    summary.has_validity_failure ||
    summary.has_missing_required_claim ||
    summary.has_warning ||
    summary.has_not_measured
  ) {
    return { kind: "indeterminate", reason_codes: reasons }
  }
  return { kind: "stable", reason_codes: ["all_required_claims_passed"] }
}

function regressionReasons(summary: Summary): readonly RegressionReasonCode[] {
  const reasons: RegressionReasonCode[] = []
  if (summary.has_hard_failure) reasons.push("hard_failure")
  if (summary.has_disqualifying_failure) reasons.push("disqualifying_claim_failed")
  if (summary.has_validity_failure) reasons.push("validity_claim_failed")
  if (summary.has_missing_required_claim) reasons.push("missing_required_claim")
  if (summary.has_warning) reasons.push("claim_warn")
  if (summary.has_not_measured) reasons.push("claim_not_measured")
  return reasons
}

function requireHeldOut(stage: z.output<typeof TraceReportStageSchema>): void {
  if (stage === "held_out") {
    return
  }
  const cause = new UnsupportedGateStageCause(stage)
  throw new GateEvaluationError(GateEvaluationErrorCode.unsupportedStage, cause.message, {
    cause,
    context: { stage },
  })
}

function requireConfirmed(state: "proposed" | "screened" | "confirmed" | "rejected"): void {
  if (state === "confirmed") {
    return
  }
  const cause = new InvalidRegressionLifecycleCause(state)
  throw new GateEvaluationError(GateEvaluationErrorCode.invalidLifecycle, cause.message, {
    cause,
    context: { current_state: state, required_state: cause.required_state },
  })
}
