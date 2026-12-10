import {
  createHistoricalCalibrationPlan,
  createHistoricalCalibrationReceipt,
  type HistoricalCalibrationPlan,
  type HistoricalCalibrationReceipt,
} from "../../src/calibration/index.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"

const digest = (value: string): string => calculateLengthPrefixedSha256([value])
const sha = (value: number): string => value.toString(16).padStart(40, "0")

export function createPlan(): HistoricalCalibrationPlan {
  return createHistoricalCalibrationPlan({
    schema: "goppi.historical_calibration_plan.v1",
    policy: {
      positive_cases: 8,
      null_cases: 4,
      repeats_per_arm: 2,
      inferential_repeat: 1,
    },
    cases: Array.from({ length: 12 }, (_, index) => ({
      case_id: `case-${String(index + 1).padStart(2, "0")}`,
      role: index < 8 ? "positive" : "null",
      base: snapshot(index * 2 + 1),
      head: snapshot(index * 2 + 2),
      relationship: {
        kind: "first_parent",
        authority: "unverified_metadata",
        head_first_parent_sha: sha(index * 2 + 1),
        evidence_digest: digest(`first-parent-evidence-${index}`),
      },
    })),
  })
}

export function createReceipts(
  plan: HistoricalCalibrationPlan,
): readonly HistoricalCalibrationReceipt[] {
  return plan.cases.flatMap((calibrationCase) => {
    const baseOutcome = calibrationCase.role !== "positive"
    return COMPARISONS.flatMap((comparison) =>
      ([1, 2] as const).flatMap((repeatIndex) =>
        ARMS.map((arm) => {
          const usesHead = expectedSnapshotIsHead(comparison, arm)
          return createHistoricalCalibrationReceipt({
            schema: "goppi.historical_calibration_receipt.v1",
            plan_digest: plan.content_digest,
            case_id: calibrationCase.case_id,
            role: calibrationCase.role,
            comparison,
            arm,
            repeat_index: repeatIndex,
            outcome: usesHead ? true : baseOutcome,
            snapshot: usesHead ? calibrationCase.head : calibrationCase.base,
          })
        }),
      ),
    )
  })
}

export function replaceReceipt(
  receipts: readonly HistoricalCalibrationReceipt[],
  predicate: (receipt: HistoricalCalibrationReceipt) => boolean,
  outcome: boolean,
): readonly HistoricalCalibrationReceipt[] {
  return receipts.map((receipt) =>
    predicate(receipt)
      ? createHistoricalCalibrationReceipt({ ...receipt, outcome, content_digest: undefined })
      : receipt,
  )
}

function snapshot(index: number) {
  return {
    sha: sha(index),
    repository_digest: digest("repository"),
    tree_digest: digest(`tree-${index}`),
    verifier_path: "tests/hidden/regression.test.ts",
    verifier_digest: digest("verifier"),
    lockfile_digest: digest("lockfile"),
    toolchain_digest: digest("toolchain"),
    command_digest: digest("command"),
    config_digest: digest("config"),
  }
}

const COMPARISONS = ["primary", "arm_swap", "baseline_self", "candidate_self"] as const
const ARMS = ["baseline", "candidate"] as const

function expectedSnapshotIsHead(
  comparison: (typeof COMPARISONS)[number],
  arm: (typeof ARMS)[number],
): boolean {
  switch (comparison) {
    case "primary":
      return arm === "candidate"
    case "arm_swap":
      return arm === "baseline"
    case "baseline_self":
      return false
    case "candidate_self":
      return true
    default:
      return assertNever(comparison)
  }
}

function assertNever(value: never): never {
  throw new TypeError(`unexpected comparison: ${String(value)}`)
}
