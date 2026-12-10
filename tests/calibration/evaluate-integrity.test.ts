import { describe, expect, it } from "vitest"

import { calculateCalibrationArtifactDigest } from "../../src/calibration/digests.js"
import {
  evaluateHistoricalCalibration,
  HistoricalCalibrationResultSchema,
} from "../../src/calibration/index.js"
import { createPlan, createReceipts } from "./fixtures.js"

describe("historical calibration result integrity", () => {
  it("returns a typed rejection when receipt input is not an array", () => {
    const result = evaluateHistoricalCalibration(createPlan(), { receipts: [] })

    expect(result).toMatchObject({
      classification: "rejected",
      reason_codes: ["receipt_contract_invalid"],
      observations: { receipts: [] },
    })
  })

  it("rejects a forged plan at the public evaluator boundary", () => {
    const plan = createPlan()

    const evaluate = () =>
      evaluateHistoricalCalibration(
        { ...plan, content_digest: plan.cases[0]?.base.tree_digest },
        createReceipts(plan),
      )

    expect(evaluate).toThrow()
  })

  it("returns missing_receipt when an arm lacks a required repeat", () => {
    const plan = createPlan()
    const receipts = createReceipts(plan).filter(
      (receipt) =>
        !(
          receipt.case_id === "case-01" &&
          receipt.comparison === "primary" &&
          receipt.arm === "baseline" &&
          receipt.repeat_index === 2
        ),
    )

    const result = evaluateHistoricalCalibration(plan, receipts)

    expect(result).toMatchObject({
      classification: "indeterminate",
      reason_codes: ["missing_receipt"],
    })
  })

  it("fails closed when a receipt digest is tampered", () => {
    const plan = createPlan()
    const receipts = [...createReceipts(plan)]
    const first = receipts[0]
    if (first === undefined) throw new TypeError("fixture receipt required")
    receipts[0] = { ...first, content_digest: first.snapshot.config_digest }

    const result = evaluateHistoricalCalibration(plan, receipts)

    expect(result).toMatchObject({
      classification: "rejected",
      reason_codes: ["receipt_digest_mismatch"],
    })
  })

  it("fails closed on duplicate receipts and snapshot config mismatches", () => {
    const plan = createPlan()
    const receipts = createReceipts(plan)
    const first = receipts[0]
    if (first === undefined) throw new TypeError("fixture receipt required")
    const mismatch = [
      { ...first, snapshot: { ...first.snapshot, config_digest: first.snapshot.command_digest } },
      ...receipts.slice(1),
    ]

    const duplicateResult = evaluateHistoricalCalibration(plan, [...receipts, first])
    const mismatchResult = evaluateHistoricalCalibration(plan, mismatch)

    expect(duplicateResult).toMatchObject({
      classification: "rejected",
      reason_codes: ["duplicate_receipt"],
    })
    expect(mismatchResult).toMatchObject({
      classification: "rejected",
      reason_codes: ["receipt_binding_mismatch"],
    })
  })

  it("is byte-deterministic under receipt reordering", () => {
    const plan = createPlan()
    const receipts = createReceipts(plan)

    const first = evaluateHistoricalCalibration(plan, receipts)
    const second = evaluateHistoricalCalibration(plan, [...receipts].reverse())

    expect(second).toEqual(first)
  })

  it.each(["confirmed", "screened"])("rejects a re-digested forged %s v1 result", (state) => {
    const result = evaluateHistoricalCalibration(createPlan(), createReceipts(createPlan()))
    const { content_digest: _digest, ...withoutDigest } = result
    const forged = { ...withoutDigest, classification: state, reason_codes: [] }

    const parsed = HistoricalCalibrationResultSchema.safeParse({
      ...forged,
      content_digest: calculateCalibrationArtifactDigest("result", forged),
    })

    expect(parsed.success).toBe(false)
    if (!parsed.success) {
      expect(parsed.error.issues.some((issue) => issue.path.includes("classification"))).toBe(true)
    }
  })
})
