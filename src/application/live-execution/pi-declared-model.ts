import { z } from "zod"

import {
  PI_DECLARED_MODEL_SCHEMA,
  type PiCostSource,
  type PiDeclaredModel,
  type PiInputTypes,
  PiInputTypesSchema,
  type PiRequestApi,
  type PiTokenPrices,
} from "../../contracts/pi-declared-model.js"
import { OPENAI_COMPATIBLE_PROVIDER } from "../../contracts/pi-provider.js"
import type { AgentRunnerUsage } from "../../runner/agent-runner.js"
import type { UnreportedAttemptCost } from "./arm-execution-contracts.js"
import type { OpenRequestCost } from "./attempt-accounting-contracts.js"

/**
 * The levels that the pinned launcher accepts from Goppi. They cannot change: the bytes of the
 * launcher are part of the identity of each stored plan (`NATIVE_PI_PROFILE_IDENTITY_MISMATCH`).
 */
const PI_LAUNCHER_LEVELS = ["low", "high", "max"] as const
type PiLauncherLevel = (typeof PI_LAUNCHER_LEVELS)[number]
/**
 * The reasoning levels selectable in plans, lowest first. Omitting the field keeps the historical
 * default `max` for a built-in provider; an OpenAI-compatible endpoint is then sent no level.
 */
export const PI_THINKING_LEVELS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const
export type PiThinkingLevel = (typeof PI_THINKING_LEVELS)[number]
export const PI_DEFAULT_THINKING_LEVEL: PiThinkingLevel = "max"
/** Pi's own name for a session that asks the model for no reasoning level. */
export const PI_NO_THINKING_LEVEL = "off" as const
/** The level that Pi starts with. The model control maps it to the level of the plan. */
export type PiLaunchThinkingLevel = PiLauncherLevel | typeof PI_NO_THINKING_LEVEL
export const PI_LAUNCH_THINKING_LEVELS = [PI_NO_THINKING_LEVEL, ...PI_LAUNCHER_LEVELS] as const

/** The fields of a sealed Pi runner that decide its price and its reasoning level. */
export type PiModelRunner = Readonly<{
  profile?: string | undefined
  provider?: string | undefined
  endpoint?: string | undefined
  thinking_level?: PiThinkingLevel | undefined
  declared_model?: PiDeclaredModel | undefined
  pi_resources?: Readonly<{ extension_entrypoints: readonly string[] }> | undefined
}>

/** The rule of Pi 1.8.0 (`utils/openrouter-cost.js`), which decides whose reported cost it uses. */
function reportsBilledCost(endpoint: string | undefined): boolean {
  return endpoint?.includes("openrouter.ai") === true
}

/**
 * Whether a Pi run must stop when the harness selects a model or provider other than the plan's.
 * Declared token prices apply to the plan's model only, so Goppi cannot keep the cost cap for
 * another model. OpenRouter reports the provider's billed cost and keeps its stop exception.
 */
export function stopsOnSelectedModelChange(runner: PiModelRunner): boolean {
  return (
    runner.declared_model?.token_prices_usd_per_million !== undefined &&
    !reportsBilledCost(runner.endpoint)
  )
}

/**
 * The API that the requests of a run use. Both arms of a paired run have the one runner of the plan.
 * `undefined` for a built-in Pi provider, which only old records name.
 */
export function sentRequestApi(runner: PiModelRunner): PiRequestApi | undefined {
  return runner.provider === OPENAI_COMPATIBLE_PROVIDER
    ? (runner.declared_model?.request_api ?? "chat_completions")
    : undefined
}

/** The input types that a plan states, or `undefined` for a plan whose requests carry only text. */
export function declaredInputTypes(runner: PiModelRunner): PiInputTypes | undefined {
  return runner.provider === OPENAI_COMPATIBLE_PROVIDER
    ? runner.declared_model?.input_types
    : undefined
}

/** Goppi has no level map for a built-in provider, so its plans keep the levels of the launcher. */
export function acceptsPlanThinkingLevel(
  provider: string | undefined,
  level: string | undefined,
): boolean {
  const accepted: readonly string[] =
    provider === OPENAI_COMPATIBLE_PROVIDER ? PI_THINKING_LEVELS : PI_LAUNCHER_LEVELS
  return level === undefined || accepted.includes(level)
}

