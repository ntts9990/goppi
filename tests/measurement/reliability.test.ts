import { describe, expect, it } from "vitest"

import { sealAcceptanceDecision } from "../../src/gates/decision-contract.js"
import { measureStableBinary } from "../../src/measurement/provider.js"
import {
  aggregateRepeats,
  binomialExceedanceProbability,
  evaluateReliability,
  evaluationReliabilitySignal,
  type ReliabilityRequest,
} from "../../src/measurement/reliability.js"
import { createProviderFixture } from "./fixed-horizon-fixtures.js"

const CONDITION = `sha256:${"c".repeat(64)}`
const DIGEST = `sha256:${"d".repeat(64)}`

describe("evaluation reliability", () => {
  it("reads pass when repeats agree and independent true A/A decisions stay below tolerance", () => {
    // Given
    const request = reliabilityRequest([true, true, false, false], ["indeterminate", "screened"])

    // When
    const result = evaluateReliability(request)

    // Then
    expect(result).toMatchObject({
      read: "pass",
      repeat_agreement: 1,
      flaky_groups: [],
      aa: {
        planned_splits: 2,
        measured_splits: 2,
        false_positives: 0,
        pseudo_measured_splits: 1,
        pseudo_false_positives: 1,
      },
    })
  })

  it("keeps pseudo A/A confirmed decisions advisory", () => {
    // Given
    const request = reliabilityRequest([true, true, false, false], ["indeterminate", "screened"], {
      pseudo_confirmed: 2,
    })

    // When
    const result = evaluateReliability(request)

    // Then
    expect(result.read).toBe("pass")
    expect(result.aa.pseudo_false_positives).toBe(2)
    expect(result.aa.false_positives).toBe(0)
  })

  it("reads warn when repeat outcomes are flaky", () => {
    // Given
    const request = reliabilityRequest([true, false, false, true], ["indeterminate", "screened"])

    // When
    const result = evaluateReliability(request)

    // Then
    expect(result.read).toBe("warn")
    expect(result.flaky_groups).toHaveLength(2)
  })

  it("withholds reliability when the middle of a declared repeat group is missing", () => {
    const base = reliabilityRequest([true, true, false, false], ["indeterminate", "screened"])
    const observations = base.observations.map((observation) =>
      observation.repeat_index === 1 ? { ...observation, repeat_index: 2 } : observation,
    )

    const result = evaluateReliability({ ...base, expected_repeats: 3, observations })

    expect(result.read).toBe("not_measured")
    expect(result.limitations).toContain("one or more predeclared repeat groups are incomplete")
    expect(result.repeat_agreement).toBe(0)
  })

  it("reads fail only when completed true A/A decisions exceed the predeclared count", () => {
    // Given
    const request = reliabilityRequest([true, true, false, false], ["confirmed", "confirmed"])

    // When
    const result = evaluateReliability(request)

    // Then
    expect(result.read).toBe("fail")
    expect(result.aa.false_positives).toBe(2)
  })

  it("never passes a tolerance allowing nearly every true A/A split to confirm", () => {
    const base = reliabilityRequest(
      [true, true, false, false],
      Array.from(
        { length: 20 },
        (_, index): Classification => (index < 19 ? "confirmed" : "screened"),
      ),
      {
        calibration_policy: {
          max_false_positives: 19,
          nominal_fpr: 0.05,
          max_false_fail_probability: 0.02,
        },
      },
    )
    const result = evaluateReliability({
      ...base,
      policy: { ...base.policy, alpha: 0.05, minimum_splits: 20 },
    })

    expect(result.aa.false_positives).toBe(19)
    expect(result.read).not.toBe("pass")
  })

  it("withholds an inflated tolerance even when no false positives were observed", () => {
    const request = reliabilityRequest(
      [true, true, false, false],
      Array.from({ length: 20 }, (): Classification => "screened"),
      {
        calibration_policy: {
          max_false_positives: 4,
          nominal_fpr: 0.05,
          max_false_fail_probability: 0.02,
        },
      },
    )

    const result = evaluateReliability(request)

    expect(result.read).toBe("not_measured")
    expect(result.limitations).toContain(
      "true A/A tolerance exceeds the minimal exact-binomial threshold",
    )
  })

  it("withholds a numerically unresolved false-fail boundary", () => {
    const boundary = binomialExceedanceProbability(20, 0.05, 3)
    const request = reliabilityRequest(
      [true, true, false, false],
      Array.from({ length: 20 }, (): Classification => "screened"),
      {
        calibration_policy: {
          max_false_positives: 3,
          nominal_fpr: 0.05,
          max_false_fail_probability: boundary,
        },
      },
    )

    const result = evaluateReliability(request)

    expect(result.read).toBe("not_measured")
    expect(result.limitations).toContain("true A/A false-fail bound is numerically unresolved")
  })

  it("withholds a replay that chooses a smaller false-fail budget than the sealed policy", () => {
    const replay = reliabilityRequest(
      [true, true, false, false],
      Array.from(
        { length: 20 },
        (_, index): Classification => (index < 19 ? "confirmed" : "screened"),
      ),
      {
        calibration_policy: {
          max_false_positives: 19,
          nominal_fpr: 0.05,
          max_false_fail_probability: 1e-26,
        },
      },
    )

    const result = evaluateReliability({
      ...replay,
      policy: { ...replay.policy, max_false_fail_probability: 0.02 },
    })

    expect(result.read).toBe("not_measured")
    expect(result.limitations).toContain(
      "true A/A false-fail bound differs from measurement policy",
    )
  })

  it("withholds a nominal rate that does not match the measurement policy alpha", () => {
    const replay = reliabilityRequest([true, true, false, false], ["screened", "screened"])
    const result = evaluateReliability({
      ...replay,
      policy: { ...replay.policy, alpha: 0.05 },
    })

    expect(result.read).toBe("not_measured")
    expect(result.limitations).toContain(
      "true A/A nominal false-positive rate differs from measurement policy",
    )
  })

  it("keeps older measurement policies readable without granting a reliability pass", () => {
    const request = reliabilityRequest([true, true, false, false], ["screened", "screened"])
    const { max_false_fail_probability: _bound, ...legacyPolicy } = request.policy

    const result = evaluateReliability({ ...request, policy: legacyPolicy })

    expect(result.read).toBe("not_measured")
    expect(result.limitations).toContain(
      "true A/A false-fail bound is absent from the measurement policy",
    )
  })

  it("reports empty A/A evidence as not measured instead of throwing", () => {
    const request = reliabilityRequest([true, true, false, false], ["screened", "screened"])

    const direct = evaluateReliability({ ...request, aa_replays: [] })
    const provider = measureStableBinary({ ...createProviderFixture(), aa_replays: [] })

    expect(direct.read).toBe("not_measured")
    expect(direct.aa.planned_splits).toBe(0)
    expect(readReliability(provider)).toBe("not_measured")
  })

  it.each(["stopped", "incomplete", "digest_invalid"] as const)(
    "reads not_measured when a true A/A decision is %s",
    (status) => {
      // Given
      const request = reliabilityRequest(
        [true, true, false, false],
        ["indeterminate", "screened"],
        { unavailable: { index: 1, status } },
      )

      // When
      const result = evaluateReliability(request)

      // Then
      expect(result.read).toBe("not_measured")
      expect(result.aa.measured_splits).toBe(1)
      expect(result.limitations).toContain(`true A/A split true-1 was ${status}`)
    },
  )

  it("reads not_measured when the condition audit does not pass", () => {
    // Given
    const request = {
      ...reliabilityRequest([true, true, false, false], ["indeterminate", "screened"]),
      condition_audit: {
        status: "fail" as const,
        expected_pairs: 2,
        audited_pairs: 2,
        mismatched_pairs: [{ case_id: "case-a", repeat_index: 0 }],
      },
    }

    // When
    const result = evaluateReliability(request)

    // Then
    expect(result.read).toBe("not_measured")
  })

  it("aggregates observations by case and repeat without input-order dependence", () => {
    // Given
    const request = reliabilityRequest([true, true, false, false], ["indeterminate", "screened"])

    // When
    const forward = aggregateRepeats(request.observations)
    const reverse = aggregateRepeats([...request.observations].reverse())

    // Then
    expect(reverse).toEqual(forward)
    expect(forward.map((bundle) => [bundle.case_id, bundle.repeat_index])).toEqual([
      ["case-a", 0],
      ["case-a", 1],
    ])
  })

  it("projects the v2 reliability method without experimental authority", () => {
    // Given
    const result = evaluateReliability(
      reliabilityRequest([true, true, false, false], ["indeterminate", "screened"]),
    )

    // When
    const signal = evaluationReliabilitySignal(result)

    // Then
    expect(signal).toMatchObject({
      kind: "reliability",
      claim_id: "evaluation_reliability",
      read: "pass",
      method: "sealed_true_aa_repeat_v2",
    })
  })

  it("integrates a reliable read into the stable provider only with true A/A evidence", () => {
    // Given
    const base = createProviderFixture({ pairs: Array.from({ length: 40 }, () => [true, true]) })
    const observations = base.request.input.observations.flatMap((observation) => [
      observation,
      { ...observation, repeat_index: 1 },
    ])
    const aaReplays = reliabilityRequest(
      [true, true, false, false],
      Array.from({ length: 20 }, () => "screened" as const),
      {
        calibration_policy: {
          max_false_positives: 3,
          nominal_fpr: 0.05,
          max_false_fail_probability: 0.02,
        },
      },
    ).aa_replays

    // When
    const withoutReliability = measureStableBinary(base)
    const withReliability = measureStableBinary({
      ...base,
      aa_replays: aaReplays,
      request: {
        ...base.request,
        input: { ...base.request.input, expected_repeats: 2, observations },
        policy: {
          ...base.request.policy,
          expected_repeats: 2,
          aa: { ...base.request.policy.aa, max_false_fail_probability: 0.02 },
        },
      },
    })

    // Then
    expect(readReliability(withoutReliability)).toBe("not_measured")
    expect(readReliability(withReliability)).toBe("pass")
  })
})

