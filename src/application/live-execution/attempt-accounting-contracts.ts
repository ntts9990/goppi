import { z } from "zod"

import { PiCostSourceSchema } from "../../contracts/pi-declared-model.js"
import { type ProviderError, ProviderErrorSchema } from "../../contracts/provider-error.js"
import type { AgentRunnerProviderOutage } from "../../runner/agent-runner.js"
import { classifyPiErrorText } from "../../runner/pi-provider-error.js"

/**
 * Why a provider request failed. goppi 0.0.5 and earlier stored the provider's own text in
 * `error_message`, which can quote a part of the API key. The field is still read, so an old
 * record keeps its digest, but nothing writes it: `recordedProviderError` is what a reader uses.
 */
export const RecordedProviderErrorFields = {
  provider_error: ProviderErrorSchema.optional(),
  error_message: z.string().trim().min(1).max(200).optional(),
} as const

type RecordedProviderErrorCarrier = Readonly<{
  provider_error?: ProviderError | undefined
  error_message?: string | undefined
}>

export function requireOneProviderError(
  record: RecordedProviderErrorCarrier,
  context: z.RefinementCtx,
): void {
  if ((record.provider_error === undefined) === (record.error_message === undefined))
    context.addIssue({
      code: "custom",
      message: "a failed provider request needs either provider_error or the older error_message",
      path: ["provider_error"],
    })
}

/** The kind and the status code of a recorded provider error, also for an older record. */
export function recordedProviderError(record: RecordedProviderErrorCarrier): ProviderError {
  return record.provider_error ?? classifyPiErrorText(record.error_message)
}

/**
 * The provider error of an attempt record. Undefined does not mean that no provider error
 * occurred: a run that goppi stopped records none, and a Claude run names it in `runner_report`.
 */
export function attemptProviderError(
  attempt: Readonly<{
    unknown_cost?: RecordedUnknownAttemptCost | undefined
    runner_unknown_cost?: RecordedUnknownAttemptCost | undefined
    provider_outage?: RecordedProviderErrorCarrier | undefined
  }>,
): ProviderError | undefined {
  // An answer without usage or without cost is an unknown cost too, but no provider error.
  const unknown = attempt.unknown_cost ?? attempt.runner_unknown_cost
  const record = unknown?.kind === "transport_error" ? unknown : attempt.provider_outage
  return record === undefined ? undefined : recordedProviderError(record)
}