/** The issue for a plan that names a level which `acceptsPlanThinkingLevel` does not accept. */
export const BUILT_IN_LEVEL_MESSAGE = `a built-in Pi provider accepts only the levels ${PI_LAUNCHER_LEVELS.join(", ")}`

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
      (sentRequestApi(runner) === "chat_completions" &&
        runner.declared_model?.reasoning_request_field === undefined)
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

/**
 * The level that the launcher gets. `none` is Pi's own `off`, and the launcher accepts neither
 * `minimal`, `medium` nor `xhigh`, so Pi starts with `high` for them. This is never the level of a
 * record: `piThinkingLevelRequest` names the level that is sent.
 */
export function piLaunchThinkingLevel(runner: PiModelRunner): PiLaunchThinkingLevel {
  const request = piThinkingLevelRequest(runner)
  if (!request.sent || request.level === "none") return PI_NO_THINKING_LEVEL
  return PI_LAUNCHER_LEVELS.find((level) => level === request.level) ?? "high"
}

const MAKE_PLAN_AGAIN =
  "Then make a new plan and use a new run alias. No model was called, and no grant was used."

/** A plan that Goppi cannot run as written: it could not keep the cost cap, or send the level. */
export class PiModelDeclarationError extends Error {
  readonly code:
    | "TOKEN_PRICES_REQUIRED"
    | "TOKEN_PRICES_NOT_ACCEPTED"
    | "REASONING_FIELD_REQUIRED"
    | "REQUEST_FIELD_NOT_ACCEPTED"
    | "REQUEST_API_NOT_SUPPORTED"
    | "CASE_COST_LIMIT_REQUIRED"
    | "OUTPUT_LIMIT_TOO_SMALL"
    | "INPUT_TYPES_NOT_VALID"
    | "INPUT_TYPES_NOT_SUPPORTED"
  readonly remediation: string

  constructor(code: PiModelDeclarationError["code"], message: string, remediation: string) {
    super(message)
    this.name = "PiModelDeclarationError"
    this.code = code
    this.remediation = `${remediation} ${MAKE_PLAN_AGAIN}`
  }
}

/**
 * Refuses `input_types` in a plan that cannot use it. This reads the plan before its schema does,
 * because the schema refuses it with no reason that the user sees. A plan without it passes.
 */
export function assertInputTypesUsable(plan: unknown): void {
  const runner = Reflect.get(asObject(plan), "runner") as unknown
  const { profile, provider, declared_model: model, input_types: misplaced } = asObject(runner)
  const { input_types: types } = asObject(model)
  if (types === undefined && misplaced === undefined) return
  if (typeof profile === "string" && profile.startsWith("claude_code"))
    throw new PiModelDeclarationError(
      "INPUT_TYPES_NOT_SUPPORTED",
      "This plan states input_types, but its runner is Claude Code. Goppi does not control which input Claude Code sends to its model.",
      "Remove input_types from the runner. To declare that a model accepts images, use Pi with openai_compatible.",
    )
  if (provider !== OPENAI_COMPATIBLE_PROVIDER)
    throw new PiModelDeclarationError(
      "INPUT_TYPES_NOT_SUPPORTED",
      "This plan states input_types, but its provider is not openai_compatible. Goppi can declare image input only for a model at an HTTPS endpoint that the plan names.",
      "Use the provider openai_compatible with the HTTPS endpoint of your provider, or remove input_types.",
    )
  if (misplaced !== undefined || !PiInputTypesSchema.safeParse(types).success)
    throw new PiModelDeclarationError(
      "INPUT_TYPES_NOT_VALID",
      'The only valid form is "input_types": ["text", "image"] in runner.declared_model.',
      "Write this value there if the provider documents that this model accepts images. For a model that accepts only text, remove input_types.",
    )
}

/** Refuses the value of `--input-types`, which the option parser reads before there is a plan. */
export function assertInputTypesOption(value: string): void {
  if (!PiInputTypesSchema.safeParse(value.split(",")).success)
    throw new PiModelDeclarationError(
      "INPUT_TYPES_NOT_VALID",
      "The only valid value of --input-types is text,image.",
      "Use this value if the provider documents that this model accepts images. For a model that accepts only text, remove --input-types, and the plan then has no input_types.",
    )
}

function asObject(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null ? { ...value } : {}
}

/**
 * Refuses a plan before any grant is used when its cost cap or its reasoning level could not take
 * effect. A stored plan that fails this check stays readable.
 */
