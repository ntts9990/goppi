import { describe, expect, it } from "vitest"

import { evaluateHistoricalCalibration } from "../../src/calibration/index.js"
import { createPlan, createReceipts, replaceReceipt } from "./fixtures.js"

describe("historical calibration independent control receipts", () => {
  it("marks an arm-swap that preserves the original direction as inconsistent", () => {
    // Given
    const plan = createPlan()
    const swapped = replaceReceipt(
      replaceReceipt(
        createReceipts(plan),
        (receipt) =>
          receipt.role === "positive" &&
          receipt.comparison === "arm_swap" &&
          receipt.arm === "baseline",
        false,
      ),
      (receipt) =>
        receipt.role === "positive" &&
        receipt.comparison === "arm_swap" &&
        receipt.arm === "candidate",
      true,
    )

    // When
    const result = evaluateHistoricalCalibration(plan, swapped)

    // Then
    expect(result).toMatchObject({
      classification: "indeterminate",
      reason_codes: ["arm_swap_inconsistent"],
      controls: { arm_swap: "non_pass" },
    })
  })

  it("refuses screening when candidate-vs-candidate receipts separate", () => {
    // Given
    const plan = createPlan()
    const receipts = replaceReceipt(
      createReceipts(plan),
      (receipt) =>
        receipt.case_id === "case-01" &&
        receipt.comparison === "candidate_self" &&
        receipt.arm === "candidate",
      false,
    )

    // When
    const result = evaluateHistoricalCalibration(plan, receipts)

    // Then
    expect(result).toMatchObject({
      classification: "indeterminate",
      reason_codes: ["candidate_instability"],
      controls: { candidate_vs_candidate: "non_pass" },
    })
  })
})
