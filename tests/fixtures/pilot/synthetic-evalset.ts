import { calculateLengthPrefixedSha256 } from "../../../src/content-addressing/length-prefixed-sha256.js"
import { calculateEvalsetDigest } from "../../../src/evalset/digests.js"

const PILOT_CASE_IDS = [
  "pilot-001",
  "pilot-002",
  "pilot-003",
  "pilot-004",
  "pilot-005",
  "pilot-006",
  "pilot-007",
  "pilot-008",
] as const

export function createSyntheticPilotEvalset() {
  const cases = PILOT_CASE_IDS.map((caseId) => ({
    case_id: caseId,
    family: "synthetic-phase-zero-replay",
    instruction: `Complete the public synthetic replay task ${caseId}.`,
    verifier: {
      verifier_id: "synthetic-replay-verifier-v1",
      verifier_digest: calculateLengthPrefixedSha256(["synthetic-verifier", caseId]),
      outcome: "binary" as const,
      deterministic: true as const,
    },
    budget: {
      max_steps: 12,
      max_tokens: 6_000,
      max_cost_usd: 2,
      timeout_ms: 30_000,
    },
    source: {
      kind: "synthetic" as const,
      reference: `synthetic-pilot/${caseId}`,
      content_digest: calculateLengthPrefixedSha256(["synthetic-source", caseId]),
    },
    content_digest: calculateLengthPrefixedSha256(["synthetic-case", caseId]),
  }))
  const evalset = {
    schema: "goppi.evalset.v1" as const,
    evalset_id: "synthetic-phase-zero-pilot-v1",
    created_at: "2026-08-27T00:00:00Z",
    purpose: "development" as const,
    classification: "synthetic_fixture" as const,
    reporting: { benchmark_claims: "prohibited" as const },
    split_policy: {
      schema: "goppi.split_policy.v1" as const,
      algorithm: "sha256_threshold_v1" as const,
      salt: "synthetic-phase-zero-pilot-v1",
      confirm_fraction: 0.5,
    },
    cases,
  }

  return { ...evalset, content_digest: calculateEvalsetDigest(evalset) }
}

export { PILOT_CASE_IDS }
