import { type ScoreInterval, tangoScoreInterval } from "./fixed-horizon.js"
import { countPairedBinary, type PairedBinaryCounts } from "./paired.js"

export type BinaryDisposition =
  | Readonly<{ kind: "observed"; value: boolean }>
  | Readonly<{ kind: "missing" }>

export type PlannedPairedBinaryTask = Readonly<{
  case_id: string
  baseline: BinaryDisposition
  candidate: BinaryDisposition
}>

export type MissingnessSensitivityPolicy = Readonly<{
  one_sided_alpha: number
  non_inferiority_margin: number
  maximum_arm_missing_rate_difference: number
}>

export type MissingnessSensitivityReason =
  | "arm_missing_rate_difference_exceeds_limit"
  | "worst_case_non_inferiority_not_established"

export type MissingnessSensitivityResult = Readonly<{
  planned_cases: number
  complete_cases: number
  counts: Readonly<{
    complete_case: PairedBinaryCounts
    candidate_worst_baseline_best: PairedBinaryCounts
    candidate_best_baseline_worst: PairedBinaryCounts
  }>
  missingness: Readonly<{
    baseline_missing: number
    candidate_missing: number
    baseline_missing_rate: number
    candidate_missing_rate: number
    arm_missing_rate_difference: number
    absolute_arm_missing_rate_difference: number
  }>
  worst_case_interval: ScoreInterval
  confirmation_eligible: boolean
  reasons: readonly MissingnessSensitivityReason[]
}>

export function assessBinaryMissingnessSensitivity(
  tasks: readonly PlannedPairedBinaryTask[],
  policy: MissingnessSensitivityPolicy,
): MissingnessSensitivityResult {
  const facts = countBinaryMissingness(tasks)
  const armDifference = facts.missingness.arm_missing_rate_difference
  const worstCaseCounts = facts.counts.candidate_worst_baseline_best
  const worstCaseInterval = tangoScoreInterval(worstCaseCounts, 2 * policy.one_sided_alpha)
  const reasons: MissingnessSensitivityReason[] = []
  if (!(worstCaseInterval.low > -policy.non_inferiority_margin)) {
    reasons.push("worst_case_non_inferiority_not_established")
  }
  if (!(Math.abs(armDifference) <= policy.maximum_arm_missing_rate_difference)) {
    reasons.push("arm_missing_rate_difference_exceeds_limit")
  }

  return {
    ...facts,
    worst_case_interval: worstCaseInterval,
    confirmation_eligible: reasons.length === 0,
    reasons: reasons.sort(compareText),
  }
}

/** Descriptive counts only. A comparison has no gate interval or confirmation test. */
export function countBinaryMissingness(tasks: readonly PlannedPairedBinaryTask[]) {
  const completePairs: (readonly [boolean, boolean])[] = []
  const worstPairs: (readonly [boolean, boolean])[] = []
  const bestPairs: (readonly [boolean, boolean])[] = []
  let baselineMissing = 0
  let candidateMissing = 0

  for (const task of tasks) {
    if (task.baseline.kind === "missing") baselineMissing += 1
    if (task.candidate.kind === "missing") candidateMissing += 1
    if (task.baseline.kind === "observed" && task.candidate.kind === "observed") {
      completePairs.push([task.baseline.value, task.candidate.value])
    }
    worstPairs.push([
      imputeDisposition(task.baseline, true),
      imputeDisposition(task.candidate, false),
    ])
    bestPairs.push([
      imputeDisposition(task.baseline, false),
      imputeDisposition(task.candidate, true),
    ])
  }

  const plannedCases = tasks.length
  const baselineMissingRate = plannedCases === 0 ? 0 : baselineMissing / plannedCases
  const candidateMissingRate = plannedCases === 0 ? 0 : candidateMissing / plannedCases
  const armDifference = candidateMissingRate - baselineMissingRate
  const worstCaseCounts = countPairedBinary(worstPairs)
  return {
    planned_cases: plannedCases,
    complete_cases: completePairs.length,
    counts: {
      complete_case: countPairedBinary(completePairs),
      candidate_worst_baseline_best: worstCaseCounts,
      candidate_best_baseline_worst: countPairedBinary(bestPairs),
    },
    missingness: {
      baseline_missing: baselineMissing,
      candidate_missing: candidateMissing,
      baseline_missing_rate: baselineMissingRate,
      candidate_missing_rate: candidateMissingRate,
      arm_missing_rate_difference: armDifference,
      absolute_arm_missing_rate_difference: Math.abs(armDifference),
    },
  }
}

function imputeDisposition(disposition: BinaryDisposition, missingValue: boolean): boolean {
  switch (disposition.kind) {
    case "observed":
      return disposition.value
    case "missing":
      return missingValue
    default:
      return assertNever(disposition)
  }
}

function assertNever(value: never): never {
  throw new TypeError(`Unhandled binary disposition: ${String(value)}`)
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
