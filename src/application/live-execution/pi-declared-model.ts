import { z } from "zod"

import {
  PI_DECLARED_MODEL_SCHEMA,
  type PiCostSource,
  type PiDeclaredModel,
  type PiTokenPrices,
} from "../../contracts/pi-declared-model.js"
import { OPENAI_COMPATIBLE_PROVIDER } from "../../contracts/pi-provider.js"
import type { AgentRunnerUsage } from "../../runner/agent-runner.js"
import type { UnreportedAttemptCost } from "./arm-execution-contracts.js"

/**
 * Supported Pi thinking levels selectable in plans. Omitting the field keeps the historical default
 * `max` for a built-in provider; an OpenAI-compatible endpoint is then sent no level.
 */
export const PI_THINKING_LEVELS = ["low", "high", "max"] as const
export type PiThinkingLevel = (typeof PI_THINKING_LEVELS)[number]
export const PI_DEFAULT_THINKING_LEVEL: PiThinkingLevel = "max"
/** Pi's own name for a session that asks the model for no reasoning level. */
export const PI_NO_THINKING_LEVEL = "off" as const
export type PiLaunchThinkingLevel = PiThinkingLevel | typeof PI_NO_THINKING_LEVEL

/** The fields of a sealed Pi runner that decide its price and its reasoning level. */
export type PiModelRunner = Readonly<{
  profile?: string | undefined
  provider?: string | undefined
  endpoint?: string | undefined
  thinking_level?: PiThinkingLevel | undefined
  declared_model?: PiDeclaredModel | undefined
}>

/** The rule of Pi 1.8.0 (`utils/openrouter-cost.js`), which decides whose reported cost it uses. */
function reportsBilledCost(endpoint: string | undefined): boolean {
  return endpoint?.includes("openrouter.ai") === true
}

/**
 * Whether a run sends a reasoning level to the model. The plan decides this, not the version of
 * Goppi: Pi drops the level of a model that is not declared to accept one, so a plan of Goppi 0.0.5
 * or earlier for an OpenAI-compatible endpoint sent no level even when it set `thinking_level`.
 */
export function piThinkingLevelRequest(
  runner: PiModelRunner,
):
  | Readonly<{ sent: true; level: PiThinkingLevel; source: "plan" | "runner_default" }>
  | Readonly<{ sent: false }> {
  if (runner.provider === OPENAI_COMPATIBLE_PROVIDER) {
    return runner.thinking_level === undefined ||
      runner.declared_model?.reasoning_request_field === undefined
      ? { sent: false }
      : { sent: true, level: runner.thinking_level, source: "plan" }
  }
  return runner.thinking_level === undefined
    ? { sent: true, level: PI_DEFAULT_THINKING_LEVEL, source: "runner_default" }
    : { sent: true, level: runner.thinking_level, source: "plan" }
}

/** What a record states about the reasoning level that the requests of a run carried. */
export const SentThinkingLevelSchema = z.enum([...PI_THINKING_LEVELS, "not_sent"])
export type SentThinkingLevel = z.infer<typeof SentThinkingLevelSchema>

/**
 * `undefined` for a built-in Pi provider, which only old records name. Pi lowered the level of such a
 * run to one that the model accepts, and no record says which one it sent.
 */
export function sentThinkingLevel(runner: PiModelRunner): SentThinkingLevel | undefined {
  if (runner.provider !== OPENAI_COMPATIBLE_PROVIDER) return undefined
  const request = piThinkingLevelRequest(runner)
  return request.sent ? request.level : "not_sent"
}

export function piLaunchThinkingLevel(runner: PiModelRunner): PiLaunchThinkingLevel {
  const request = piThinkingLevelRequest(runner)
  return request.sent ? request.level : PI_NO_THINKING_LEVEL
}

const MAKE_PLAN_AGAIN =
  "Then make a new plan and use a new run alias. No model was called, and no grant was used."

/** A plan that Goppi cannot run as written: it could not keep the cost cap, or send the level. */
export class PiModelDeclarationError extends Error {
  readonly code:
    | "TOKEN_PRICES_REQUIRED"
    | "TOKEN_PRICES_NOT_ACCEPTED"
    | "REASONING_FIELD_REQUIRED"
    | "CASE_COST_LIMIT_REQUIRED"
  readonly remediation: string

  constructor(code: PiModelDeclarationError["code"], message: string, remediation: string) {
    super(message)
    this.name = "PiModelDeclarationError"
    this.code = code
    this.remediation = `${remediation} ${MAKE_PLAN_AGAIN}`
  }
}

