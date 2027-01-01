import { z } from "zod"

import { DigestSchema } from "../../contracts/common.js"

const MAX_RECEIPT_BYTES = 8 * 1024 * 1024

/**
 * Operational resource bounds. They are not reuse, contamination, or customer
 * thresholds. Discovery reads leave room for the run's own receipt, so a view
 * can always re-read everything admission captured within one 64 MiB budget.
 */
export const HOLDOUT_EXPOSURE_LIMITS = Object.freeze({
  maxCases: 10_000,
  maxReceiptBytes: MAX_RECEIPT_BYTES,
  maxDiscoveryEntries: 5_000,
  discoveryTimeMs: 5_000,
  maxPriorReceipts: 500,
  discoveryReadBytes: 64 * 1024 * 1024 - MAX_RECEIPT_BYTES,
})
export type HoldoutExposureLimits = Readonly<Record<keyof typeof HOLDOUT_EXPOSURE_LIMITS, number>>

/** Budget for re-reading the run's own receipt plus every captured reference. */
export const HOLDOUT_EXPOSURE_VIEW_READ_BYTES = 64 * 1024 * 1024

export const HOLDOUT_OVERLAP_ROW_LIMIT = 100

/** A completed plan-v4 result either binds its run's receipt or proves none was published. */
export const HoldoutExposureBindingSchema = z.discriminatedUnion("status", [
  z
    .object({ status: z.literal("not_reached") })
    .strict()
    .readonly(),
  z
    .object({ status: z.literal("recorded"), receipt_digest: DigestSchema })
    .strict()
    .readonly(),
])
export type HoldoutExposureBinding = z.infer<typeof HoldoutExposureBindingSchema>

/** Permanent scope statements carried by every receipt. */
export const HOLDOUT_EXPOSURE_LIMITATIONS = Object.freeze({
  scope: "best_effort_project_local_receipts",
  coverage_limitation: "concurrent_or_untracked_admissions_may_be_absent",
  prior_history: "unknown_outside_observed_receipts",
  actual_workload_reads: "not_measured",
} as const)

/** Interpretation that every view of an exposure receipt must carry unchanged. */
export const HOLDOUT_EXPOSURE_VIEW_LIMITATIONS = Object.freeze({
  scope: HOLDOUT_EXPOSURE_LIMITATIONS.scope,
  coverage_limitation: HOLDOUT_EXPOSURE_LIMITATIONS.coverage_limitation,
  actual_workload_reads: HOLDOUT_EXPOSURE_LIMITATIONS.actual_workload_reads,
  freshness: "not_established",
  independence: "not_established",
  use: "exploratory_advisory",
} as const)

export const HoldoutHistoryReasonCodeSchema = z.enum([
  "entry_limit",
  "invalid_entry",
  "invalid_receipt",
  "read_budget",
  "receipt_limit",
  "time_limit",
  "unavailable_receipt",
])
export type HoldoutHistoryReasonCode = z.infer<typeof HoldoutHistoryReasonCodeSchema>

const ReasonCodesSchema = z
  .array(HoldoutHistoryReasonCodeSchema)
  .refine(
    (codes) => codes.every((code, index) => index === 0 || (codes[index - 1] ?? "") < code),
    "reason codes must be sorted and unique",
  )
  .readonly()

const LimitationShape = {
  scope: z.literal(HOLDOUT_EXPOSURE_VIEW_LIMITATIONS.scope),
  coverage_limitation: z.literal(HOLDOUT_EXPOSURE_VIEW_LIMITATIONS.coverage_limitation),
  actual_workload_reads: z.literal(HOLDOUT_EXPOSURE_VIEW_LIMITATIONS.actual_workload_reads),
  freshness: z.literal(HOLDOUT_EXPOSURE_VIEW_LIMITATIONS.freshness),
  independence: z.literal(HOLDOUT_EXPOSURE_VIEW_LIMITATIONS.independence),
  use: z.literal(HOLDOUT_EXPOSURE_VIEW_LIMITATIONS.use),
} as const

const OverlapRowSchema = z
  .object({
    case_id: z.string().min(1),
    case_fingerprint: DigestSchema,
    prior_run_ids: z.array(DigestSchema).min(1).readonly(),
  })
  .strict()
  .readonly()

