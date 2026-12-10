import { describe, expect, it } from "vitest"

import { EvidenceSignalSchema } from "../../src/evidence/measurement.js"
import { sealAcceptanceDecision } from "../../src/gates/decision-contract.js"
import { exactMcNemar, tangoScoreInterval } from "../../src/measurement/fixed-horizon.js"
import { measureStableBinary } from "../../src/measurement/provider.js"
import { evaluateReliability } from "../../src/measurement/reliability.js"
import {
  AaCalibrationV2Schema,
  type ReliabilityRequest,
  ReliabilityRequestSchema,
} from "../../src/measurement/reliability-contracts.js"
import { createProviderFixture } from "./fixed-horizon-fixtures.js"

const DIGEST = `sha256:${"d".repeat(64)}`

describe("paired binary numerical boundaries", () => {
  it.each([
    {
      label: "no pairs",
      counts: { fail_fail: 0, fail_pass: 0, pass_fail: 0, pass_pass: 0 },
      alpha: 0.1,
      expected: { estimate: 0, low: -1, high: 1 },
    },
    {
      label: "one discordant pair",
      counts: { fail_fail: 0, fail_pass: 1, pass_fail: 0, pass_pass: 0 },
      alpha: 0.1,
      expected: { estimate: 1 },
    },
    {
      label: "all pairs discordantly favor candidate",
      counts: { fail_fail: 0, fail_pass: 12, pass_fail: 0, pass_pass: 0 },
      alpha: 0.1,
      expected: { estimate: 1 },
    },
  ] as const)(
    "returns finite directional Tango bounds for $label",
    ({ counts, alpha, expected }) => {
      // Given / When
      const interval = tangoScoreInterval(counts, alpha)

      // Then
      expect(interval.estimate).toBe(expected.estimate)
      expect(Number.isFinite(interval.low)).toBe(true)
      expect(Number.isFinite(interval.high)).toBe(true)
      expect(interval.low).toBeGreaterThanOrEqual(-1)
      expect(interval.high).toBeLessThanOrEqual(1)
      if (expected.low !== undefined && expected.high !== undefined) {
        expect(interval).toMatchObject(expected)
      }
    },
  )

  it.each([
    { counts: { fail_pass: 0, pass_fail: 0 }, expected: { discordant: 0, exact: 1, mid: 1 } },
    { counts: { fail_pass: 1, pass_fail: 0 }, expected: { discordant: 1, exact: 0.5, mid: 0.25 } },
    {
      counts: { fail_pass: 12, pass_fail: 0 },
      expected: { discordant: 12, exact: 2 ** -12, mid: 2 ** -13 },
    },
  ] as const)("keeps directional McNemar finite for %#", ({ counts, expected }) => {
    // Given / When
    const result = exactMcNemar(counts)

    // Then
    expect(result.discordant).toBe(expected.discordant)
    expect(result.exact_p_value).toBeCloseTo(expected.exact, 15)
    expect(result.mid_p_value).toBeCloseTo(expected.mid, 15)
  })
})

describe("true A/A calibration boundaries", () => {
  it.each([
    { confirmed: 3, expected: "pass" },
    { confirmed: 4, expected: "fail" },
  ] as const)(
    "uses the exact 20-split threshold at $confirmed false positives",
    ({ confirmed, expected }) => {
      // Given
      const request = reliabilityRequest(confirmed)

      // When
      const result = evaluateReliability(request)

      // Then
      expect(result.read).toBe(expected)
      expect(result.aa.false_positives).toBe(confirmed)
    },
  )

  it("withholds the A/A read for an incomplete split and rejects a tampered sealed decision", () => {
    // Given
    const incomplete = reliabilityRequest(0, "incomplete")
    const complete = reliabilityRequest(0)
    const first = complete.aa_replays[0]?.true_aa[0]
    if (first === undefined || first.status !== "completed") {
      throw new Error("fixture requires a completed true A/A decision")
    }
    const tampered = {
      ...complete,
      aa_replays: [
        {
          ...complete.aa_replays[0],
          true_aa: [{ ...first, decision: { ...first.decision, content_digest: DIGEST } }],
        },
      ],
    }

    // When
    const incompleteResult = evaluateReliability(incomplete)
    const tamperedParsed = ReliabilityRequestSchema.safeParse(tampered)

    // Then
    expect(incompleteResult.read).toBe("not_measured")
    expect(incompleteResult.limitations).toContain("true A/A split true-0 was incomplete")
    expect(tamperedParsed.success).toBe(false)
  })

  it("accepts the exact calibration tail at its declared bound and rejects one ULP below", () => {
    // Given
    const accepted = calibration(0.01590152601976355)
    const rejected = calibration(0.01590152601976355 - 1e-12)

    // When
    const acceptedResult = AaCalibrationV2Schema.safeParse(accepted)
    const rejectedResult = AaCalibrationV2Schema.safeParse(rejected)

    // Then
    expect(acceptedResult.success).toBe(true)
    expect(rejectedResult.success).toBe(false)
  })
})

