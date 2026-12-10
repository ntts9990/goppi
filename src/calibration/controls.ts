import type { HistoricalCalibrationPlan, HistoricalCalibrationReceipt } from "./contracts.js"
import type { HistoricalCalibrationResult } from "./result-contract.js"

type Comparison = HistoricalCalibrationReceipt["comparison"]
type Arm = HistoricalCalibrationReceipt["arm"]
type Controls = HistoricalCalibrationResult["controls"]
type ObservationIdentity = Readonly<{
  case_id: string
  comparison: Comparison
  arm: Arm
  repeat_index: 1 | 2
}>

export type CalibrationControlAnalysis = Readonly<{
  controls: Controls
  reversed: boolean
  absent: boolean
  null_separated: boolean
  arm_swap_consistent: boolean
  baseline_self_consistent: boolean
  candidate_self_consistent: boolean
  repeat_unstable: boolean
}>

export function analyzeCalibrationControls(
  plan: HistoricalCalibrationPlan,
  receipts: readonly HistoricalCalibrationReceipt[],
): CalibrationControlAnalysis {
  const values = new Map(
    receipts.map((receipt) => [calibrationReceiptKey(receipt), receipt.outcome]),
  )
  const outcomes = plan.cases.map((calibrationCase) => ({
    case_id: calibrationCase.case_id,
    role: calibrationCase.role,
    baseline: observed(values, {
      case_id: calibrationCase.case_id,
      comparison: "primary",
      arm: "baseline",
      repeat_index: 1,
    }),
    candidate: observed(values, {
      case_id: calibrationCase.case_id,
      comparison: "primary",
      arm: "candidate",
      repeat_index: 1,
    }),
  }))
  const reversed = outcomes.some(
    (outcome) => outcome.role === "positive" && outcome.baseline && !outcome.candidate,
  )
  const absent = outcomes.some(
    (outcome) => outcome.role === "positive" && outcome.baseline === outcome.candidate,
  )
  const nullSeparated = outcomes.some(
    (outcome) => outcome.role === "null" && outcome.baseline !== outcome.candidate,
  )
  const armSwapConsistent = outcomes.every(
    (outcome) =>
      observed(values, observation(outcome.case_id, "arm_swap", "baseline")) ===
        outcome.candidate &&
      observed(values, observation(outcome.case_id, "arm_swap", "candidate")) === outcome.baseline,
  )
  const baselineSelfConsistent = outcomes.every(
    (outcome) =>
      observed(values, observation(outcome.case_id, "baseline_self", "baseline")) ===
        outcome.baseline &&
      observed(values, observation(outcome.case_id, "baseline_self", "candidate")) ===
        outcome.baseline,
  )
  const candidateSelfConsistent = outcomes.every(
    (outcome) =>
      observed(values, observation(outcome.case_id, "candidate_self", "baseline")) ===
        outcome.candidate &&
      observed(values, observation(outcome.case_id, "candidate_self", "candidate")) ===
        outcome.candidate,
  )
  const repeatUnstable = receipts.some(
    (receipt) =>
      receipt.repeat_index === 1 &&
      receipt.outcome !== observed(values, { ...receipt, repeat_index: 2 }),
  )
  return {
    controls: {
      positive_correct_direction: reversed || absent ? "non_pass" : "pass",
      null_no_false_separation: nullSeparated ? "non_pass" : "pass",
      arm_swap: armSwapConsistent ? "pass" : "non_pass",
      baseline_vs_baseline: baselineSelfConsistent ? "pass" : "non_pass",
      candidate_vs_candidate: candidateSelfConsistent ? "pass" : "non_pass",
    },
    reversed,
    absent,
    null_separated: nullSeparated,
    arm_swap_consistent: armSwapConsistent,
    baseline_self_consistent: baselineSelfConsistent,
    candidate_self_consistent: candidateSelfConsistent,
    repeat_unstable: repeatUnstable,
  }
}

export function calibrationReceiptKey(identityValue: ObservationIdentity): string {
  return `${identityValue.case_id}\u0000${identityValue.comparison}\u0000${identityValue.arm}\u0000${identityValue.repeat_index}`
}

export function expectedCalibrationSnapshot(
  calibrationCase: HistoricalCalibrationPlan["cases"][number],
  comparison: Comparison,
  arm: Arm,
): HistoricalCalibrationPlan["cases"][number]["base"] {
  switch (comparison) {
    case "primary":
      return arm === "baseline" ? calibrationCase.base : calibrationCase.head
    case "arm_swap":
      return arm === "baseline" ? calibrationCase.head : calibrationCase.base
    case "baseline_self":
      return calibrationCase.base
    case "candidate_self":
      return calibrationCase.head
    default:
      return assertNever(comparison)
  }
}

function observed(
  values: ReadonlyMap<string, boolean>,
  identityValue: ObservationIdentity,
): boolean {
  const value = values.get(calibrationReceiptKey(identityValue))
  if (value === undefined) throw new TypeError("complete receipt matrix required")
  return value
}

function observation(caseId: string, comparison: Comparison, arm: Arm): ObservationIdentity {
  return { case_id: caseId, comparison, arm, repeat_index: 1 }
}

function assertNever(value: never): never {
  throw new TypeError(`unexpected comparison: ${String(value)}`)
}