/**
 * `admission_reason_codes` are frozen in the receipt when history was observed;
 * `verification_reason_codes` come from re-reading the captured references now.
 * `scan_status` is `scan_complete` only when both lists are empty.
 */
export const HoldoutExposureSummarySchema = z.discriminatedUnion("status", [
  z
    .object({ status: z.literal("not_reached"), ...LimitationShape })
    .strict()
    .readonly(),
  z
    .object({
      status: z.literal("recorded"),
      receipt_digest: DigestSchema,
      scan_status: z.enum(["scan_complete", "scan_incomplete"]),
      admission_reason_codes: ReasonCodesSchema,
      verification_reason_codes: ReasonCodesSchema,
      case_count: z.number().int().positive(),
      captured_reference_count: z.number().int().nonnegative(),
      verified_reference_count: z.number().int().nonnegative(),
      known_overlap_count: z.number().int().nonnegative(),
      distinct_prior_run_count: z.number().int().nonnegative(),
      overlap: z.array(OverlapRowSchema).max(HOLDOUT_OVERLAP_ROW_LIMIT).readonly(),
      detail_truncated: z.boolean(),
      ...LimitationShape,
    })
    .strict()
    .readonly()
    .superRefine((summary, context) => {
      const complete =
        summary.admission_reason_codes.length === 0 &&
        summary.verification_reason_codes.length === 0
      if ((summary.scan_status === "scan_complete") !== complete)
        context.addIssue({ code: "custom", message: "scan status must match its reason codes" })
    }),
])
export type HoldoutExposureSummary = z.infer<typeof HoldoutExposureSummarySchema>

/** Plain-language statements shared by JSON limitations, human output, and report markdown. */
export function holdoutExposureLimitationLines(): readonly string[] {
  return [
    "Held-out exposure receipts are best-effort and project-local; concurrent or untracked admissions may be absent.",
    "Actual workload reads of released held-out material are not measured.",
    "Held-out freshness and cross-run independence are not established; selection_validity is not measured. The gate only records that this run's candidate was predeclared.",
  ]
}

/** Human summary lines; the markdown report renders the same facts with row detail. */
export function formatHoldoutExposureSummary(summary: HoldoutExposureSummary): readonly string[] {
  if (summary.status === "not_reached")
    return ["Held-out exposure: not reached; no exposure receipt or held-out stage was recorded."]
  const codes = (label: string, values: readonly string[]) =>
    values.length === 0 ? "" : `; ${label}: ${values.join(", ")}`
  return [
    `Held-out exposure: recorded (${summary.receipt_digest})`,
    `Prior receipts: ${summary.verified_reference_count} of ${summary.captured_reference_count} captured references verified; bounded history ${summary.scan_status === "scan_complete" ? "complete within its limits" : "incomplete"}${codes("at admission", summary.admission_reason_codes)}${codes("on verification", summary.verification_reason_codes)}`,
    `Known exact overlap: ${summary.known_overlap_count} of ${summary.case_count} held-out cases across ${summary.distinct_prior_run_count} prior runs${summary.scan_status === "scan_incomplete" ? "; overlap in unverified or unobserved history is unknown" : ""}`,
  ]
}

/** Report section; the permanent limitation lines are rendered with the other run limitations. */
export function renderHoldoutExposureMarkdown(summary: HoldoutExposureSummary): string {
  const lines = [
    "## Held-out exposure receipts",
    "",
    ...formatHoldoutExposureSummary(summary).map((line) => `- ${line}`),
  ]
  if (summary.status === "recorded" && summary.overlap.length > 0) {
    // Case IDs are author-chosen labels; JSON quoting keeps them from shaping the markdown.
    lines.push("", "Overlapping held-out cases and the prior runs that received the same material:")
    for (const row of summary.overlap)
      lines.push(`- ${JSON.stringify(row.case_id)}: ${row.prior_run_ids.join(", ")}`)
    if (summary.detail_truncated)
      lines.push(
        "",
        `Showing ${summary.overlap.length} of ${summary.known_overlap_count} overlapping cases.`,
      )
  }
  return `${lines.join("\n")}\n`
}
