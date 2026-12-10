export const DIGEST_A = `sha256:${"a".repeat(64)}`
export const DIGEST_B = `sha256:${"b".repeat(64)}`
export const DIGEST_C = `sha256:${"c".repeat(64)}`

export function createEvalCase(caseId: string) {
  return {
    case_id: caseId,
    family: "synthetic-contract",
    instruction: `Complete synthetic task ${caseId}.`,
    verifier: {
      verifier_id: "synthetic-exit-code-v1",
      verifier_digest: DIGEST_A,
      outcome: "binary",
      deterministic: true,
    },
    budget: {
      max_steps: 20,
      max_tokens: 10_000,
      max_cost_usd: 5,
      timeout_ms: 60_000,
    },
    source: {
      kind: "synthetic",
      reference: `non-benchmark/${caseId}`,
      content_digest: DIGEST_B,
    },
    content_digest: DIGEST_C,
  }
}

export function createEvalset(caseIds: readonly string[] = CASE_IDS) {
  const evalset = {
    schema: "goppi.evalset.v1",
    evalset_id: "synthetic-contract-v1",
    created_at: "2026-08-26T09:00:00Z",
    purpose: "development",
    classification: "synthetic_fixture",
    reporting: { benchmark_claims: "prohibited" },
    split_policy: {
      schema: "goppi.split_policy.v1",
      algorithm: "sha256_threshold_v1",
      salt: "goppi-evalset-v1",
      confirm_fraction: 0.5,
    },
    cases: caseIds.map(createEvalCase),
  }
  return { ...evalset, content_digest: calculateEvalsetDigest(evalset) }
}

export const CASE_IDS = [
  "case-001",
  "case-002",
  "case-003",
  "case-004",
  "case-005",
  "case-006",
] as const

import { calculateEvalsetDigest } from "../../src/index.js"
