import {
  type HistoricalCalibrationPlan,
  HistoricalCalibrationPlanDraftSchema,
  HistoricalCalibrationPlanSchema,
} from "./contracts.js"
import { calculateCalibrationArtifactDigest } from "./digests.js"

export function createHistoricalCalibrationPlan(input: unknown): HistoricalCalibrationPlan {
  const draft = HistoricalCalibrationPlanDraftSchema.parse(input)
  const orderedDraft = {
    ...draft,
    cases: [...draft.cases].sort((left, right) => compareCaseIds(left.case_id, right.case_id)),
  }
  return HistoricalCalibrationPlanSchema.parse({
    ...orderedDraft,
    content_digest: calculateCalibrationArtifactDigest("plan", orderedDraft),
  })
}

function compareCaseIds(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}
