import { describe, expect, it } from "vitest"

import {
  calculateConfirmationEvidenceDigest,
  createConfirmationEvidenceBundle,
} from "../../src/measurement/confirmation-evidence.js"
import {
  assessConfirmationReadiness,
  type ConfirmationReadinessEvidence,
} from "../../src/measurement/confirmation-readiness.js"
import { parseMeasurementInput } from "../../src/measurement/contracts.js"
import { MeasurementContractError } from "../../src/measurement/errors.js"
import { calculateMeasurementPolicyDigest } from "../../src/measurement/policy.js"
import { createExperimentalPolicy, createStableInput, DIGEST_A } from "./fixtures.js"

const digest = (character: string): string => `sha256:${character.repeat(64)}`

const READY_EVIDENCE = {
  inference_unit: "primary_repeat",
  planned_unique_held_out_cases: 40,
  observed_unique_held_out_cases: 40,
  human_approved_non_inferiority_margin: 0.15,
  estimated_discordance: 0.3,
  baseline_pilot_artifact_digest: digest("a"),
  calibration: { alpha: 0.05, maximum_type_i_error: 0.075 },
  pseudo_aa: { upper_false_positive_rate: 0.1 },
  true_aa_cycles: [
    { independent: true, read: "pass" },
    { independent: true, read: "pass" },
  ],
  missingness_sensitivity_policy_active: true,
} as const satisfies ConfirmationReadinessEvidence

describe("measurement input repeat bounds", () => {
  it.each([
    { label: "negative", repeat_index: -1 },
    { label: "non-integer", repeat_index: 0.5 },
    { label: "outside expected horizon", repeat_index: 2 },
  ] as const)("rejects a $label repeat index", ({ repeat_index }) => {
    // Given
    const input = createStableInput()
    const first = input.observations[0]
    if (first === undefined) throw new Error("fixture requires an observation")

    // When
    const parse = (): unknown =>
      parseMeasurementInput({ ...input, observations: [{ ...first, repeat_index }] })

    // Then
    expect(parse).toThrow(MeasurementContractError)
  })
})

describe("confirmation readiness prerequisite boundaries", () => {
  it.each([
    ["inference unit", { inference_unit: "all_repeats" }, "primary_repeat_inference_required"],
    ["planned case floor", { planned_unique_held_out_cases: 39 }, "planned_case_floor_not_met"],
    ["observed case floor", { observed_unique_held_out_cases: 39 }, "observed_case_floor_not_met"],
    [
      "missing human approval",
      { human_approved_non_inferiority_margin: null },
      "margin_not_human_approved",
    ],
    ["missing discordance", { estimated_discordance: null }, "discordance_not_estimated"],
    [
      "half-discordance",
      { estimated_discordance: 0.29999999999999993 },
      "margin_exceeds_half_discordance",
    ],
    ["baseline pilot", { baseline_pilot_artifact_digest: " " }, "baseline_pilot_artifact_unbound"],
    [
      "calibration",
      { calibration: { alpha: 0.05, maximum_type_i_error: 0.0750001 } },
      "calibration_type_i_exceeds_limit",
    ],
    [
      "pseudo A/A",
      { pseudo_aa: { upper_false_positive_rate: 0.10000000000000002 } },
      "pseudo_aa_fpr_exceeds_limit",
    ],
    [
      "true A/A independence",
      {
        true_aa_cycles: [
          { independent: true, read: "pass" },
          { independent: false, read: "pass" },
        ],
      },
      "insufficient_independent_true_aa_passes",
    ],
    [
      "missingness",
      { missingness_sensitivity_policy_active: false },
      "missingness_sensitivity_policy_inactive",
    ],
  ] as const)("withholds confirmation when the $0 prerequisite fails", (_, change, reason) => {
    // Given
    const evidence = { ...READY_EVIDENCE, ...change } satisfies ConfirmationReadinessEvidence

    // When
    const result = assessConfirmationReadiness(evidence, { enabled: true })

    // Then
    expect(result.read).toBe("not_measured")
    expect(result.reasons).toContain(reason)
  })

  it.each([
    { margin: 0.15, discordance: 0.3, expected: "pass" },
    { margin: 0.2, discordance: 0.4, expected: "pass" },
    { margin: 0.15 - Number.EPSILON, discordance: 0.3, expected: "not_measured" },
    { margin: 0.2 + Number.EPSILON, discordance: 0.4, expected: "not_measured" },
  ] as const)(
    "uses exact inclusive margin boundaries at $margin",
    ({ margin, discordance, expected }) => {
      // Given
      const evidence = {
        ...READY_EVIDENCE,
        human_approved_non_inferiority_margin: margin,
        estimated_discordance: discordance,
      } satisfies ConfirmationReadinessEvidence

      // When
      const result = assessConfirmationReadiness(evidence, { enabled: true })

      // Then
      expect(result.read).toBe(expected)
    },
  )
})

