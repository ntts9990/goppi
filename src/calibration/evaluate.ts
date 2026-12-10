import {
  type HistoricalCalibrationPlan,
  HistoricalCalibrationPlanSchema,
  type HistoricalCalibrationReceipt,
  HistoricalCalibrationReceiptSchema,
  SNAPSHOT_FIELDS,
} from "./contracts.js"
import {
  analyzeCalibrationControls,
  calibrationReceiptKey,
  expectedCalibrationSnapshot,
} from "./controls.js"
import { calculateCalibrationArtifactDigest } from "./digests.js"
import {
  type CalibrationReasonCode,
  type HistoricalCalibrationResult,
  HistoricalCalibrationResultSchema,
} from "./result-contract.js"

type Controls = HistoricalCalibrationResult["controls"]
type Classification = HistoricalCalibrationResult["classification"]
type CalibrationDecision = Readonly<{
  classification: Classification
  reason_codes: readonly CalibrationReasonCode[]
  controls: Controls
}>

export function evaluateHistoricalCalibration(
  planInput: unknown,
  receiptInputs: unknown,
): HistoricalCalibrationResult {
  const plan = HistoricalCalibrationPlanSchema.parse(planInput)
  const parsedReceipts = HistoricalCalibrationReceiptSchema.array()
    .readonly()
    .safeParse(receiptInputs)
  if (!parsedReceipts.success) return result(plan, [], rejected("receipt_contract_invalid"))
  const receipts = parsedReceipts.data
  const uniqueKeys = new Set(receipts.map(receiptKey))
  if (uniqueKeys.size !== receipts.length) {
    return result(plan, receipts, rejected("duplicate_receipt"))
  }
  if (receipts.some((receipt) => !matchesPlan(plan, receipt))) {
    return result(plan, receipts, rejected("receipt_binding_mismatch"))
  }
  if (receipts.some((receipt) => receipt.content_digest !== receiptDigest(receipt))) {
    return result(plan, receipts, rejected("receipt_digest_mismatch"))
  }

  const positiveCases = plan.cases.filter((calibrationCase) => calibrationCase.role === "positive")
  const nullCases = plan.cases.filter((calibrationCase) => calibrationCase.role === "null")
  if (positiveCases.length !== 8 || nullCases.length !== 4) {
    return result(plan, receipts, indeterminate("insufficient_real_cases"))
  }
  if (receipts.length !== plan.cases.length * 16) {
    return result(plan, receipts, indeterminate("missing_receipt"))
  }

  const analysis = analyzeCalibrationControls(plan, receipts)
  const controls = analysis.controls

  if (analysis.repeat_unstable)
    return result(plan, receipts, indeterminate("repeat_instability", controls))
  if (analysis.reversed)
    return result(plan, receipts, rejected("positive_direction_reversed", controls))
  if (analysis.null_separated)
    return result(plan, receipts, rejected("null_false_separation", controls))
  if (analysis.absent)
    return result(plan, receipts, indeterminate("positive_separation_absent", controls))
  if (!analysis.arm_swap_consistent)
    return result(plan, receipts, indeterminate("arm_swap_inconsistent", controls))
  if (!analysis.baseline_self_consistent)
    return result(plan, receipts, indeterminate("baseline_instability", controls))
  if (!analysis.candidate_self_consistent)
    return result(plan, receipts, indeterminate("candidate_instability", controls))
  return result(
    plan,
    receipts,
    indeterminateMany(
      ["receipt_authority_unavailable", "git_identity_authority_unavailable"],
      controls,
    ),
  )
}

function result(
  plan: HistoricalCalibrationPlan,
  receipts: readonly HistoricalCalibrationReceipt[],
  decision: CalibrationDecision,
): HistoricalCalibrationResult {
  const withoutDigest = {
    schema: "goppi.historical_calibration_result.v1" as const,
    plan_digest: plan.content_digest,
    receipts_digest: calculateReceiptSetDigest(receipts),
    classification: decision.classification,
    reason_codes: decision.reason_codes,
    observations: {
      positive_cases: plan.cases.filter((item) => item.role === "positive").length,
      null_cases: plan.cases.filter((item) => item.role === "null").length,
      receipts: [...receipts]
        .sort((left, right) => compareReceiptKeys(receiptKey(left), receiptKey(right)))
        .map((receipt) => ({
          case_id: receipt.case_id,
          role: receipt.role,
          comparison: receipt.comparison,
          arm: receipt.arm,
          repeat_index: receipt.repeat_index,
          outcome: receipt.outcome,
          receipt_digest: receipt.content_digest,
        })),
    },
    controls: decision.controls,
    authority: {
      human_review: "required" as const,
      merge_authorized: false as const,
      revert_authorized: false as const,
      confirmation_authorized: false as const,
    },
    limitations: [
      "calibration_only",
      "benchmark_claims_prohibited",
      "does_not_measure_harness_capability",
    ] as const,
  }
  return HistoricalCalibrationResultSchema.parse({
    ...withoutDigest,
    content_digest: calculateCalibrationArtifactDigest("result", withoutDigest),
  })
}

function matchesPlan(
  plan: HistoricalCalibrationPlan,
  receipt: HistoricalCalibrationReceipt,
): boolean {
  const calibrationCase = plan.cases.find((item) => item.case_id === receipt.case_id)
  if (
    calibrationCase === undefined ||
    receipt.plan_digest !== plan.content_digest ||
    receipt.role !== calibrationCase.role
  ) {
    return false
  }
  const expected = expectedCalibrationSnapshot(calibrationCase, receipt.comparison, receipt.arm)
  return SNAPSHOT_FIELDS.every((field) => receipt.snapshot[field] === expected[field])
}

function receiptDigest(receipt: HistoricalCalibrationReceipt): string {
  const { content_digest: _ignored, ...withoutDigest } = receipt
  return calculateCalibrationArtifactDigest("receipt", withoutDigest)
}

function calculateReceiptSetDigest(receipts: readonly HistoricalCalibrationReceipt[]): string {
  return calculateCalibrationArtifactDigest(
    "receipt-set",
    receipts.map((receipt) => receipt.content_digest).sort(),
  )
}

function receiptKey(receipt: HistoricalCalibrationReceipt): string {
  return calibrationReceiptKey(receipt)
}

function compareReceiptKeys(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function rejected(
  reason: CalibrationReasonCode,
  controls: Controls = NOT_MEASURED_CONTROLS,
): CalibrationDecision {
  return { classification: "rejected", reason_codes: [reason], controls }
}

function indeterminate(
  reason: CalibrationReasonCode,
  controls: Controls = NOT_MEASURED_CONTROLS,
): CalibrationDecision {
  return { classification: "indeterminate", reason_codes: [reason], controls }
}

function indeterminateMany(
  reasons: readonly CalibrationReasonCode[],
  controls: Controls,
): CalibrationDecision {
  return { classification: "indeterminate", reason_codes: reasons, controls }
}

const NOT_MEASURED_CONTROLS = {
  positive_correct_direction: "not_measured",
  null_no_false_separation: "not_measured",
  arm_swap: "not_measured",
  baseline_vs_baseline: "not_measured",
  candidate_vs_candidate: "not_measured",
} as const satisfies Controls