type Classification = "confirmed" | "screened" | "indeterminate"
type ReliabilityFixtureOptions = Readonly<{
  pseudo_confirmed?: number
  calibration_policy?: Readonly<{
    max_false_positives: number
    nominal_fpr: number
    max_false_fail_probability: number
  }>
  unavailable?: Readonly<{
    index: number
    status: "stopped" | "incomplete" | "digest_invalid"
  }>
}>

function reliabilityRequest(
  repeatValues: readonly [boolean, boolean, boolean, boolean],
  classifications: readonly Classification[],
  options: ReliabilityFixtureOptions = {},
): ReliabilityRequest {
  return {
    expected_case_ids: ["case-a"],
    expected_repeats: 2,
    policy: {
      alpha: options.calibration_policy?.nominal_fpr ?? 0.1,
      max_false_fail_probability: options.calibration_policy?.max_false_fail_probability ?? 0.05,
      minimum_splits: 2,
      minimum_agreement: 0.8,
    },
    condition_audit: { status: "pass", expected_pairs: 2, audited_pairs: 2, mismatched_pairs: [] },
    observations: [
      observation("baseline", 0, repeatValues[0]),
      observation("baseline", 1, repeatValues[1]),
      observation("candidate", 0, repeatValues[2]),
      observation("candidate", 1, repeatValues[3]),
    ],
    aa_replays: [
      {
        schema: "goppi.aa_calibration.v2",
        null_harness_digest: DIGEST,
        gate_policy_digest: DIGEST,
        policy: {
          planned_splits: classifications.length,
          max_false_positives: options.calibration_policy?.max_false_positives ?? 1,
          nominal_fpr: options.calibration_policy?.nominal_fpr ?? 0.1,
          max_false_fail_probability:
            options.calibration_policy?.max_false_fail_probability ?? 0.05,
        },
        pseudo_aa: Array.from({ length: options.pseudo_confirmed ?? 1 }, (_, index) =>
          completedPseudo(`pseudo-${index}`, "confirmed"),
        ),
        true_aa: classifications.map((classification, index) =>
          options.unavailable?.index === index
            ? unavailableTrue(`true-${index}`, options.unavailable.status)
            : completedTrue(`true-${index}`, classification),
        ),
      },
    ],
  }
}