const CacheTokensSchema = z
  .object({
    read: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    write: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict()
  .readonly()

export const ObservedUsageSchema = z
  .object({
    input_tokens: z.number().int().nonnegative(),
    output_tokens: z.number().int().nonnegative(),
    total_tokens: z.number().int().nonnegative(),
    pi_reported_cost_usd: z.number().finite().nonnegative(),
    /**
     * Where the cost comes from. Optional and never defaulted: Goppi 0.0.5 and earlier wrote no
     * source, and stored 0 for every attempt at an OpenAI-compatible endpoint (`readPiUsage`).
     */
    cost_source: PiCostSourceSchema.optional(),
    cache_tokens: CacheTokensSchema.optional(),
  })
  .strict()
  .readonly()
  .superRefine((usage, context) => {
    for (const field of ["cache_tokens", "cost_source"] as const) {
      if (field in usage && usage[field] === undefined) {
        context.addIssue({
          code: "custom",
          message: `${field} must be omitted entirely rather than undefined`,
          path: [field],
        })
      }
    }
  })

export const ClaudeObservedUsageSchema = z
  .object({
    input_tokens: z.number().int().nonnegative(),
    output_tokens: z.number().int().nonnegative(),
    total_tokens: z.number().int().nonnegative(),
    runner_reported_cost_usd: z.number().finite().nonnegative(),
    cost_source: z.literal("claude_cli_reported"),
    provider_authentication_verified: z.literal(false),
    provider_billing_verified: z.literal(false),
    cache_tokens: CacheTokensSchema.optional(),
  })
  .strict()
  .readonly()

const TransportAttemptCostSchema = z
  .object({
    kind: z.literal("transport_error"),
    ...RecordedProviderErrorFields,
    completed_assistant_messages: z.literal(0),
    lower_bound: z
      .object({
        input_tokens: z.literal(0),
        output_tokens: z.literal(0),
        total_tokens: z.literal(0),
        pi_reported_cost_usd: z.literal(0),
      })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly()
  .superRefine(requireOneProviderError)

/**
 * An attempt that got an answer but whose cost is unknown, which stops the run before the next
 * attempt. `cost_not_reported`: the tokens are complete and only the cost is a lower bound.
 * `usage_not_reported`: at least one response carried no token usage, so every value is a lower
 * bound, and a 0 means that nothing was reported.
 */
export const UnreportedAttemptCostSchema = z
  .object({
    kind: z.enum(["usage_not_reported", "cost_not_reported"]),
    completed_assistant_messages: z.number().int().min(1),
    lower_bound: z
      .object({
        input_tokens: z.number().int().nonnegative(),
        output_tokens: z.number().int().nonnegative(),
        total_tokens: z.number().int().nonnegative(),
        pi_reported_cost_usd: z.number().finite().nonnegative(),
      })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly()

/**
 * An attempt that goppi ended at its time limit while its first request was open. What it cost is
 * unknown. `at_most` is what the budget counts for it: the size of the request and its output
 * limit, at the token prices of the plan. It is never a reported cost.
 */
export const OpenRequestCostSchema = z
  .object({
    kind: z.literal("open_request"),
    completed_assistant_messages: z.literal(0),
    lower_bound: z
      .object({
        input_tokens: z.literal(0),
        output_tokens: z.literal(0),
        total_tokens: z.literal(0),
        pi_reported_cost_usd: z.literal(0),
      })
      .strict()
      .readonly(),
    at_most: z
      .object({
        input_tokens: z.number().int().nonnegative(),
        output_tokens: z.number().int().nonnegative(),
        cost_usd: z.number().finite().nonnegative(),
      })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly()
export type OpenRequestCost = z.infer<typeof OpenRequestCostSchema>

export const UnknownAttemptCostSchema = z.union([
  TransportAttemptCostSchema,
  UnreportedAttemptCostSchema,
  OpenRequestCostSchema,
])

export const ClaudeUnknownAttemptCostSchema = z
  .object({
    kind: z.literal("transport_error"),
    ...RecordedProviderErrorFields,
    completed_assistant_messages: z.literal(0),
    lower_bound: z
      .object({
        input_tokens: z.literal(0),
        output_tokens: z.literal(0),
        total_tokens: z.literal(0),
        runner_reported_cost_usd: z.literal(0),
        cost_source: z.literal("claude_cli_unreported_transport_lower_bound"),
        provider_billing_verified: z.literal(false),
      })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly()
  .superRefine(requireOneProviderError)

/**
 * The provider error that ended an attempt which had already been billed.
 *
 * It is deliberately not an unknown cost: the completed messages were billed and the usage is
 * observed, so the attempt's cost is measured. What this records is the cause, which nothing
 * else keeps. Without it such an attempt seals as a bare `infra` missing unit that no later
 * reader can tell from a stream goppi could not parse, and the run cannot separate missingness
 * the network caused from missingness the harness caused.
 *
 * The message count is at least one. That is the whole difference from a transport failure,
 * which pins the same count at zero.
 */
export const ProviderOutageSchema = z
  .object({
    ...RecordedProviderErrorFields,
    completed_assistant_messages: z.number().int().min(1),
  })
  .strict()
  .readonly()
  .superRefine(requireOneProviderError)

export function recordedProviderOutage(
  outage: AgentRunnerProviderOutage,
): z.infer<typeof ProviderOutageSchema> {
  return {
    provider_error: outage.providerError,
    completed_assistant_messages: outage.completedAssistantMessages,
  }
}

export type RecordedUnknownAttemptCost =
  | z.infer<typeof UnknownAttemptCostSchema>
  | z.infer<typeof ClaudeUnknownAttemptCostSchema>

/** Observed usage and unknown cost are mutually exclusive; an outage requires a billed attempt. */
export function validateAttemptAccountingExclusivity(
  observation: Readonly<{
    usage?: unknown
    runner_usage?: unknown
    unknown_cost?: unknown
    runner_unknown_cost?: unknown
    provider_outage?: unknown
  }>,
  context: z.RefinementCtx,
): void {
  const usageCount =
    Number(observation.usage !== undefined) + Number(observation.runner_usage !== undefined)
  const unknownCount =
    Number(observation.unknown_cost !== undefined) +
    Number(observation.runner_unknown_cost !== undefined)
  if (usageCount > 1 || unknownCount > 1 || (usageCount > 0 && unknownCount > 0)) {
    context.addIssue({
      code: "custom",
      message: "an attempt cannot report both observed usage and an unknown cost",
      path: ["unknown_cost"],
    })
  }
  // The outage exists to explain a billed attempt that ended early. Without a completed message it
  // would describe a request that never landed, which is a transport failure with its own record.
  const billed =
    usageCount > 0 || UnreportedAttemptCostSchema.safeParse(observation.unknown_cost).success
  if (observation.provider_outage !== undefined && !billed) {
    context.addIssue({
      code: "custom",
      message: "a provider outage must accompany the billed attempt it interrupted",
      path: ["provider_outage"],
    })
  }
}