/**
 * Refuses a plan before any grant is used when its cost cap or its reasoning level could not take
 * effect. A stored plan that fails this check stays readable.
 */
export function assertPiModelDeclaration(runner: PiModelRunner): void {
  if (runner.provider !== OPENAI_COMPATIBLE_PROVIDER) return
  const pricesDeclared = runner.declared_model?.token_prices_usd_per_million !== undefined
  if (reportsBilledCost(runner.endpoint)) {
    if (pricesDeclared)
      throw new PiModelDeclarationError(
        "TOKEN_PRICES_NOT_ACCEPTED",
        "OpenRouter reports the cost of each response, and Goppi uses that cost. This plan also declares token prices.",
        "Remove token_prices_usd_per_million from runner.declared_model.",
      )
  } else if (!pricesDeclared) {
    throw new PiModelDeclarationError(
      "TOKEN_PRICES_REQUIRED",
      "Goppi cannot keep the cost cap, because this plan gives no token prices and Pi does not know the prices of a model at this endpoint.",
      `Add runner.declared_model.token_prices_usd_per_million with input, output, cache_read and cache_write. Each value is US dollars for one million tokens. For a model that you run yourself and that costs nothing, write 0. declared_model also needs "schema": "${PI_DECLARED_MODEL_SCHEMA}". With goppi config baseline-plan draft, use --token-prices.`,
    )
  }
  if (
    runner.thinking_level !== undefined &&
    runner.declared_model?.reasoning_request_field === undefined
  )
    throw new PiModelDeclarationError(
      "REASONING_FIELD_REQUIRED",
      "This plan sets thinking_level, but it does not declare that the model accepts a reasoning level. Goppi would not send the level.",
      'If the provider documents the reasoning_effort request field for this model, add "reasoning_request_field": "reasoning_effort" to runner.declared_model. If it does not, remove thinking_level.',
    )
}

/**
 * Refuses an evaluation whose case cost limit is 0 when the user declared a price. Every answer would
 * pass its limit after it was paid for, so the run could only spend money. Goppi does not know the
 * price of a model at OpenRouter, where a free model fits a limit of 0.
 */
export function assertCaseCostLimits(
  runner: PiModelRunner,
  cases: readonly Readonly<{ budget: Readonly<{ max_cost_usd: number }> }>[],
): void {
  if (runner.declared_model?.token_prices_usd_per_million === undefined) return
  if (declaresFreeTokens(runner)) return
  if (cases.some(({ budget }) => budget.max_cost_usd <= 0))
    throw new PiModelDeclarationError(
      "CASE_COST_LIMIT_REQUIRED",
      "At least one case has a max_cost_usd of 0, and this model has a price. Goppi would discard every paid answer of that case.",
      "Give each case a budget.max_cost_usd above 0 in the evaluation, then draft and approve the evaluation again. For a model that you run yourself and that costs nothing, declare each token price as 0.",
    )
}

/** A run whose declared prices are all 0 cannot pass a cost cap, not even a cap of 0. */
export function declaresFreeTokens(runner: PiModelRunner): boolean {
  const prices = runner.declared_model?.token_prices_usd_per_million
  return prices !== undefined && Object.values(prices).every((price) => price === 0)
}

export type PiObservedUsage = Readonly<{
  input_tokens: number
  output_tokens: number
  total_tokens: number
  pi_reported_cost_usd: number
  cost_source?: PiCostSource | undefined
  cache_tokens?: Readonly<{ read: number; write: number }> | undefined
}>

/**
 * Decides whether an attempt's cost is known, from what Pi reported and what the plan declares.
 * Declared prices are applied here and not only in Pi, because a harness extension can register the
 * provider again with other prices, and such a price must not lift the cost cap.
 */