function completedPseudo(splitId: string, classification: Classification) {
  return {
    kind: "pseudo_aa" as const,
    split_id: splitId,
    dependent: true as const,
    status: "completed" as const,
    decision: decision(classification),
  }
}

function completedTrue(splitId: string, classification: Classification) {
  return {
    kind: "true_aa" as const,
    split_id: splitId,
    independent: true as const,
    status: "completed" as const,
    decision: decision(classification),
  }
}

function unavailableTrue(splitId: string, status: "stopped" | "incomplete" | "digest_invalid") {
  return { kind: "true_aa" as const, split_id: splitId, independent: true as const, status }
}

function decision(classification: Classification) {
  return sealAcceptanceDecision({
    schema: "goppi.acceptance_decision.v1",
    patch_id: "aa-null-patch",
    stage: classification === "confirmed" ? "held_out" : "held_in",
    classification,
    from_state: classification === "confirmed" ? "screened" : "proposed",
    next_state:
      classification === "confirmed"
        ? "confirmed"
        : classification === "screened"
          ? "screened"
          : "proposed",
    evidence_digest: DIGEST,
    claim_policy_digest: DIGEST,
    reason_codes:
      classification === "confirmed"
        ? ["stage_confirmed"]
        : classification === "screened"
          ? ["stage_screened"]
          : ["claim_not_measured"],
    human_review: "required",
    merge_authorized: false,
  })
}

function readReliability(result: ReturnType<typeof measureStableBinary>) {
  return result.measurement.claims.find((claim) => claim.claim_id === "evaluation_reliability")
    ?.read
}

function observation(variant: "baseline" | "candidate", repeatIndex: number, value: boolean) {
  return {
    case_id: "case-a",
    repeat_index: repeatIndex,
    variant,
    condition_digest: CONDITION,
    outcome: value,
  }
}
