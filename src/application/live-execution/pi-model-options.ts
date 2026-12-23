import { z } from "zod"

import {
  PI_DECLARED_MODEL_SCHEMA,
  type PiDeclaredModel,
  PiDeclaredModelSchema,
} from "../../contracts/pi-declared-model.js"
import { PI_THINKING_LEVELS, type PiThinkingLevel } from "./pi-declared-model.js"

/** The command options that state facts about a model at an OpenAI-compatible endpoint. */
export const PI_MODEL_OPTION_NAMES = [
  "--token-prices",
  "--reasoning-field",
  "--output-limit-field",
  "--thinking-level",
] as const

export const PI_MODEL_OPTION_USAGE =
  "--token-prices input=<usd>,output=<usd>,cache_read=<usd>,cache_write=<usd> (US dollars for one million tokens), --reasoning-field reasoning_effort, --output-limit-field <max_tokens|max_completion_tokens>, and --thinking-level <low|high|max>"

export type PiModelOptions = Readonly<
  Partial<Record<(typeof PI_MODEL_OPTION_NAMES)[number], string>>
>

const PriceTextSchema = z.string().regex(/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/u)

/** The runner fields that the options state, or `undefined` when an option is not valid. */
export function parsePiModelOptions(
  options: PiModelOptions,
): Readonly<{ thinking_level?: PiThinkingLevel; declared_model?: PiDeclaredModel }> | undefined {
  const pricesText = options["--token-prices"]
  const reasoningField = options["--reasoning-field"]
  const outputLimitField = options["--output-limit-field"]
  const level = options["--thinking-level"]
  const prices = pricesText === undefined ? undefined : parseTokenPrices(pricesText)
  const thinkingLevel = z.enum(PI_THINKING_LEVELS).optional().safeParse(level)
  if ((pricesText !== undefined && prices === undefined) || !thinkingLevel.success) return undefined
  const facts = {
    ...(prices === undefined ? {} : { token_prices_usd_per_million: prices }),
    ...(reasoningField === undefined ? {} : { reasoning_request_field: reasoningField }),
    ...(outputLimitField === undefined ? {} : { output_limit_request_field: outputLimitField }),
  }
  const declared = PiDeclaredModelSchema.optional().safeParse(
    Object.keys(facts).length === 0 ? undefined : { schema: PI_DECLARED_MODEL_SCHEMA, ...facts },
  )
  if (!declared.success) return undefined
  return {
    ...(thinkingLevel.data === undefined ? {} : { thinking_level: thinkingLevel.data }),
    ...(declared.data === undefined ? {} : { declared_model: declared.data }),
  }
}

function parseTokenPrices(text: string): Readonly<Record<string, number>> | undefined {
  const entries = text.split(",").map((part) => part.split("="))
  const prices = new Map<string, number>()
  for (const [name, value, ...rest] of entries) {
    const price = PriceTextSchema.safeParse(value)
    if (name === undefined || !price.success || rest.length > 0 || prices.has(name))
      return undefined
    prices.set(name, Number(price.data))
  }
  return Object.fromEntries(prices)
}
