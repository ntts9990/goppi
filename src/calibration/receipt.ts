import {
  type HistoricalCalibrationReceipt,
  HistoricalCalibrationReceiptDraftSchema,
  HistoricalCalibrationReceiptSchema,
} from "./contracts.js"
import { calculateCalibrationArtifactDigest } from "./digests.js"

export function createHistoricalCalibrationReceipt(input: unknown): HistoricalCalibrationReceipt {
  const parsed = HistoricalCalibrationReceiptDraftSchema.parse(input)
  const { content_digest: _ignored, ...draft } = parsed
  return HistoricalCalibrationReceiptSchema.parse({
    ...draft,
    content_digest: calculateCalibrationArtifactDigest("receipt", draft),
  })
}
