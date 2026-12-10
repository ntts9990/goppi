import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"

export function calculateCalibrationArtifactDigest(
  domain: "plan" | "receipt" | "receipt-set" | "result",
  value: unknown,
): string {
  return calculateLengthPrefixedSha256([
    `goppi:historical-calibration-${domain}-digest:v1`,
    canonicalJson(value),
  ])
}
