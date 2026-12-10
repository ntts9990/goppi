import { describe, expect, it } from "vitest"
import {
  createHistoricalCalibrationPlan,
  evaluateHistoricalCalibration,
} from "../../src/calibration/index.js"
import { createPlan, createReceipts, replaceReceipt } from "./fixtures.js"

describe("historical replay discrimination calibration", () => {
  it("reports complete controls but remains indeterminate without independent authorities", () => {
    // Given
    const plan = createPlan()
    const receipts = createReceipts(plan)

    // When
    const result = evaluateHistoricalCalibration(plan, receipts)

    // Then
    expect(result).toMatchObject({
      classification: "indeterminate",
      reason_codes: ["receipt_authority_unavailable", "git_identity_authority_unavailable"],
      controls: {
        positive_correct_direction: "pass",
        null_no_false_separation: "pass",
        arm_swap: "pass",
        baseline_vs_baseline: "pass",
        candidate_vs_candidate: "pass",
      },
      authority: {
        human_review: "required",
        merge_authorized: false,
        revert_authorized: false,
        confirmation_authorized: false,
      },
      limitations: [
        "calibration_only",
        "benchmark_claims_prohibited",
        "does_not_measure_harness_capability",
      ],
    })
    expect(Object.isFrozen(result)).toBe(true)
    expect(result.observations.receipts).toHaveLength(192)
    expect(result).not.toHaveProperty("p_value")
  })

  it("returns insufficient_real_cases for a plan smaller than the fixed policy", () => {
    // Given
    const completePlan = createPlan()
    const { content_digest: _digest, ...draft } = completePlan
    const plan = createHistoricalCalibrationPlan({ ...draft, cases: draft.cases.slice(0, 5) })

    // When
    const result = evaluateHistoricalCalibration(plan, [])

    // Then
    expect(result).toMatchObject({
      classification: "indeterminate",
      reason_codes: ["insufficient_real_cases"],
      observations: { positive_cases: 5, null_cases: 0 },
    })
  })

  it("rejects a reversed positive and leaves absent separation indeterminate", () => {
    // Given
    const plan = createPlan()
    const receipts = createReceipts(plan)
    const reversed = replaceReceipt(
      replaceReceipt(
        receipts,
        (receipt) =>
          receipt.case_id === "case-01" &&
          receipt.comparison === "primary" &&
          receipt.arm === "baseline",
        true,
      ),
      (receipt) =>
        receipt.case_id === "case-01" &&
        receipt.comparison === "primary" &&
        receipt.arm === "candidate",
      false,
    )
    const tied = replaceReceipt(
      receipts,
      (receipt) =>
        receipt.case_id === "case-01" &&
        receipt.comparison === "primary" &&
        receipt.arm === "baseline",
      true,
    )

    // When
    const reversedResult = evaluateHistoricalCalibration(plan, reversed)
    const tiedResult = evaluateHistoricalCalibration(plan, tied)

    // Then
    expect(reversedResult).toMatchObject({
      classification: "rejected",
      reason_codes: ["positive_direction_reversed"],
    })
    expect(tiedResult).toMatchObject({
      classification: "indeterminate",
      reason_codes: ["positive_separation_absent"],
    })
  })

  it("uses repeat one for inference and repeat two only for stability", () => {
    // Given
    const plan = createPlan()
    const receipts = replaceReceipt(
      createReceipts(plan),
      (receipt) =>
        receipt.case_id === "case-01" &&
        receipt.comparison === "primary" &&
        receipt.arm === "candidate" &&
        receipt.repeat_index === 2,
      false,
    )

    // When
    const result = evaluateHistoricalCalibration(plan, receipts)

    // Then
    expect(result).toMatchObject({
      classification: "indeterminate",
      reason_codes: ["repeat_instability"],
      controls: { positive_correct_direction: "pass" },
    })
  })

  it("classifies contradictory repeats as instability before directional rejection", () => {
    // Given
    const plan = createPlan()
    const firstRepeatReversed = replaceReceipt(
      replaceReceipt(
        createReceipts(plan),
        (receipt) =>
          receipt.case_id === "case-01" &&
          receipt.comparison === "primary" &&
          receipt.arm === "baseline" &&
          receipt.repeat_index === 1,
        true,
      ),
      (receipt) =>
        receipt.case_id === "case-01" &&
        receipt.comparison === "primary" &&
        receipt.arm === "candidate" &&
        receipt.repeat_index === 1,
      false,
    )

    // When
    const result = evaluateHistoricalCalibration(plan, firstRepeatReversed)

    // Then
    expect(result).toMatchObject({
      classification: "indeterminate",
      reason_codes: ["repeat_instability"],
    })
  })

  it("refuses screening when the baseline repeat is unstable", () => {
    // Given
    const plan = createPlan()
    const receipts = replaceReceipt(
      createReceipts(plan),
      (receipt) =>
        receipt.case_id === "case-01" &&
        receipt.comparison === "baseline_self" &&
        receipt.arm === "candidate",
      true,
    )

    // When
    const result = evaluateHistoricalCalibration(plan, receipts)

    // Then
    expect(result).toMatchObject({
      classification: "indeterminate",
      reason_codes: ["baseline_instability"],
      controls: { baseline_vs_baseline: "non_pass" },
    })
  })

  it("requires self controls to reproduce the corresponding primary arm", () => {
    // Given
    const plan = createPlan()
    const receipts = replaceReceipt(
      createReceipts(plan),
      (receipt) => receipt.case_id === "case-01" && receipt.comparison === "baseline_self",
      true,
    )

    // When
    const result = evaluateHistoricalCalibration(plan, receipts)

    // Then
    expect(result).toMatchObject({
      classification: "indeterminate",
      reason_codes: ["baseline_instability"],
      controls: { baseline_vs_baseline: "non_pass" },
    })
  })

  it("requires arm-swap controls to reproduce the exact inverse pairing", () => {
    // Given
    const plan = createPlan()
    const receipts = replaceReceipt(
      createReceipts(plan),
      (receipt) => receipt.case_id === "case-01" && receipt.comparison === "arm_swap",
      false,
    )

    // When
    const result = evaluateHistoricalCalibration(plan, receipts)

    // Then
    expect(result).toMatchObject({
      classification: "indeterminate",
      reason_codes: ["arm_swap_inconsistent"],
      controls: { arm_swap: "non_pass" },
    })
  })

  it("rejects a false separation on a predeclared null case", () => {
    // Given
    const plan = createPlan()
    const receipts = replaceReceipt(
      createReceipts(plan),
      (receipt) =>
        receipt.case_id === "case-09" &&
        receipt.comparison === "primary" &&
        receipt.arm === "baseline",
      false,
    )

    // When
    const result = evaluateHistoricalCalibration(plan, receipts)

    // Then
    expect(result).toMatchObject({
      classification: "rejected",
      reason_codes: ["null_false_separation"],
      controls: { null_no_false_separation: "non_pass" },
    })
  })
})
