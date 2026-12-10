import type { ExternalVerifierOutcome } from "../../binding/types.js"
import { plannedDisposition, verifierReasonOutcome } from "../../measurement/planned-disposition.js"
import { BaselineCaseExchangeError } from "./errors.js"

type ProjectableReceipt = Readonly<{
  runner: Readonly<{
    attempt_id: string
    request_digest: string
    content_digest: string
    termination_reason: string
    duration_ms: number | null
  }>
}>

type ProjectedRow = Readonly<{
  outcome: Readonly<{
    primary_status: "observed_true" | "observed_false" | "missing"
  }>
}>

type ProjectableObservation = Readonly<{
  manifest: Readonly<{
    artifacts: Readonly<{
      answer: Readonly<{ availability: "private_object" | "digest_only" }>
    }>
  }>
  artifacts: Readonly<{ answer?: unknown }>
}>

export function classifyBaselineOutcome(outcome: ExternalVerifierOutcome | undefined) {
  if (outcome === undefined)
    return {
      primary_status: "missing" as const,
      reason: "no_observed_primary_outcome",
      producer_recorded: true as const,
      independently_regraded: false as const,
    }
  if (outcome.outcome.kind === "binary")
    return {
      primary_status: outcome.outcome.value
        ? ("observed_true" as const)
        : ("observed_false" as const),
      reason: "binary_verifier_outcome",
      producer_recorded: true as const,
      independently_regraded: false as const,
    }
  if (outcome.outcome.kind === "scalar")
    return {
      primary_status: "missing" as const,
      reason: "scalar_not_binary_primary",
      producer_recorded: true as const,
      independently_regraded: false as const,
    }
  let disposition = plannedDisposition(outcome.outcome, outcome.trace_digest)
  if (disposition.kind === "missing" && disposition.reason === "verifier_infra") {
    const routed = verifierReasonOutcome(outcome.outcome.reason)
    disposition = plannedDisposition(
      { kind: outcome.outcome.kind, reason: routed.reason, detail: routed.detail },
      outcome.trace_digest,
    )
  }
  return {
    primary_status:
      disposition.kind === "endpoint_failure" ? ("observed_false" as const) : ("missing" as const),
    reason: `${outcome.outcome.kind}:${outcome.outcome.reason}`,
    producer_recorded: true as const,
    independently_regraded: false as const,
  }
}

export function projectBaselineAttempt(receipt: ProjectableReceipt | undefined) {
  if (receipt === undefined)
    return {
      status: "missing" as const,
      attempt_id: null,
      request_digest: null,
      receipt_digest: null,
      termination_reason: null,
      duration_ms: null,
      local_receipt_content_digest_checked: false,
    }
  return {
    status: "available" as const,
    attempt_id: receipt.runner.attempt_id,
    request_digest: receipt.runner.request_digest,
    receipt_digest: receipt.runner.content_digest,
    termination_reason: receipt.runner.termination_reason,
    duration_ms: receipt.runner.duration_ms,
    local_receipt_content_digest_checked: true,
  }
}

export function projectBaselineAnswer(
  stored: ProjectableObservation | undefined,
  includeAnswers: boolean,
) {
  if (stored === undefined) return { included: false, availability: "missing" as const }
  const available = stored.manifest.artifacts.answer.availability
  if (!includeAnswers)
    return {
      included: false,
      availability:
        available === "private_object"
          ? ("omitted_by_default" as const)
          : ("not_retained" as const),
    }
  if (available !== "private_object" || stored.artifacts.answer === undefined)
    throw new BaselineCaseExchangeError("BASELINE_EXCHANGE_ANSWER_UNAVAILABLE")
  return {
    included: true,
    availability: "included_private" as const,
    value: stored.artifacts.answer,
  }
}

export function countBaselineRows(rows: readonly ProjectedRow[]) {
  return {
    planned: rows.length,
    observed_true: rows.filter((row) => row.outcome.primary_status === "observed_true").length,
    observed_false: rows.filter((row) => row.outcome.primary_status === "observed_false").length,
    missing: rows.filter((row) => row.outcome.primary_status === "missing").length,
  }
}
