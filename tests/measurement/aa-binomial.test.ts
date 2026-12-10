import { describe, expect, it } from "vitest"
import { sealAcceptanceDecision } from "../../src/gates/decision-contract.js"
import { binomialExceedanceProbability } from "../../src/measurement/reliability.js"
import {
  AaCalibrationV2Schema,
  compareBinomialTail,
} from "../../src/measurement/reliability-contracts.js"

const HARNESS_DIGEST = `sha256:${"a".repeat(64)}`
const GATE_DIGEST = `sha256:${"b".repeat(64)}`
const OTHER_GATE_DIGEST = `sha256:${"c".repeat(64)}`

describe("true A/A calibration policy", () => {
  it("accepts a 20-split tolerance with a 1.59015% exact false-fail probability", () => {
    // Given
    const policy = calibrationPolicy(3, 0.02)

    // When
    const parsed = AaCalibrationV2Schema.safeParse(policy)

    // Then
    expect(parsed.success).toBe(true)
    expect(binomialExceedanceProbability(20, 0.05, 3)).toBeCloseTo(0.0159015, 7)
  })

  it("rejects a tolerance whose exact binomial tail exceeds the declared false-fail bound", () => {
    // Given
    const policy = calibrationPolicy(0, 0.1)

    // When
    const parsed = AaCalibrationV2Schema.safeParse(policy)

    // Then
    expect(parsed.success).toBe(false)
  })

  it("does not let absolute floating-point slack erase a tiny false-fail bound", () => {
    const calibration = calibrationPolicy(0, 1e-26)
    const parsed = AaCalibrationV2Schema.safeParse({
      ...calibration,
      policy: {
        ...calibration.policy,
        planned_splits: 1,
        nominal_fpr: 1e-20,
      },
    })

    expect(binomialExceedanceProbability(1, 1e-20, 0)).toBeCloseTo(1e-20, 25)
    expect(parsed.success).toBe(false)
  })

  it("withholds subnormal probability comparisons whose error bound underflows", () => {
    const tail = binomialExceedanceProbability(1, Number.MIN_VALUE, 0)
    const roundedTail = binomialExceedanceProbability(2, 7 * 2 ** -539, 1)
    const declaredBound = 3 * Number.MIN_VALUE

    expect(tail).toBe(Number.MIN_VALUE)
    expect(compareBinomialTail(tail, Number.MIN_VALUE, 1)).toBe("uncertain")
    // The exact second tail is 49/16 subnormal ulps, above the declared three-ulp bound.
    expect(roundedTail).toBe(declaredBound)
    expect(compareBinomialTail(roundedTail, declaredBound, 2)).toBe("uncertain")
  })

  it.each([
    { probability: 0.1, tolerance: 1200, reference: 3.89456081878168e-11 },
    { probability: 0.05, tolerance: 610, reference: 4.4495988997675313e-7 },
  ])(
    "resolves the 10,000-split tail without falsely certifying its numerical boundary",
    ({ probability, tolerance, reference }) => {
      const tail = binomialExceedanceProbability(10_000, probability, tolerance)

      expect(Math.abs(tail / reference - 1)).toBeLessThan(1e-12)
      expect(compareBinomialTail(tail, reference, 10_000)).toBe("uncertain")
      expect(compareBinomialTail(tail, reference * (1 - 1e-9), 10_000)).toBe("exceeds")
      expect(compareBinomialTail(tail, reference * (1 + 1e-9), 10_000)).toBe("within")
    },
  )

  it("does not use the old sample-rate rule that false-fails 26.4% of calibrated 20-split runs", () => {
    // Given
    const plannedSplits = 20
    const nominalFpr = 0.05

    // When
    const oldRuleFalseFailProbability = binomialExceedanceProbability(plannedSplits, nominalFpr, 1)

    // Then
    expect(oldRuleFalseFailProbability).toBeCloseTo(0.2641605, 7)
    expect(oldRuleFalseFailProbability).toBeGreaterThan(0.05)
  })

  it("rejects a completed decision sealed under a different gate policy", () => {
    // Given
    const calibration = {
      ...calibrationPolicy(3, 0.02),
      true_aa: [
        {
          kind: "true_aa",
          split_id: "split-1",
          independent: true,
          status: "completed",
          decision: sealedDecision(OTHER_GATE_DIGEST),
        },
      ],
    }

    // When
    const parsed = AaCalibrationV2Schema.safeParse(calibration)

    // Then
    expect(parsed.success).toBe(false)
  })
})

function calibrationPolicy(maxFalsePositives: number, maxFalseFailProbability: number) {
  return {
    schema: "goppi.aa_calibration.v2",
    null_harness_digest: HARNESS_DIGEST,
    gate_policy_digest: GATE_DIGEST,
    policy: {
      planned_splits: 20,
      max_false_positives: maxFalsePositives,
      nominal_fpr: 0.05,
      max_false_fail_probability: maxFalseFailProbability,
    },
    pseudo_aa: [],
    true_aa: [],
  }
}

function sealedDecision(claimPolicyDigest: string) {
  return sealAcceptanceDecision({
    schema: "goppi.acceptance_decision.v1",
    patch_id: "aa-null-patch",
    stage: "held_out",
    classification: "confirmed",
    from_state: "screened",
    next_state: "confirmed",
    evidence_digest: HARNESS_DIGEST,
    claim_policy_digest: claimPolicyDigest,
    reason_codes: ["stage_confirmed"],
    human_review: "required",
    merge_authorized: false,
  })
}
