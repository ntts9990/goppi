import { describe, expect, it } from "vitest"

import {
  assessConfirmationReadiness,
  type ConfirmationReadinessEvidence,
} from "../../src/measurement/confirmation-readiness.js"

const READY_EVIDENCE = {
  inference_unit: "primary_repeat",
  planned_unique_held_out_cases: 40,
  observed_unique_held_out_cases: 40,
  human_approved_non_inferiority_margin: 0.15,
  estimated_discordance: 0.3,
  baseline_pilot_artifact_digest: "sha256:baseline-pilot",
  calibration: { alpha: 0.05, maximum_type_i_error: 0.075 },
  pseudo_aa: { upper_false_positive_rate: 0.1 },
  true_aa_cycles: [
    { independent: true, read: "pass" },
    { independent: true, read: "pass" },
  ],
  missingness_sensitivity_policy_active: true,
} as const satisfies ConfirmationReadinessEvidence

describe("confirmation readiness", () => {
  it("stays not measured when confirmation is disabled by default", () => {
    // Given
    const evidence = READY_EVIDENCE

    // When
    const result = assessConfirmationReadiness(evidence)

    // Then
    expect(result).toEqual({
      read: "not_measured",
      reasons: ["confirmation_disabled"],
      power_guaranteed: false,
    })
  })

  it("passes only when every readiness floor is met", () => {
    // Given
    const evidence = READY_EVIDENCE

    // When
    const result = assessConfirmationReadiness(evidence, { enabled: true })

    // Then
    expect(result).toEqual({ read: "pass", reasons: [], power_guaranteed: false })
  })

  it("reports every unmet floor without interpreting floors as a power guarantee", () => {
    // Given
    const evidence = {
      inference_unit: "all_repeats",
      planned_unique_held_out_cases: 39,
      observed_unique_held_out_cases: 38,
      human_approved_non_inferiority_margin: 0.14,
      estimated_discordance: 0.2,
      baseline_pilot_artifact_digest: null,
      calibration: { alpha: 0.05, maximum_type_i_error: 0.076 },
      pseudo_aa: { upper_false_positive_rate: 0.101 },
      true_aa_cycles: [
        { independent: true, read: "pass" },
        { independent: false, read: "pass" },
      ],
      missingness_sensitivity_policy_active: false,
    } as const satisfies ConfirmationReadinessEvidence

    // When
    const result = assessConfirmationReadiness(evidence, { enabled: true })

    // Then
    expect(result).toEqual({
      read: "not_measured",
      reasons: [
        "baseline_pilot_artifact_unbound",
        "calibration_type_i_exceeds_limit",
        "insufficient_independent_true_aa_passes",
        "margin_exceeds_half_discordance",
        "margin_outside_readiness_range",
        "missingness_sensitivity_policy_inactive",
        "observed_case_floor_not_met",
        "planned_case_floor_not_met",
        "primary_repeat_inference_required",
        "pseudo_aa_fpr_exceeds_limit",
      ],
      power_guaranteed: false,
    })
  })

  it("reports absent margin and discordance evidence independently", () => {
    // Given
    const evidence = {
      ...READY_EVIDENCE,
      human_approved_non_inferiority_margin: null,
      estimated_discordance: null,
    } satisfies ConfirmationReadinessEvidence

    // When
    const result = assessConfirmationReadiness(evidence, { enabled: true })

    // Then
    expect(result).toEqual({
      read: "not_measured",
      reasons: ["discordance_not_estimated", "margin_not_human_approved"],
      power_guaranteed: false,
    })
  })
})