export function settlePiUsage(
  runner: PiModelRunner,
  observed: AgentRunnerUsage,
): Readonly<{ usage: PiObservedUsage }> | Readonly<{ unknownCost: UnreportedAttemptCost }> {
  const tokens = {
    input_tokens: observed.inputTokens,
    output_tokens: observed.outputTokens,
    total_tokens: observed.totalTokens,
  }
  const prices = runner.declared_model?.token_prices_usd_per_million
  const costUsd =
    prices === undefined ? observed.reportedCostUsd : declaredCostUsd(prices, observed)
  const unknown = (kind: UnreportedAttemptCost["kind"]) => ({
    unknownCost: {
      kind,
      completed_assistant_messages: observed.completedMessages ?? 1,
      lower_bound: { ...tokens, pi_reported_cost_usd: costUsd },
    },
  })
  if (observed.tokensReported === false) return unknown("usage_not_reported")
  const known = (costSource?: PiCostSource) => ({
    usage: {
      ...tokens,
      pi_reported_cost_usd: costUsd,
      ...(costSource === undefined ? {} : { cost_source: costSource }),
      cache_tokens: observed.cacheTokens,
    },
  })
  if (runner.provider !== OPENAI_COMPATIBLE_PROVIDER) return known()
  if (prices !== undefined) return known("user_declared_token_prices")
  return observed.costFromProvider === true
    ? known("provider_reported")
    : unknown("cost_not_reported")
}

function declaredCostUsd(prices: PiTokenPrices, observed: AgentRunnerUsage): number {
  return (
    (prices.input * observed.inputTokens +
      prices.output * observed.outputTokens +
      prices.cache_read * observed.cacheTokens.read +
      prices.cache_write * observed.cacheTokens.write) /
    1_000_000
  )
}

export type PiUsageReading = Readonly<{
  /** `null` means that the tokens are unknown. */
  tokens: Readonly<Pick<PiObservedUsage, "input_tokens" | "output_tokens" | "total_tokens">> | null
  /** `null` means that the cost is unknown. */
  cost: number | null
  cost_source: PiCostSource | null
  /** What an attempt with an unknown value used at least; `null` when nothing is recorded. */
  lower_bound: Readonly<
    Pick<
      PiObservedUsage,
      "input_tokens" | "output_tokens" | "total_tokens" | "pi_reported_cost_usd"
    >
  > | null
}>

/**
 * Whether a recorded cost of 0 only means that Goppi did not know the price. Goppi 0.0.5 and earlier
 * gave Pi a price of 0 for every model at an OpenAI-compatible endpoint, and stored that 0 as an
 * observed cost. Such a record names no source.
 */
export function isUnpricedZeroCost(
  runner: PiModelRunner,
  costUsd: number,
  source: PiCostSource | undefined,
): boolean {
  return runner.provider === OPENAI_COMPATIBLE_PROVIDER && source === undefined && costUsd === 0
}

/** Where the known part of an incomplete cost comes from. `null` when nothing is known. */
export function partialCostSource(runner: PiModelRunner, atLeastUsd: number): PiCostSource | null {
  if (runner.provider !== OPENAI_COMPATIBLE_PROVIDER || atLeastUsd === 0) return null
  return runner.declared_model?.token_prices_usd_per_million === undefined
    ? "provider_reported"
    : "user_declared_token_prices"
}

/**
 * The one reading of a stored Pi attempt's tokens and cost. The tokens of an attempt without a price
 * are unknown too when all of them are 0, which is what Pi reports without any usage.
 */
export function readPiUsage(
  runner: PiModelRunner,
  attempt: Readonly<{
    usage?: PiObservedUsage | undefined
    unknown_cost?:
      | Readonly<{ kind: string; lower_bound: NonNullable<PiUsageReading["lower_bound"]> }>
      | undefined
  }>,
): PiUsageReading {
  const { usage, unknown_cost: unknown } = attempt
  if (usage === undefined) {
    if (unknown === undefined)
      return { tokens: null, cost: null, cost_source: null, lower_bound: null }
    const { pi_reported_cost_usd: _cost, ...tokens } = unknown.lower_bound
    return {
      tokens: unknown.kind === "cost_not_reported" ? tokens : null,
      cost: null,
      cost_source: partialCostSource(runner, unknown.lower_bound.pi_reported_cost_usd),
      lower_bound: unknown.lower_bound,
    }
  }
  const tokens = {
    input_tokens: usage.input_tokens,
    output_tokens: usage.output_tokens,
    total_tokens: usage.total_tokens,
  }
  if (isUnpricedZeroCost(runner, usage.pi_reported_cost_usd, usage.cost_source))
    return {
      tokens: usage.total_tokens === 0 ? null : tokens,
      cost: null,
      cost_source: null,
      lower_bound: { ...tokens, pi_reported_cost_usd: 0 },
    }
  return {
    tokens,
    cost: usage.pi_reported_cost_usd,
    cost_source: usage.cost_source ?? null,
    lower_bound: null,
  }
}
