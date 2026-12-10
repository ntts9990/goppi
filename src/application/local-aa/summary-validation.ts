import type { z } from "zod"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import type { LocalAaPairSummaryV1 } from "./contracts.js"

type SummaryFacts = Omit<LocalAaPairSummaryV1, "schema" | "execution_assurance">
export function checkLocalAaSummary(summary: SummaryFacts, context: z.RefinementCtx): void {
  const root = `.goppi/aa-pairs/${summary.alias}`
  const expected = {
    plan: `${root}/plan.json`,
    enrollment: `${root}/enrollment.json`,
    result: `${root}/result.json`,
    completion: `${root}/completed.json`,
  }
  if (canonicalJson(summary.artifacts) !== canonicalJson(expected)) {
    context.addIssue({ code: "custom", message: "summary artifact paths mismatch" })
  }
  const complete = summary.missing_pairs === 0
  if (
    summary.complete_pairs + summary.missing_pairs !== summary.planned_pairs ||
    (summary.complete_pairs === 0) !== (summary.descriptive_interval === undefined) ||
    (complete && (summary.status !== "complete" || summary.terminal_reason !== "completed")) ||
    (!complete && (summary.status !== "partial" || summary.terminal_reason === "completed")) ||
    (!complete && summary.target_improvement.read !== "not_measured") ||
    (summary.complete_pairs < summary.target_improvement.minimum_pairs &&
      summary.target_improvement.read !== "not_measured")
  ) {
    context.addIssue({ code: "custom", message: "summary accounting mismatch" })
  }
}
