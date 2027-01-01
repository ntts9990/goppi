import {
  PI_DECLARED_MODEL_SCHEMA,
  type PiDeclaredModel,
  type PiRequestApi,
  type PiTokenPrices,
} from "../../src/contracts/pi-declared-model.js"
import { OPENAI_COMPATIBLE_PROVIDER } from "../../src/contracts/pi-provider.js"

/**
 * Neutral provider selection shared by tests. No vendor is named, defaulted or guessed anywhere in
 * Goppi; tests pick explicit synthetic identifiers to prove that user-selected values flow through
 * every plan, policy, profile and receipt.
 */
export const EXAMPLE_PROVIDER = "example-provider"
export const EXAMPLE_MODEL = "example-model-1"
export const EXAMPLE_SECOND_MODEL = "example-model-2"
export const EXAMPLE_CREDENTIAL_ENV = "EXAMPLE_PROVIDER_API_KEY"
export const EXAMPLE_SECOND_CREDENTIAL_ENV = "EXAMPLE_SECOND_API_KEY"
/** Synthetic HTTPS endpoint on a reserved documentation hostname; no test contacts it. */
export const EXAMPLE_ENDPOINT = "https://api.example-provider.test/v1"
export const EXAMPLE_ENDPOINT_AUTHORITY = "api.example-provider.test:443"
export const EXAMPLE_COMPAT_ENDPOINT = "https://compat.example-provider.test:8443/api/openai/v1"
export const EXAMPLE_COMPAT_ENDPOINT_AUTHORITY = "compat.example-provider.test:8443"

/** What a user declares about the synthetic model: its prices, its API, whether it takes a level and images. */
export function exampleDeclaredModel(
  input: Readonly<{
    prices?: PiTokenPrices
    reasoning?: boolean
    api?: PiRequestApi
    images?: boolean
  }> = {},
): PiDeclaredModel {
  return {
    schema: PI_DECLARED_MODEL_SCHEMA,
    token_prices_usd_per_million: input.prices ?? {
      input: 0.6,
      output: 2.2,
      cache_read: 0.1,
      cache_write: 0,
    },
    ...(input.api === undefined ? {} : { request_api: input.api }),
    ...(input.reasoning === true ? { reasoning_request_field: "reasoning_effort" } : {}),
    ...(input.images === true ? { input_types: ["text", "image"] } : {}),
  }
}

export const PI_SELECTION = {
  provider: EXAMPLE_PROVIDER,
  model: EXAMPLE_MODEL,
  credentialEnvName: EXAMPLE_CREDENTIAL_ENV,
} as const

export const COMPAT_SELECTION = {
  provider: OPENAI_COMPATIBLE_PROVIDER,
  model: EXAMPLE_MODEL,
  credentialEnvName: EXAMPLE_CREDENTIAL_ENV,
  endpoint: EXAMPLE_COMPAT_ENDPOINT,
} as const

/** A model that Pi can load under the synthetic provider during local transport tests. */
export function syntheticPiModel(maxTokens: number) {
  return {
    id: EXAMPLE_MODEL,
    name: "Synthetic loopback model",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens,
    compat: { supportsStore: false, maxTokensField: "max_tokens" },
  }
}
