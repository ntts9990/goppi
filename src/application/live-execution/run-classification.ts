import { aggregateCounts } from "../../report/aggregation.js"
import { isRepeatedLocalRunResult, type LocalRunResult } from "./run-store.js"

type LocalRunClassification = LocalRunResult["cycle"]["classification"] | "incomplete"

export function projectLocalRunClassification(result: LocalRunResult): Readonly<{
  classification: LocalRunClassification
  missing: number
  partial: boolean
}> {
  const aggregate = aggregateRunCounts(result)
  const missing = isRepeatedLocalRunResult(result)
    ? aggregate.planned_primary_pairs - aggregate.primary_complete_pairs
    : aggregate.missing_units.total
  const partial = hasClosedPartialStage(result)
  const classification =
    result.cycle.classification === "indeterminate" && (missing > 0 || partial)
      ? "incomplete"
      : result.cycle.classification
  return { classification, missing, partial }
}

function aggregateRunCounts(result: LocalRunResult) {
  const evaluated: Parameters<typeof aggregateCounts>[0][number][] = []
  for (const artifact of result.cycle.stage_artifacts)
    if (artifact.status === "evaluated") evaluated.push(artifact)
  return aggregateCounts(evaluated)
}

function hasClosedPartialStage(result: LocalRunResult): boolean {
  return result.cycle.stage_artifacts.some(
    (artifact) => artifact.status === "closed" && artifact.stop_receipt.reason === "partial",
  )
}
