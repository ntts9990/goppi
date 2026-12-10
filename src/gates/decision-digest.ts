import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import type { AcceptanceDecisionPayload } from "./decision-contract.js"

const ACCEPTANCE_DECISION_DIGEST_DOMAIN = "goppi:acceptance-decision-digest:v1"

export function calculateAcceptanceDecisionDigest(decision: AcceptanceDecisionPayload): string {
  return calculateLengthPrefixedSha256([
    ACCEPTANCE_DECISION_DIGEST_DOMAIN,
    canonicalJson(toDigestPayload(decision)),
  ])
}

function toDigestPayload(decision: AcceptanceDecisionPayload): AcceptanceDecisionPayload {
  return {
    schema: decision.schema,
    patch_id: decision.patch_id,
    stage: decision.stage,
    classification: decision.classification,
    from_state: decision.from_state,
    next_state: decision.next_state,
    evidence_digest: decision.evidence_digest,
    claim_policy_digest: decision.claim_policy_digest,
    reason_codes: decision.reason_codes,
    human_review: decision.human_review,
    merge_authorized: decision.merge_authorized,
  }
}
