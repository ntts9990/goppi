import { describe, expect, it } from "vitest"

import { ReviewedAnswerSetRecordSchema } from "../../src/application/offline-assessment/reviewed-contracts.js"
import { ReviewedPreparationDeclarationSchema } from "../../src/application/offline-assessment/reviewed-preparation.js"
import { CaseInventoryReviewInputSchema } from "../../src/case-inventory/contracts.js"
import { LocalEvalsetApprovalSpecSchema } from "../../src/evalset/local-authoring.js"

const reviewerFields = [
  CaseInventoryReviewInputSchema.unwrap().shape.reviewer_id,
  ReviewedPreparationDeclarationSchema.unwrap().shape.reviewer_id,
  ReviewedAnswerSetRecordSchema.unwrap().shape.reviewer_id,
] as const

describe("reviewed case and answer reviewer IDs", () => {
  it.each(["reviewer-one", "R:1", "name.with_parts"])(
    "preserves the strict reviewer label %s across all reviewed records",
    (value) => {
      for (const field of reviewerFields) expect(field.parse(value)).toBe(value)
    },
  )

  it.each(["unknown", "TODO", " reviewer ", "한글", `r${"x".repeat(128)}`])(
    "refuses the non-identity label %s across all reviewed records",
    (value) => {
      for (const field of reviewerFields) expect(field.safeParse(value).success).toBe(false)
    },
  )

  it("keeps the historical evalset reviewer label's broader trimmed semantics separate", () => {
    const historical = LocalEvalsetApprovalSpecSchema.unwrap().shape.reviewer_id

    expect(historical.parse(" 한글 ")).toBe("한글")
    expect(historical.safeParse("TODO").success).toBe(false)
  })
})
