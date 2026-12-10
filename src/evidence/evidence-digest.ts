import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import type { EvidenceBundleV2Payload } from "./evidence-contract.js"

const EVIDENCE_V2_DIGEST_DOMAIN = "goppi:evidence-digest:v2"

export function calculateEvidenceBundleV2Digest(evidence: EvidenceBundleV2Payload): string {
  return calculateLengthPrefixedSha256([
    EVIDENCE_V2_DIGEST_DOMAIN,
    canonicalJson(toDigestPayload(evidence)),
  ])
}

function toDigestPayload(evidence: EvidenceBundleV2Payload): EvidenceBundleV2Payload {
  return {
    schema: evidence.schema,
    patch_id: evidence.patch_id,
    patch_manifest_digest: evidence.patch_manifest_digest,
    claim_policy_digest: evidence.claim_policy_digest,
    baseline: evidence.baseline,
    candidate: evidence.candidate,
    basis: evidence.basis,
    provenance: evidence.provenance,
    observations: evidence.observations,
    signals: evidence.signals,
    hard_failures: evidence.hard_failures,
    limitations: evidence.limitations,
  }
}