describe("content-addressed policy and evidence", () => {
  it("changes the policy digest for every nested inferential setting", () => {
    // Given
    const policy = enabledPolicy()
    const digestBefore = calculateMeasurementPolicyDigest(policy)
    const variants = [
      { ...policy, fixed_horizon: { ...policy.fixed_horizon, alpha: 0.04 } },
      {
        ...policy,
        completeness: { ...policy.completeness, maximum_case_drop_rate: 0.01 },
      },
      { ...policy, aa: { ...policy.aa, minimum_agreement: 0.81 } },
      {
        ...policy,
        confirmation: {
          ...policy.confirmation,
          missingness: {
            ...policy.confirmation.missingness,
            maximum_arm_missing_rate_difference: 0.06,
          },
        },
      },
    ]

    // When / Then
    for (const variant of variants) {
      expect(calculateMeasurementPolicyDigest(variant)).not.toBe(digestBefore)
    }
  })

  it("canonicalizes set-valued calibration references before policy hashing", () => {
    // Given
    const policy = enabledPolicy()
    const references = [digest("c"), digest("d")]
    const forward = {
      ...policy,
      confirmation: { ...policy.confirmation, calibration_bundle_digests: references },
    }
    const reverse = {
      ...policy,
      confirmation: {
        ...policy.confirmation,
        calibration_bundle_digests: [...references].reverse(),
      },
    }

    // When
    const forwardDigest = calculateMeasurementPolicyDigest(forward)
    const reverseDigest = calculateMeasurementPolicyDigest(reverse)

    // Then
    expect(reverseDigest).toBe(forwardDigest)
  })

  it("has an ordering-invariant confirmation evidence digest", () => {
    // Given
    const payload = confirmationPayload()
    const reordered = {
      ...payload,
      true_aa_cycle_reads: [...payload.true_aa_cycle_reads].reverse(),
      source_attestation_digests: [...payload.source_attestation_digests].reverse(),
    }

    // When
    const forward = createConfirmationEvidenceBundle(payload)
    const reverse = createConfirmationEvidenceBundle(reordered)

    // Then
    expect(calculateConfirmationEvidenceDigest(reordered)).toBe(
      calculateConfirmationEvidenceDigest(payload),
    )
    expect(reverse.content_digest).toBe(forward.content_digest)
  })
})

function enabledPolicy() {
  const policy = createExperimentalPolicy()
  return {
    ...policy,
    fixed_horizon: { ...policy.fixed_horizon, non_inferiority_margin: 0.15 },
    confirmation: {
      mode: "enabled" as const,
      human_approved_non_inferiority_margin: 0.15,
      gate_policy_digest: DIGEST_A,
      baseline_pilot_digest: digest("b"),
      calibration_bundle_digests: [digest("c")],
      missingness: { active: true as const, maximum_arm_missing_rate_difference: 0.05 },
    },
  }
}

function confirmationPayload() {
  return {
    schema: "goppi.confirmation_evidence.v1" as const,
    gate_policy_digest: digest("a"),
    baseline_pilot_digest: digest("b"),
    calibration: { bundle_digest: digest("c"), alpha: 0.05, maximum_type_i_error: 0.05 },
    pseudo_aa: { bundle_digest: digest("d"), upper_false_positive_rate: 0.05 },
    true_aa_cycle_reads: [
      { cycle_digest: digest("e"), independent: true, read: "pass" as const },
      { cycle_digest: digest("f"), independent: true, read: "pass" as const },
    ],
    estimated_discordance: 0.4,
    missingness_policy_status: "active" as const,
    source_attestation_digests: [digest("1"), digest("2")],
  }
}
