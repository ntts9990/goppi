import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import type { RegressionAssessmentPayload } from "./regression-contract.js"

const REGRESSION_ASSESSMENT_DIGEST_DOMAIN = "goppi:regression-assessment-digest:v1"

export function calculateRegressionAssessmentDigest(
  assessment: RegressionAssessmentPayload,
): string {
  return calculateLengthPrefixedSha256([
    REGRESSION_ASSESSMENT_DIGEST_DOMAIN,
    canonicalJson(toDigestPayload(assessment)),
  ])
}

function toDigestPayload(assessment: RegressionAssessmentPayload): RegressionAssessmentPayload {
  return {
    schema: assessment.schema,
    patch_id: assessment.patch_id,
    stage: assessment.stage,
    assessment: assessment.assessment,
    durable_state: assessment.durable_state,
    evidence_digest: assessment.evidence_digest,
    claim_policy_digest: assessment.claim_policy_digest,
    reason_codes: assessment.reason_codes,
    human_review: assessment.human_review,
    merge_authorized: assessment.merge_authorized,
    revert_authorized: assessment.revert_authorized,
  }
}