export function assertPiModelDeclaration(runner: PiModelRunner): void {
  if (runner.provider !== OPENAI_COMPATIBLE_PROVIDER) return
  const responses = sentRequestApi(runner) === "responses"
  if (responses && reportsBilledCost(runner.endpoint))
    throw new PiModelDeclarationError(
      "REQUEST_API_NOT_SUPPORTED",
      "Goppi cannot keep the cost cap for OpenRouter with the Responses API, because Pi does not read the reported cost there.",
      "Remove request_api from runner.declared_model, or set it to chat_completions.",
    )
  if (
    responses &&
    (runner.declared_model?.reasoning_request_field !== undefined ||
      runner.declared_model?.output_limit_request_field !== undefined)
  )
    throw new PiModelDeclarationError(
      "REQUEST_FIELD_NOT_ACCEPTED",
      "This plan uses the Responses API, but it also names a request field of Chat Completions. The Responses API has fixed names for the reasoning level and the output limit.",
      "Remove reasoning_request_field and output_limit_request_field from runner.declared_model.",
    )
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
    !responses &&
    runner.thinking_level !== undefined &&
    runner.declared_model?.reasoning_request_field === undefined
  )
    throw new PiModelDeclarationError(
      "REASONING_FIELD_REQUIRED",
      "This plan sets thinking_level, but it does not declare that the model accepts a reasoning level. Goppi would not send the level.",
      'If the provider documents the reasoning_effort request field for this model, add "reasoning_request_field": "reasoning_effort" to runner.declared_model. If it does not, remove thinking_level.' +
        (reportsBilledCost(runner.endpoint)
          ? ""
          : " For the Responses API, set request_api to responses instead."),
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

/** The Responses API refuses a smaller output limit, and Pi 1.8.0 raises a smaller one to this. */
const RESPONSES_MIN_OUTPUT_TOKENS = 16

/**
 * Refuses an output limit that the requests would not carry. Pi sends the limit of the case
 * unchanged in every turn, because Goppi gives the model a context window that no input can fill.
 */
export function assertCaseOutputLimits(
  runner: PiModelRunner,
  cases: readonly Readonly<{ budget: Readonly<{ max_tokens: number }> }>[],
): void {
  if (
    sentRequestApi(runner) === "responses" &&
    cases.some(({ budget }) => budget.max_tokens < RESPONSES_MIN_OUTPUT_TOKENS)
  )
    throw new PiModelDeclarationError(
      "OUTPUT_LIMIT_TOO_SMALL",
      "A case has a max_tokens limit below 16. The Responses API accepts 16 or more, and Pi would send 16 instead of your limit.",
      "Set budget.max_tokens of each case to 16 or more in the evaluation, then draft and approve the evaluation again.",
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

/**
 * The most that one open first request can cost at the declared prices. A token has at least one
 * byte, so the input has no more tokens than the printed messages have bytes. Pi sends
 * `maxOutputTokens` in every request. `undefined` without declared prices, with any Pi extension
 * (an extension can enlarge the request after Pi printed it), or for non-finite values: nothing
 * then bounds the cost.
 */
export function openRequestCost(
  runner: PiModelRunner,
  request: Readonly<{ bytes: number; maxOutputTokens: number }>,
): OpenRequestCost | undefined {
  const prices = runner.declared_model?.token_prices_usd_per_million
  if (
    prices === undefined ||
    runner.provider !== OPENAI_COMPATIBLE_PROVIDER ||
    runner.pi_resources === undefined ||
    runner.pi_resources.extension_entrypoints.length > 0 ||
    !Number.isSafeInteger(request.bytes) ||
    request.bytes < 0 ||
    !Number.isSafeInteger(request.maxOutputTokens) ||
    request.maxOutputTokens < 0
  )
    return undefined
  const inputPrice = Math.max(prices.input, prices.cache_read, prices.cache_write)
  const costUsd = (inputPrice * request.bytes + prices.output * request.maxOutputTokens) / 1_000_000
  if (!Number.isFinite(costUsd) || costUsd < 0) return undefined
  return {
    kind: "open_request",
    completed_assistant_messages: 0,
    lower_bound: { input_tokens: 0, output_tokens: 0, total_tokens: 0, pi_reported_cost_usd: 0 },
    at_most: {
      input_tokens: request.bytes,
      output_tokens: request.maxOutputTokens,
      cost_usd: costUsd,
    },
  }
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