describe("provider interval provenance", () => {
  it("projects paired non-inferiority intervals with their one-sided interpretation", () => {
    // Given
    const established = measureStableBinary(createProviderFixture())
    const unavailable = measureStableBinary(
      createProviderFixture({ pairs: Array.from({ length: 8 }, () => [true, true] as const) }),
    )

    // When
    const signals = [established, unavailable].flatMap((result) =>
      result.signals.filter((signal) => signal.claim_id === "non_regression"),
    )

    // Then
    expect(signals).toHaveLength(2)
    for (const signal of signals) {
      expect(EvidenceSignalSchema.parse(signal)).toMatchObject({
        kind: "interval",
        two_sided_level: 0.9,
        one_sided_confidence: 0.95,
        direction: "lower",
      })
    }
  })
})

function reliabilityRequest(
  confirmed: number,
  unavailable: "incomplete" | undefined = undefined,
): ReliabilityRequest {
  return {
    expected_case_ids: ["case-a"],
    expected_repeats: 2,
    policy: {
      alpha: 0.05,
      max_false_fail_probability: 0.02,
      minimum_splits: 20,
      minimum_agreement: 0.8,
    },
    condition_audit: { status: "pass", expected_pairs: 1, audited_pairs: 1, mismatched_pairs: [] },
    observations: [
      observation("baseline", 0),
      observation("baseline", 1),
      observation("candidate", 0),
      observation("candidate", 1),
    ],
    aa_replays: [
      {
        ...calibration(0.02),
        true_aa: Array.from({ length: 20 }, (_, index) =>
          unavailable === "incomplete" && index === 0
            ? {
                kind: "true_aa" as const,
                split_id: `true-${index}`,
                independent: true as const,
                status: "incomplete" as const,
              }
            : completedTrue(index, index < confirmed),
        ),
      },
    ],
  }
}

function calibration(maximumFalseFailProbability: number) {
  return {
    schema: "goppi.aa_calibration.v2" as const,
    null_harness_digest: DIGEST,
    gate_policy_digest: DIGEST,
    policy: {
      planned_splits: 20,
      max_false_positives: 3,
      nominal_fpr: 0.05,
      max_false_fail_probability: maximumFalseFailProbability,
    },
    pseudo_aa: [],
    true_aa: [],
  }
}

function completedTrue(index: number, confirmed: boolean) {
  const classification = confirmed ? "confirmed" : "screened"
  return {
    kind: "true_aa" as const,
    split_id: `true-${index}`,
    independent: true as const,
    status: "completed" as const,
    decision: sealAcceptanceDecision({
      schema: "goppi.acceptance_decision.v1",
      patch_id: `aa-null-${index}`,
      stage: confirmed ? "held_out" : "held_in",
      classification,
      from_state: confirmed ? "screened" : "proposed",
      next_state: confirmed ? "confirmed" : "screened",
      evidence_digest: DIGEST,
      claim_policy_digest: DIGEST,
      reason_codes: [confirmed ? "stage_confirmed" : "stage_screened"],
      human_review: "required",
      merge_authorized: false,
    }),
  }
}

function observation(variant: "baseline" | "candidate", repeatIndex: number) {
  return {
    case_id: "case-a",
    repeat_index: repeatIndex,
    variant,
    condition_digest: DIGEST,
    outcome: true,
  }
}
