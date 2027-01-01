import { describe, expect, it } from "vitest"

import { sealPatchManifestV2 } from "../../src/contracts/patch-manifest-v2.js"
import { assembleEvidence } from "../../src/evidence/assemble-evidence.js"
import { sealGateClaimPolicy } from "../../src/evidence/gate-claim-policy.js"
import { evaluateAcceptance } from "../../src/gates/evaluate-acceptance.js"
import { createConfirmationEvidenceBundle } from "../../src/measurement/confirmation-evidence.js"
import { pairStableBinary } from "../../src/measurement/paired.js"
import { measureStableBinary } from "../../src/measurement/provider.js"
import { claimsToSignals } from "../../src/measurement/provider-claims.js"
import { assessProviderConfirmation } from "../../src/measurement/provider-confirmation.js"
import { createPatchManifestV2Payload } from "../contracts/fixtures.js"
import { createVerifierBundle } from "../evidence/fixtures.js"
import { createProviderFixture } from "./fixed-horizon-fixtures.js"

describe("stable provider confirmation authority", () => {
  it("keeps confirmation readiness unmeasured when policy is disabled", () => {
    // Given
    const fixture = createProviderFixture()

    // When
    const result = measureStableBinary(fixture)

    // Then
    expect(read(result, "confirmation_readiness")).toBe("not_measured")
    expect(result.confirmation_readiness).toEqual({
      read: "not_measured",
      reasons: ["confirmation_disabled"],
      power_guaranteed: false,
    })
  })

  it("blocks a fabricated matching v1 bundle from producing a confirmed held-out decision", () => {
    // Given
    const fixture = createProviderFixture({ margin: 0.15 })
    const gateDigest = digest("d")
    const baselineDigest = digest("e")
    const calibrationDigest = digest("f")
    const pseudoDigest = digest("1")
    const request = {
      ...fixture.request,
      policy: {
        ...fixture.request.policy,
        confirmation: {
          mode: "enabled" as const,
          human_approved_non_inferiority_margin: 0.15,
          gate_policy_digest: gateDigest,
          baseline_pilot_digest: baselineDigest,
          calibration_bundle_digests: [calibrationDigest, pseudoDigest],
          missingness: { active: true as const, maximum_arm_missing_rate_difference: 0.05 },
        },
      },
    }
    const evidence = createConfirmationEvidenceBundle({
      schema: "goppi.confirmation_evidence.v1",
      gate_policy_digest: gateDigest,
      baseline_pilot_digest: baselineDigest,
      calibration: {
        bundle_digest: calibrationDigest,
        alpha: 0.04,
        maximum_type_i_error: 0.05,
      },
      pseudo_aa: { bundle_digest: pseudoDigest, upper_false_positive_rate: 0.05 },
      true_aa_cycle_reads: [
        { cycle_digest: digest("2"), independent: true, read: "pass" },
        { cycle_digest: digest("3"), independent: true, read: "pass" },
      ],
      estimated_discordance: 0.4,
      missingness_policy_status: "active",
      source_attestation_digests: [digest("4")],
    })

    // When
    const pairing = pairStableBinary(request.input, [...fixture.expected_case_ids].sort())
    if (pairing.kind !== "complete") throw new Error("expected complete pairing")
    const directReadiness = assessProviderConfirmation({
      policy: request.policy.confirmation,
      fixed_alpha: fixture.request.policy.fixed_horizon.alpha,
      sample: pairing.sample,
      evidence,
    })
    const result = measureStableBinary({ ...fixture, request, confirmation_evidence: evidence })
    const policy = sealGateClaimPolicy({
      schema: "goppi.gate_claim_policy.v1",
      required_claims: {
        same_batch: [{ claim_id: "catastrophe_absence", effect: "disqualifying" }],
        held_in: [{ claim_id: "target_improvement", effect: "validity" }],
        held_out: [
          { claim_id: "non_regression", effect: "validity" },
          { claim_id: "confirmation_readiness", effect: "validity" },
        ],
      },
    })
    const gateEvidence = assembleEvidence({
      patch: sealPatchManifestV2(createPatchManifestV2Payload()),
      policy,
      baseline: createVerifierBundle("baseline"),
      candidate: createVerifierBundle("candidate"),
      observations: result.observations,
      signals: claimsToSignals(result.measurement).filter(
        (signal) =>
          signal.claim_id === "non_regression" || signal.claim_id === "confirmation_readiness",
      ),
      hard_failures: [],
      limitations: [],
    })
    const decision = evaluateAcceptance({
      schema: "goppi.gate_evaluation_request.v1",
      policy,
      evidence: gateEvidence,
      current_state: "screened",
    })

    // Then
    expect(directReadiness).toEqual({
      read: "not_measured",
      reasons: ["confirmation_evidence_untrusted"],
      power_guaranteed: false,
    })
    expect(read(result, "confirmation_readiness")).toBe("not_measured")
    expect(result.confirmation_readiness).toEqual({
      read: "not_measured",
      reasons: ["stable_prerequisites_unavailable"],
      power_guaranteed: false,
    })
    expect(decision).toMatchObject({
      classification: "indeterminate",
      from_state: "screened",
      next_state: "screened",
      reason_codes: ["claim_not_measured"],
    })
  })

  it("keeps confirmation readiness unmeasured when one bound prerequisite differs", () => {
    // Given
    const fixture = createProviderFixture({ margin: 0.15 })
    const calibrationDigest = digest("f")
    const pseudoDigest = digest("1")
    const request = {
      ...fixture.request,
      policy: {
        ...fixture.request.policy,
        confirmation: {
          mode: "enabled" as const,
          human_approved_non_inferiority_margin: 0.15,
          gate_policy_digest: digest("d"),
          baseline_pilot_digest: digest("e"),
          calibration_bundle_digests: [calibrationDigest, pseudoDigest],
          missingness: { active: true as const, maximum_arm_missing_rate_difference: 0.05 },
        },
      },
    }
    const evidence = createConfirmationEvidenceBundle({
      schema: "goppi.confirmation_evidence.v1",
      gate_policy_digest: digest("9"),
      baseline_pilot_digest: digest("e"),
      calibration: {
        bundle_digest: calibrationDigest,
        alpha: 0.05,
        maximum_type_i_error: 0.05,
      },
      pseudo_aa: { bundle_digest: pseudoDigest, upper_false_positive_rate: 0.05 },
      true_aa_cycle_reads: [
        { cycle_digest: digest("2"), independent: true, read: "pass" },
        { cycle_digest: digest("3"), independent: true, read: "pass" },
      ],
      estimated_discordance: 0.4,
      missingness_policy_status: "active",
      source_attestation_digests: [digest("4")],
    })

    // When
    const pairing = pairStableBinary(request.input, [...fixture.expected_case_ids].sort())
    if (pairing.kind !== "complete") throw new Error("expected complete pairing")
    const directReadiness = assessProviderConfirmation({
      policy: request.policy.confirmation,
      fixed_alpha: fixture.request.policy.fixed_horizon.alpha,
      sample: pairing.sample,
      evidence,
    })

    // Then
    expect(directReadiness).toEqual({
      read: "not_measured",
      reasons: ["confirmation_evidence_policy_mismatch", "confirmation_evidence_untrusted"],
      power_guaranteed: false,
    })
  })
})

function read(result: ReturnType<typeof measureStableBinary>, claimId: string) {
  return result.measurement.claims.find((claim) => claim.claim_id === claimId)?.read
}

function digest(character: string): string {
  return `sha256:${character.repeat(64)}`
}
