import { describe, expect, it } from "vitest"

import {
  ConfirmationEvidenceBundleSchema,
  calculateConfirmationEvidenceDigest,
  createConfirmationEvidenceBundle,
} from "../../src/measurement/confirmation-evidence.js"

const digest = (character: string): string => `sha256:${character.repeat(64)}`

describe("confirmation evidence bundle", () => {
  it("creates a self-validating content-addressed bundle", () => {
    // Given
    const payload = {
      schema: "goppi.confirmation_evidence.v1" as const,
      gate_policy_digest: digest("a"),
      baseline_pilot_digest: digest("b"),
      calibration: {
        bundle_digest: digest("c"),
        alpha: 0.05,
        maximum_type_i_error: 0.05,
      },
      pseudo_aa: { bundle_digest: digest("d"), upper_false_positive_rate: 0.05 },
      true_aa_cycle_reads: [
        { cycle_digest: digest("e"), independent: true, read: "pass" as const },
        { cycle_digest: digest("f"), independent: true, read: "pass" as const },
      ],
      estimated_discordance: 0.4,
      missingness_policy_status: "active" as const,
      source_attestation_digests: [digest("1")],
    }

    // When
    const bundle = createConfirmationEvidenceBundle(payload)

    // Then
    expect(bundle.content_digest).toBe(calculateConfirmationEvidenceDigest(payload))
    expect(ConfirmationEvidenceBundleSchema.safeParse(bundle).success).toBe(true)
  })

  it("rejects a bundle whose evidence changed after addressing", () => {
    // Given
    const bundle = createConfirmationEvidenceBundle({
      schema: "goppi.confirmation_evidence.v1",
      gate_policy_digest: digest("a"),
      baseline_pilot_digest: digest("b"),
      calibration: {
        bundle_digest: digest("c"),
        alpha: 0.05,
        maximum_type_i_error: 0.05,
      },
      pseudo_aa: { bundle_digest: digest("d"), upper_false_positive_rate: 0.05 },
      true_aa_cycle_reads: [
        { cycle_digest: digest("e"), independent: true, read: "pass" },
        { cycle_digest: digest("f"), independent: true, read: "pass" },
      ],
      estimated_discordance: 0.4,
      missingness_policy_status: "active",
      source_attestation_digests: [digest("1")],
    })

    // When
    const parsed = ConfirmationEvidenceBundleSchema.safeParse({
      ...bundle,
      estimated_discordance: 0.5,
    })

    // Then
    expect(parsed.success).toBe(false)
  })
})
