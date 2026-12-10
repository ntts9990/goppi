import type { EvidenceSignal } from "../evidence/measurement.js"
import type { ConditionAudit } from "./condition-audit.js"
import type { ConfirmationReadinessResult } from "./confirmation-readiness.js"
import type { MeasurementOutput } from "./contracts.js"
import {
  assessBinaryMissingnessSensitivity,
  type MissingnessSensitivityResult,
} from "./missingness-sensitivity.js"
import type { PairedBinarySample } from "./paired.js"
import { recoverFailClosedAccounting } from "./provider-accounting-recovery.js"
import { claimsToSignals } from "./provider-claims.js"

export type ProviderAccounting = Readonly<{
  unique_cases: number
  planned_primary_pairs: number
  primary_complete_pairs: number
  all_complete_pairs: number
  variant_attempts: number | null
  missing_units: PairedBinarySample["missing_units"]
  endpoint_failures: PairedBinarySample["endpoint_failures"]
}>

export type FailClosedAccounting = Readonly<{
  runs_per_task: number
  accounting: ProviderAccounting
}>

export type StableMeasurementProviderResult = Readonly<{
  measurement: MeasurementOutput
  signals: readonly EvidenceSignal[]
  observations: Readonly<{
    tasks: number
    runs_per_task: number
    paired: number
    missing: number
  }>
  accounting: ProviderAccounting
  missingness_sensitivity: MissingnessSensitivityResult
  confirmation_readiness: ConfirmationReadinessResult
  limitations: readonly string[]
}>

export type ProviderResultFacts = Readonly<{
  runs_per_task: number
  accounting: ProviderAccounting
  missingness_sensitivity: MissingnessSensitivityResult
  confirmation_readiness: ConfirmationReadinessResult
  reliability_signal?: EvidenceSignal
}>

export function buildProviderResult(
  measurement: MeasurementOutput,
  facts: ProviderResultFacts,
): StableMeasurementProviderResult {
  const limitations = [...new Set(measurement.claims.flatMap((claim) => claim.limitations))].sort()
  const stableSignals = claimsToSignals(measurement)
  const reliabilitySignal = facts.reliability_signal
  return {
    measurement,
    signals:
      reliabilitySignal === undefined
        ? stableSignals
        : stableSignals.map((signal) =>
            signal.claim_id === "evaluation_reliability" ? reliabilitySignal : signal,
          ),
    observations: {
      tasks: facts.accounting.unique_cases,
      runs_per_task: facts.runs_per_task,
      paired: facts.accounting.primary_complete_pairs,
      missing: facts.accounting.planned_primary_pairs - facts.accounting.primary_complete_pairs,
    },
    accounting: facts.accounting,
    missingness_sensitivity: facts.missingness_sensitivity,
    confirmation_readiness: facts.confirmation_readiness,
    limitations,
  }
}

export function accountingFromSample(sample: PairedBinarySample): ProviderAccounting {
  return {
    unique_cases: sample.unique_cases,
    planned_primary_pairs: sample.planned_primary_pairs,
    primary_complete_pairs: sample.primary_complete_pairs,
    all_complete_pairs: sample.all_complete_pairs,
    variant_attempts: sample.variant_runs,
    missing_units: sample.missing_units,
    endpoint_failures: sample.endpoint_failures,
  }
}

export function failClosedAccounting(
  request: unknown,
  expectedCaseIds: readonly string[],
  _audit: ConditionAudit,
): FailClosedAccounting {
  const recovered = recoverFailClosedAccounting(request, expectedCaseIds)
  if (recovered !== undefined) return recovered
  // A condition audit checks whether paired observations match conditions; it cannot establish
  // a scored outcome or the number of attempted units when the observation request is invalid.
  const missingPairs = expectedCaseIds.length
  return {
    runs_per_task: 1,
    accounting: {
      unique_cases: expectedCaseIds.length,
      planned_primary_pairs: missingPairs,
      primary_complete_pairs: 0,
      all_complete_pairs: 0,
      variant_attempts: null,
      missing_units: {
        total: missingPairs * 2,
        baseline: missingPairs,
        candidate: missingPairs,
        by_reason: {
          infra: missingPairs * 2,
          verifier_infra: 0,
          exhausted_retries: 0,
          not_started: 0,
        },
      },
      endpoint_failures: {
        total: 0,
        baseline: 0,
        candidate: 0,
        by_reason: { agent_timeout: 0, agent_budget: 0 },
      },
    },
  }
}

export function failClosedMissingness(
  caseIds: readonly string[],
  policy: Readonly<{ alpha: number; non_inferiority_margin: number }> = {
    alpha: 0.05,
    non_inferiority_margin: 0.15,
  },
): MissingnessSensitivityResult {
  return assessBinaryMissingnessSensitivity(
    caseIds.map((caseId) => ({
      case_id: caseId,
      baseline: { kind: "missing" },
      candidate: { kind: "missing" },
    })),
    {
      one_sided_alpha: policy.alpha,
      non_inferiority_margin: policy.non_inferiority_margin,
      maximum_arm_missing_rate_difference: 0,
    },
  )
}
