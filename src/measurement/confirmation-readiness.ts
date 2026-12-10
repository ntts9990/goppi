const MINIMUM_UNIQUE_HELD_OUT_CASES = 40
const MINIMUM_NON_INFERIORITY_MARGIN = 0.15
const MAXIMUM_NON_INFERIORITY_MARGIN = 0.2
const MAXIMUM_CALIBRATION_ALPHA_MULTIPLIER = 1.5
const MAXIMUM_PSEUDO_AA_ALPHA_MULTIPLIER = 2
const MINIMUM_INDEPENDENT_TRUE_AA_PASSES = 2

export type ConfirmationReadinessEvidence = Readonly<{
  inference_unit: "primary_repeat" | "all_repeats"
  planned_unique_held_out_cases: number
  observed_unique_held_out_cases: number
  human_approved_non_inferiority_margin: number | null
  estimated_discordance: number | null
  baseline_pilot_artifact_digest: string | null
  calibration: Readonly<{ alpha: number; maximum_type_i_error: number }>
  pseudo_aa: Readonly<{ upper_false_positive_rate: number }>
  true_aa_cycles: readonly Readonly<{
    independent: boolean
    read: "pass" | "fail" | "not_measured"
  }>[]
  missingness_sensitivity_policy_active: boolean
}>

export const CONFIRMATION_READINESS_REASONS = [
  "baseline_pilot_artifact_unbound",
  "calibration_type_i_exceeds_limit",
  "confirmation_disabled",
  "confirmation_evidence_invalid",
  "confirmation_evidence_policy_mismatch",
  "confirmation_evidence_untrusted",
  "discordance_not_estimated",
  "insufficient_independent_true_aa_passes",
  "margin_exceeds_half_discordance",
  "margin_not_human_approved",
  "margin_outside_readiness_range",
  "missingness_sensitivity_policy_inactive",
  "observed_case_floor_not_met",
  "planned_case_floor_not_met",
  "primary_repeat_inference_required",
  "pseudo_aa_fpr_exceeds_limit",
  "stable_prerequisites_unavailable",
] as const

export type ConfirmationReadinessReason = (typeof CONFIRMATION_READINESS_REASONS)[number]

export type ConfirmationReadinessResult = Readonly<{
  read: "pass" | "not_measured"
  reasons: readonly ConfirmationReadinessReason[]
  power_guaranteed: false
}>

export function assessConfirmationReadiness(
  evidence: ConfirmationReadinessEvidence,
  mode: Readonly<{ enabled: boolean }> = { enabled: false },
): ConfirmationReadinessResult {
  if (!mode.enabled) {
    return {
      read: "not_measured",
      reasons: ["confirmation_disabled"],
      power_guaranteed: false,
    }
  }

  const reasons: ConfirmationReadinessReason[] = []
  if (evidence.inference_unit !== "primary_repeat") {
    reasons.push("primary_repeat_inference_required")
  }
  if (evidence.planned_unique_held_out_cases < MINIMUM_UNIQUE_HELD_OUT_CASES) {
    reasons.push("planned_case_floor_not_met")
  }
  if (evidence.observed_unique_held_out_cases < MINIMUM_UNIQUE_HELD_OUT_CASES) {
    reasons.push("observed_case_floor_not_met")
  }
  assessMargin(evidence, reasons)
  if (
    evidence.baseline_pilot_artifact_digest === null ||
    evidence.baseline_pilot_artifact_digest.trim().length === 0
  ) {
    reasons.push("baseline_pilot_artifact_unbound")
  }
  if (
    !(
      evidence.calibration.maximum_type_i_error <=
      MAXIMUM_CALIBRATION_ALPHA_MULTIPLIER * evidence.calibration.alpha
    )
  ) {
    reasons.push("calibration_type_i_exceeds_limit")
  }
  if (
    !(
      evidence.pseudo_aa.upper_false_positive_rate <=
      MAXIMUM_PSEUDO_AA_ALPHA_MULTIPLIER * evidence.calibration.alpha
    )
  ) {
    reasons.push("pseudo_aa_fpr_exceeds_limit")
  }
  const passingTrueAaCycles = evidence.true_aa_cycles.filter(
    (cycle) => cycle.independent && cycle.read === "pass",
  ).length
  if (passingTrueAaCycles < MINIMUM_INDEPENDENT_TRUE_AA_PASSES) {
    reasons.push("insufficient_independent_true_aa_passes")
  }
  if (!evidence.missingness_sensitivity_policy_active) {
    reasons.push("missingness_sensitivity_policy_inactive")
  }

  const uniqueReasons = [...new Set(reasons)].sort(compareText)
  return {
    read: uniqueReasons.length === 0 ? "pass" : "not_measured",
    reasons: uniqueReasons,
    power_guaranteed: false,
  }
}

function assessMargin(
  evidence: ConfirmationReadinessEvidence,
  reasons: ConfirmationReadinessReason[],
): void {
  const margin = evidence.human_approved_non_inferiority_margin
  if (margin === null) {
    reasons.push("margin_not_human_approved")
  } else if (
    !(margin >= MINIMUM_NON_INFERIORITY_MARGIN && margin <= MAXIMUM_NON_INFERIORITY_MARGIN)
  ) {
    reasons.push("margin_outside_readiness_range")
  }
  const discordance = evidence.estimated_discordance
  if (discordance === null) {
    reasons.push("discordance_not_estimated")
  } else if (margin !== null && !(margin <= discordance / 2)) {
    reasons.push("margin_exceeds_half_discordance")
  }
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
