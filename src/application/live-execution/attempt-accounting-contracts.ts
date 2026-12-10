import { z } from "zod"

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
    cache_tokens: CacheTokensSchema.optional(),
  })
  .strict()
  .readonly()
  .superRefine((usage, context) => {
    if ("cache_tokens" in usage && usage.cache_tokens === undefined) {
      context.addIssue({
        code: "custom",
        message: "cache tokens must be omitted entirely rather than undefined",
        path: ["cache_tokens"],
      })
    }
  })

export const UnknownAttemptCostSchema = z
  .object({
    kind: z.literal("transport_error"),
    /** Bounded and single-line at the source; re-bounded here because this record is durable. */
    error_message: z.string().trim().min(1).max(200),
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
    /** Bounded and single-line at the source; re-bounded here because this record is durable. */
    error_message: z.string().trim().min(1).max(200),
    completed_assistant_messages: z.number().int().min(1),
  })
  .strict()
  .readonly()

/** Observed usage and unknown cost are mutually exclusive; an outage requires observed usage. */
export function validateAttemptAccountingExclusivity(
  observation: Readonly<{ usage?: unknown; unknown_cost?: unknown; provider_outage?: unknown }>,
  context: z.RefinementCtx,
): void {
  if (observation.usage !== undefined && observation.unknown_cost !== undefined) {
    context.addIssue({
      code: "custom",
      message: "an attempt cannot report both observed usage and an unknown cost",
      path: ["unknown_cost"],
    })
  }
  // The outage exists to explain a billed attempt that ended early. Without observed usage it
  // would describe a request that never landed, which is a transport failure with its own record.
  if (observation.provider_outage !== undefined && observation.usage === undefined) {
    context.addIssue({
      code: "custom",
      message: "a provider outage must accompany the observed usage it interrupted",
      path: ["provider_outage"],
    })
  }
}
