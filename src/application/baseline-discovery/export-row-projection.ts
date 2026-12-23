import type { ExternalVerifierOutcome } from "../../binding/types.js"
import { plannedDisposition, verifierReasonOutcome } from "../../measurement/planned-disposition.js"
import { mayHideUsage } from "../live-execution/cost-coverage.js"
import { compareCostWithLimit } from "../live-execution/paired-transport-policy.js"
import {
  type PiModelRunner,
  type PiObservedUsage,
  type PiUsageReading,
  readPiUsage,
} from "../live-execution/pi-declared-model.js"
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

/**
 * The usage values of one row, from the one reading that every other surface uses. A price of 0 that
 * the user declared is a known cost of 0. A cost of 0 without a price is unknown.
 */
export function projectBaselinePiUsage(
  runner: PiModelRunner,
  receipt:
    | Readonly<{
        runner_usage?: PiObservedUsage | undefined
        runner_unknown_cost?:
          | Readonly<{ kind: string; lower_bound: NonNullable<PiUsageReading["lower_bound"]> }>
          | undefined
        runner_provider_outage?: unknown
        runner?: Readonly<{ termination_reason: string; exit_code: number | null }>
      }>
    | undefined,
) {
  const reading = readPiUsage(runner, {
    usage: receipt?.runner_usage,
    unknown_cost: receipt?.runner_unknown_cost,
  })
  const atLeast = reading.lower_bound
  const values =
    reading.cost !== null
      ? { ...reading.tokens, pi_reported_cost_usd: reading.cost }
      : atLeast !== null && atLeast.pi_reported_cost_usd > 0
        ? atLeast
        : undefined
  const interrupted =
    receipt?.runner_provider_outage !== undefined ||
    (receipt?.runner !== undefined &&
      mayHideUsage({
        terminationReason: receipt.runner.termination_reason,
        exitCode: receipt.runner.exit_code,
      }))
  const cache = {
    cache_read_tokens: receipt?.runner_usage?.cache_tokens?.read ?? null,
    cache_write_tokens: receipt?.runner_usage?.cache_tokens?.write ?? null,
  }
  if (values !== undefined) {
    const { pi_reported_cost_usd: reportedCost, ...tokens } = values
    const lowerBound = atLeast !== null || interrupted
    return {
      status: lowerBound ? ("partial" as const) : ("observed" as const),
      input_tokens: tokens.input_tokens ?? null,
      output_tokens: tokens.output_tokens ?? null,
      total_tokens: tokens.total_tokens ?? null,
      ...cache,
      reported_cost: reportedCost,
      source: reading.cost_source ?? ("pi_reported_runner_usage" as const),
      lower_bound: lowerBound,
    }
  }
  if (reading.tokens !== null)
    return {
      status: "cost_unknown" as const,
      ...reading.tokens,
      ...cache,
      reported_cost: null,
      source: "runner_unknown_cost" as const,
      lower_bound: interrupted,
    }
  const recorded = receipt?.runner_usage !== undefined || atLeast !== null
  return {
    status: recorded ? ("unknown" as const) : ("not_stored_per_case" as const),
    input_tokens: null,
    output_tokens: null,
    total_tokens: null,
    cache_read_tokens: null,
    cache_write_tokens: null,
    reported_cost: null,
    source: recorded
      ? ("runner_unknown_cost" as const)
      : ("product_result_stores_aggregate_only" as const),
    lower_bound: recorded,
  }
}

/**
 * The sum of the rows, checked against the cost in the stored result. A reader adds up the rows and
 * compares exactly, so the total is always their sum, also when the result differs in the last digit.
 * An attempt that ended without an outcome has no row of its own, so its cost is only in the stored
 * result and not in the total. The rows can add up to less than the result, never to more.
 */
export function reconcileBaselineCost(
  rowsUsd: number,
  resultUsd: number,
  everyAttemptHasRow: boolean,
): number {
  const comparison = compareCostWithLimit(rowsUsd, resultUsd)
  if (comparison === "above" || (comparison === "below" && everyAttemptHasRow))
    throw new BaselineCaseExchangeError("BASELINE_EXCHANGE_SOURCE_INVALID")
  return rowsUsd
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
