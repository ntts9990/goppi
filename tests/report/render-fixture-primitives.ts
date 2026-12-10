import { assessBinaryMissingnessSensitivity } from "../../src/measurement/missingness-sensitivity.js"

export const DIGEST_A = `sha256:${"a".repeat(64)}`
export const DIGEST_B = `sha256:${"b".repeat(64)}`
export const DIGEST_C = `sha256:${"c".repeat(64)}`
export const RUN_ID = `sha256:${"d".repeat(64)}`

export function accounting(
  overrides: Partial<{
    unique_cases: number
    planned_primary_pairs: number
    primary_complete_pairs: number
    all_complete_pairs: number
    variant_attempts: number | null
    missing_units: Readonly<{
      total: number
      baseline: number
      candidate: number
      by_reason: Readonly<{
        infra: number
        verifier_infra: number
        exhausted_retries: number
        not_started: number
      }>
    }>
    endpoint_failures: Readonly<{
      total: number
      baseline: number
      candidate: number
      by_reason: Readonly<{ agent_timeout: number; agent_budget: number; agent_answer?: number }>
    }>
  }> = {},
) {
  return {
    unique_cases: 4,
    planned_primary_pairs: 4,
    primary_complete_pairs: 4,
    all_complete_pairs: 4,
    variant_attempts: 8,
    missing_units: {
      total: 0,
      baseline: 0,
      candidate: 0,
      by_reason: { infra: 0, verifier_infra: 0, exhausted_retries: 0, not_started: 0 },
    },
    endpoint_failures: {
      total: 0,
      baseline: 0,
      candidate: 0,
      by_reason: { agent_timeout: 0, agent_budget: 0 },
    },
    ...overrides,
  }
}

export function missingnessSensitivity(
  accountingValue: ReturnType<typeof accounting>,
  primaryMissing: Readonly<{ baseline: number; candidate: number }> = {
    baseline: accountingValue.missing_units.baseline,
    candidate: accountingValue.missing_units.candidate,
  },
) {
  const planned = accountingValue.planned_primary_pairs
  const complete = accountingValue.primary_complete_pairs
  const incomplete = planned - complete
  assertPrimaryMissingFixture(planned, complete, primaryMissing)
  const bothMissing = primaryMissing.baseline + primaryMissing.candidate - incomplete
  const baselineOnly = primaryMissing.baseline - bothMissing
  const candidateOnly = primaryMissing.candidate - bothMissing
  const observedFalse = { kind: "observed" as const, value: false }
  const missing = { kind: "missing" as const }
  return assessBinaryMissingnessSensitivity(
    [
      ...Array.from({ length: complete }, (_, index) => ({
        case_id: `complete-${index}`,
        baseline: observedFalse,
        candidate: observedFalse,
      })),
      ...Array.from({ length: bothMissing }, (_, index) => ({
        case_id: `both-missing-${index}`,
        baseline: missing,
        candidate: missing,
      })),
      ...Array.from({ length: baselineOnly }, (_, index) => ({
        case_id: `baseline-missing-${index}`,
        baseline: missing,
        candidate: observedFalse,
      })),
      ...Array.from({ length: candidateOnly }, (_, index) => ({
        case_id: `candidate-missing-${index}`,
        baseline: observedFalse,
        candidate: missing,
      })),
    ],
    {
      one_sided_alpha: 0.05,
      non_inferiority_margin: 0.1,
      maximum_arm_missing_rate_difference: 1,
    },
  )
}

function assertPrimaryMissingFixture(
  planned: number,
  complete: number,
  missing: Readonly<{ baseline: number; candidate: number }>,
): void {
  const values = [planned, complete, missing.baseline, missing.candidate]
  const incomplete = planned - complete
  if (
    values.some((value) => !Number.isInteger(value) || value < 0) ||
    complete > planned ||
    missing.baseline > planned ||
    missing.candidate > planned ||
    Math.max(missing.baseline, missing.candidate) > incomplete ||
    incomplete > missing.baseline + missing.candidate
  ) {
    throw new TypeError("report fixture primary missingness is incoherent")
  }
}
