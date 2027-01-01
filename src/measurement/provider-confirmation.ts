import {
  type ConfirmationEvidenceBundle,
  ConfirmationEvidenceBundleSchema,
} from "./confirmation-evidence.js"
import {
  assessConfirmationReadiness,
  type ConfirmationReadinessEvidence,
  type ConfirmationReadinessReason,
  type ConfirmationReadinessResult,
} from "./confirmation-readiness.js"
import type { PairedBinarySample } from "./paired.js"

type StableConfirmationPolicy =
  | Readonly<{ readonly mode: "disabled" }>
  | Readonly<{
      readonly mode: "enabled"
      readonly human_approved_non_inferiority_margin: number
      readonly gate_policy_digest: string
      readonly baseline_pilot_digest: string
      readonly calibration_bundle_digests: readonly string[]
      readonly missingness: Readonly<{
        readonly active: true
        readonly maximum_arm_missing_rate_difference: number
      }>
    }>

type ConfirmationAssessmentInput = Readonly<{
  policy: StableConfirmationPolicy
  fixed_alpha: number
  sample: PairedBinarySample
  evidence: unknown
}>

export function assessProviderConfirmation(
  input: ConfirmationAssessmentInput,
): ConfirmationReadinessResult {
  if (input.policy.mode === "disabled") {
    return assessConfirmationReadiness(fallbackEvidence(input), { enabled: false })
  }

  const parsed = ConfirmationEvidenceBundleSchema.safeParse(input.evidence)
  if (!parsed.success) {
    const assessment = assessConfirmationReadiness(fallbackEvidence(input), { enabled: true })
    return withReason(assessment, "confirmation_evidence_invalid")
  }

  const assessment = assessConfirmationReadiness(toReadinessEvidence(input, parsed.data), {
    enabled: true,
  })
  const policyBoundAssessment = evidenceMatchesPolicy(input.policy, parsed.data)
    ? assessment
    : withReason(assessment, "confirmation_evidence_policy_mismatch")
  return withReason(policyBoundAssessment, "confirmation_evidence_untrusted")
}

function toReadinessEvidence(
  input: ConfirmationAssessmentInput,
  bundle: ConfirmationEvidenceBundle,
): ConfirmationReadinessEvidence {
  return {
    inference_unit: "primary_repeat",
    planned_unique_held_out_cases: input.sample.planned_primary_pairs,
    observed_unique_held_out_cases: input.sample.primary_complete_pairs,
    human_approved_non_inferiority_margin:
      input.policy.mode === "enabled" ? input.policy.human_approved_non_inferiority_margin : null,
    estimated_discordance: bundle.estimated_discordance,
    baseline_pilot_artifact_digest: bundle.baseline_pilot_digest,
    calibration: {
      alpha: bundle.calibration.alpha,
      maximum_type_i_error: bundle.calibration.maximum_type_i_error,
    },
    pseudo_aa: { upper_false_positive_rate: bundle.pseudo_aa.upper_false_positive_rate },
    true_aa_cycles: bundle.true_aa_cycle_reads,
    missingness_sensitivity_policy_active: bundle.missingness_policy_status === "active",
  }
}

function fallbackEvidence(input: ConfirmationAssessmentInput): ConfirmationReadinessEvidence {
  return {
    inference_unit: "primary_repeat",
    planned_unique_held_out_cases: input.sample.planned_primary_pairs,
    observed_unique_held_out_cases: input.sample.primary_complete_pairs,
    human_approved_non_inferiority_margin:
      input.policy.mode === "enabled" ? input.policy.human_approved_non_inferiority_margin : null,
    estimated_discordance: null,
    baseline_pilot_artifact_digest: null,
    calibration: { alpha: input.fixed_alpha, maximum_type_i_error: 1 },
    pseudo_aa: { upper_false_positive_rate: 1 },
    true_aa_cycles: [],
    missingness_sensitivity_policy_active: false,
  }
}

function evidenceMatchesPolicy(
  policy: Extract<StableConfirmationPolicy, { mode: "enabled" }>,
  evidence: ConfirmationEvidenceBundle,
): boolean {
  const references = new Set(policy.calibration_bundle_digests)
  return (
    evidence.gate_policy_digest === policy.gate_policy_digest &&
    evidence.baseline_pilot_digest === policy.baseline_pilot_digest &&
    references.has(evidence.calibration.bundle_digest) &&
    references.has(evidence.pseudo_aa.bundle_digest)
  )
}

function withReason(
  assessment: ConfirmationReadinessResult,
  reason: ConfirmationReadinessReason,
): ConfirmationReadinessResult {
  return {
    read: "not_measured",
    reasons: [...new Set([...assessment.reasons, reason])].sort(compareText),
    power_guaranteed: false,
  }
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
