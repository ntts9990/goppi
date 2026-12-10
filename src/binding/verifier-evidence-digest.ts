import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"

type VerifierEvidenceDigestInput = Readonly<{
  schema: string
  trace_digest: string
  evalset_digest: string
  split_policy_digest: string
  assignment_digest: string
  outcomes: readonly unknown[]
}>

export function calculateVerifierEvidenceDigest(bundle: VerifierEvidenceDigestInput): string {
  return calculateLengthPrefixedSha256([
    "goppi:verifier-evidence-digest:v1",
    canonicalJson({
      schema: bundle.schema,
      trace_digest: bundle.trace_digest,
      evalset_digest: bundle.evalset_digest,
      split_policy_digest: bundle.split_policy_digest,
      assignment_digest: bundle.assignment_digest,
      outcomes: bundle.outcomes,
    }),
  ])
}
