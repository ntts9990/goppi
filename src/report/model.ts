import type { EvaluationClassification } from "../lifecycle/classification.js"
import type { MeasurementReceipt } from "../measurement/receipts.js"

export type RedactedText = Readonly<{
  source_digest: string
  visibility: "redacted"
}>

export type ReportCounts = Readonly<{
  evaluated_stages: number
  stage_case_units: number
  unique_cases:
    | Readonly<{ status: "measured"; value: number }>
    | Readonly<{ status: "not_measured"; limitation: string }>
  planned_primary_pairs: number
  primary_complete_pairs: number
  all_complete_pairs: number
  variant_attempts:
    | Readonly<{ status: "measured"; value: number }>
    | Readonly<{ status: "not_measured"; limitation: string }>
  missing_units: Readonly<{
    total: number
    baseline: number
    candidate: number
    by_reason: Readonly<{
      infra: number
      verifier_infra: number
      exhausted_retries: number
      not_started: number
    }>
  }>
  endpoint_failures: Readonly<{
    total: number
    baseline: number
    candidate: number
    /**
     * `agent_answer` is omitted while zero, as in the sealed receipts, so a report rendered
     * for a run that has none keeps the bytes and digest it had before the reason existed.
     */
    by_reason: Readonly<{ agent_timeout: number; agent_budget: number; agent_answer?: number }>
  }>
}>

export type ReportPayload = Readonly<{
  schema: "goppi.review_report.v1"
  run: Readonly<{
    run_id: string
    result_digest: string
    status: "completed" | "paused" | "stopped"
    classification: EvaluationClassification
    lifecycle_state: string
  }>
  stages: readonly Readonly<{
    stage: string
    stage_input_digest: string
    artifact_digest: string
    artifact_reference: string
    status: "evaluated" | "closed"
    classification: EvaluationClassification
    evidence_digest?: string
    decision_digest?: string
    reason_codes: readonly string[]
  }>[]
  condition_audit: Readonly<{
    status: "measured" | "not_measured"
    entries: readonly Readonly<{
      stage_artifact_digest: string
      status: "pass" | "fail" | "not_measured"
      expected_pairs: number
      audited_pairs: number
      mismatched_pairs: number
    }>[]
  }>
  counts: ReportCounts
  missingness_sensitivity: Readonly<{
    status: "measured" | "not_measured"
    entries: readonly Readonly<{
      stage: string
      result: MeasurementReceipt["missingness_sensitivity"]
    }>[]
  }>
  confirmation_readiness: Readonly<{
    status: "measured" | "not_measured"
    entries: readonly Readonly<{
      stage: string
      result: MeasurementReceipt["confirmation_readiness"]
    }>[]
  }>
  effects: readonly Readonly<{
    stage: string
    claim_digest: string
    read: string
    estimate: number
    interval: Readonly<{ level: number; low: number; high: number }>
  }>[]
  reliability: readonly Readonly<{
    stage: string
    claim_digest: string
    read: string
    score: number
  }>[]
  cost: Readonly<{ status: "measured" | "not_measured"; provider_units: number }>
  time:
    | Readonly<{ status: "not_measured"; limitation: string }>
    | Readonly<{
        status: "measured"
        source: "local_monotonic_clock"
        boundary: "execute_stage_call"
        unit: "microseconds"
        elapsed_us: number
        entries: readonly Readonly<{ stage: string; elapsed_us: number }>[]
      }>
  hard_failures: readonly string[]
  limitations: readonly RedactedText[]
  claim_reads: readonly Readonly<{
    stage: string
    claim_digest: string
    read: string
    kind: string
    method_digest: string
  }>[]
  gate: Readonly<{
    classification: EvaluationClassification
    lifecycle_state: string
    regression_candidate: boolean
    reasons: readonly string[]
  }>
  proposal:
    | Readonly<{ status: "not_requested" }>
    | Readonly<{ status: "available"; proposal_digest: string }>
    | Readonly<{ status: "unavailable"; limitation_digest: string }>
  experimental: Readonly<{
    status: "stable_only" | "experimental_advisory"
    limitation?: string
  }>
  authority: Readonly<{
    human_review: "required"
    merge_authorized: false
    revert_authorized: false
  }>
  human_actions: readonly string[]
}>

export type RenderedReviewReport = Readonly<{
  report: ReportPayload & Readonly<{ content_digest: string }>
  canonical_json: string
  markdown: string
}>
