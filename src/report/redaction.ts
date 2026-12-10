import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import type { ReportRenderRequest } from "./contracts.js"
import type { RedactedText, ReportPayload } from "./model.js"

export function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

export function redactedText(value: string): RedactedText {
  return {
    source_digest: calculateLengthPrefixedSha256(["goppi:report-redacted-text:v1", value]),
    visibility: "redacted",
  }
}

export function uniqueRedactedText(values: readonly RedactedText[]): readonly RedactedText[] {
  return values.filter(
    (value, index) => index === 0 || values[index - 1]?.source_digest !== value.source_digest,
  )
}

export function compareRedactedText(left: RedactedText, right: RedactedText): number {
  return compareText(left.source_digest, right.source_digest)
}

export function redactProposal(
  proposal: ReportRenderRequest["proposal"],
): ReportPayload["proposal"] {
  switch (proposal.status) {
    case "available":
      return proposal
    case "unavailable":
      return {
        status: proposal.status,
        limitation_digest: redactedText(proposal.limitation).source_digest,
      }
    case "not_requested":
      return proposal
  }
}
