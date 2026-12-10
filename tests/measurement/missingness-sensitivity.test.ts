import { describe, expect, it } from "vitest"

import {
  assessBinaryMissingnessSensitivity,
  type PlannedPairedBinaryTask,
} from "../../src/measurement/missingness-sensitivity.js"

const OBSERVED_PASS = { kind: "observed", value: true } as const
const OBSERVED_FAIL = { kind: "observed", value: false } as const
const MISSING = { kind: "missing" } as const

describe("paired binary missingness sensitivity", () => {
  it("constructs complete-case and both extreme imputations over planned tasks", () => {
    // Given
    const tasks = [
      { case_id: "a", baseline: OBSERVED_FAIL, candidate: OBSERVED_PASS },
      { case_id: "b", baseline: OBSERVED_PASS, candidate: OBSERVED_FAIL },
      { case_id: "c", baseline: MISSING, candidate: OBSERVED_PASS },
      { case_id: "d", baseline: OBSERVED_FAIL, candidate: MISSING },
      { case_id: "e", baseline: MISSING, candidate: MISSING },
    ] as const satisfies readonly PlannedPairedBinaryTask[]

    // When
    const result = assessBinaryMissingnessSensitivity(tasks, {
      one_sided_alpha: 0.05,
      non_inferiority_margin: 0.2,
      maximum_arm_missing_rate_difference: 0.25,
    })

    // Then
    expect(result.counts).toEqual({
      complete_case: { fail_fail: 0, fail_pass: 1, pass_fail: 1, pass_pass: 0 },
      candidate_worst_baseline_best: {
        fail_fail: 1,
        fail_pass: 1,
        pass_fail: 2,
        pass_pass: 1,
      },
      candidate_best_baseline_worst: {
        fail_fail: 0,
        fail_pass: 4,
        pass_fail: 1,
        pass_pass: 0,
      },
    })
  })

  it("keeps endpoint failures observed while counting only missing dispositions as missing", () => {
    // Given
    const tasks = [
      { case_id: "endpoint", baseline: OBSERVED_PASS, candidate: OBSERVED_FAIL },
      { case_id: "infra", baseline: OBSERVED_PASS, candidate: MISSING },
    ] as const satisfies readonly PlannedPairedBinaryTask[]

    // When
    const result = assessBinaryMissingnessSensitivity(tasks, {
      one_sided_alpha: 0.05,
      non_inferiority_margin: 0.2,
      maximum_arm_missing_rate_difference: 0.5,
    })

    // Then
    expect(result.missingness).toEqual({
      baseline_missing: 0,
      candidate_missing: 1,
      baseline_missing_rate: 0,
      candidate_missing_rate: 0.5,
      arm_missing_rate_difference: 0.5,
      absolute_arm_missing_rate_difference: 0.5,
    })
    expect(result.counts.complete_case.pass_fail).toBe(1)
  })

  it("requires the worst-case Tango lower bound and missing-rate balance for eligibility", () => {
    // Given
    const tasks = Array.from({ length: 40 }, (_, index) => ({
      case_id: `case-${index}`,
      baseline: OBSERVED_PASS,
      candidate: index === 0 ? MISSING : OBSERVED_PASS,
    })) satisfies readonly PlannedPairedBinaryTask[]

    // When
    const result = assessBinaryMissingnessSensitivity(tasks, {
      one_sided_alpha: 0.05,
      non_inferiority_margin: 0.2,
      maximum_arm_missing_rate_difference: 0.01,
    })

    // Then
    expect(result.worst_case_interval.level).toBeCloseTo(0.9, 12)
    expect(result.worst_case_interval.low).toBeGreaterThan(-0.2)
    expect(result.confirmation_eligible).toBe(false)
    expect(result.reasons).toEqual(["arm_missing_rate_difference_exceeds_limit"])
  })

  it("blocks confirmation when the worst-case non-inferiority bound fails", () => {
    // Given
    const tasks = Array.from({ length: 40 }, (_, index) => ({
      case_id: `case-${index}`,
      baseline: OBSERVED_PASS,
      candidate: OBSERVED_FAIL,
    })) satisfies readonly PlannedPairedBinaryTask[]

    // When
    const result = assessBinaryMissingnessSensitivity(tasks, {
      one_sided_alpha: 0.05,
      non_inferiority_margin: 0.2,
      maximum_arm_missing_rate_difference: 0,
    })

    // Then
    expect(result.confirmation_eligible).toBe(false)
    expect(result.reasons).toEqual(["worst_case_non_inferiority_not_established"])
  })

  it("is eligible only when both sensitivity gates pass", () => {
    // Given
    const tasks = Array.from({ length: 40 }, (_, index) => ({
      case_id: `case-${index}`,
      baseline: OBSERVED_PASS,
      candidate: OBSERVED_PASS,
    })) satisfies readonly PlannedPairedBinaryTask[]

    // When
    const result = assessBinaryMissingnessSensitivity(tasks, {
      one_sided_alpha: 0.05,
      non_inferiority_margin: 0.2,
      maximum_arm_missing_rate_difference: 0,
    })

    // Then
    expect(result.confirmation_eligible).toBe(true)
    expect(result.reasons).toEqual([])
  })
})
