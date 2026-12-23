import { describe, expect, it } from "vitest"

import {
  assertCaseCostLimits,
  assertPiModelDeclaration,
  PiModelDeclarationError,
  type PiModelRunner,
  partialCostSource,
  piThinkingLevelRequest,
  readPiUsage,
  sentThinkingLevel,
  settlePiUsage,
} from "../../../src/application/live-execution/pi-declared-model.js"
import { buildPiControlContents } from "../../../src/application/live-execution/pi-profile.js"
import { PiDeclaredModelSchema } from "../../../src/contracts/pi-declared-model.js"
import type { AgentRunnerUsage } from "../../../src/runner/agent-runner.js"
import { COMPAT_SELECTION, exampleDeclaredModel } from "../../support/provider-selection.js"

const FREE = { input: 0, output: 0, cache_read: 0, cache_write: 0 } as const
const PRICES = { input: 1, output: 10, cache_read: 0.1, cache_write: 2 } as const
const RUNNER: PiModelRunner = {
  profile: "pi_1_8_0",
  provider: "openai_compatible",
  endpoint: "https://models.example.com/v1",
  declared_model: exampleDeclaredModel({ prices: PRICES }),
}
const OPENROUTER: PiModelRunner = {
  profile: "pi_1_8_0",
  provider: "openai_compatible",
  endpoint: "https://openrouter.ai/api/v1",
}
const BUILT_IN: PiModelRunner = { profile: "pi_1_3_0", provider: "zai" }
const OBSERVED: AgentRunnerUsage = {
  inputTokens: 1_000,
  outputTokens: 100,
  totalTokens: 1_700,
  reportedCostUsd: 0.5,
  cacheTokens: { read: 500, write: 100 },
  completedMessages: 2,
  tokensReported: true,
  costFromProvider: false,
}

function refusal(runner: PiModelRunner): PiModelDeclarationError | undefined {
  try {
    assertPiModelDeclaration(runner)
    return undefined
  } catch (cause) {
    if (cause instanceof PiModelDeclarationError) return cause
    throw cause
  }
}

describe("declared model facts", () => {
  it("accepts a model only when it states at least one fact, with all four prices", () => {
    const schema = "goppi.pi_declared_model.v1"
    expect(PiDeclaredModelSchema.safeParse({ schema }).success).toBe(false)
    const { cache_write: _omitted, ...three } = PRICES
    for (const prices of [three, { ...PRICES, input: -1 }, { ...PRICES, input: Number.NaN }])
      expect(
        PiDeclaredModelSchema.safeParse({ schema, token_prices_usd_per_million: prices }).success,
      ).toBe(false)
    expect(
      PiDeclaredModelSchema.safeParse({ schema, reasoning_request_field: "thinking" }).success,
    ).toBe(false)
    expect(
      PiDeclaredModelSchema.safeParse({ schema, output_limit_request_field: "max_output_tokens" })
        .success,
    ).toBe(false)
    for (const fact of [
      { token_prices_usd_per_million: FREE },
      { output_limit_request_field: "max_tokens" },
      { output_limit_request_field: "max_completion_tokens" },
    ])
      expect(PiDeclaredModelSchema.safeParse({ schema, ...fact }).success).toBe(true)
  })

  it("refuses a plan whose cost cap or reasoning level could not take effect", () => {
    const { declared_model: _none, ...unpriced } = RUNNER
    expect(refusal(unpriced)).toMatchObject({
      code: "TOKEN_PRICES_REQUIRED",
      message: expect.stringContaining("cannot keep the cost cap"),
      remediation: expect.stringMatching(
        /"schema": "goppi\.pi_declared_model\.v1"[\s\S]*no grant was used/u,
      ),
    })
    expect(refusal({ ...RUNNER, thinking_level: "high" })?.code).toBe("REASONING_FIELD_REQUIRED")
    expect(refusal({ ...OPENROUTER, thinking_level: "high" })?.code).toBe(
      "REASONING_FIELD_REQUIRED",
    )
    expect(refusal({ ...OPENROUTER, declared_model: exampleDeclaredModel() })?.code).toBe(
      "TOKEN_PRICES_NOT_ACCEPTED",
    )
    for (const accepted of [RUNNER, OPENROUTER, BUILT_IN]) expect(refusal(accepted)).toBeUndefined()
  })

  it("refuses a case cost limit of 0 only for a model that has a declared price", () => {
    const cases = [{ budget: { max_cost_usd: 1 } }, { budget: { max_cost_usd: 0 } }]
    expect(() => assertCaseCostLimits(RUNNER, cases)).toThrow(PiModelDeclarationError)
    expect(() => assertCaseCostLimits(RUNNER, cases.slice(0, 1))).not.toThrow()
    const free = { ...RUNNER, declared_model: exampleDeclaredModel({ prices: FREE }) }
    // OpenRouter has free models, and the plan cannot declare a price for one.
    for (const runner of [free, OPENROUTER, BUILT_IN, {}])
      expect(() => assertCaseCostLimits(runner, cases)).not.toThrow()
  })

  it("reports a reasoning level only when the plan makes Pi send one", () => {
    const declared = {
      ...RUNNER,
      declared_model: exampleDeclaredModel({ prices: PRICES, reasoning: true }),
    }
    expect(piThinkingLevelRequest({ ...declared, thinking_level: "high" })).toEqual({
      sent: true,
      level: "high",
      source: "plan",
    })
    expect(sentThinkingLevel(declared)).toBe("not_sent")
    // Goppi 0.0.5 and earlier stored the level and sent none.
    expect(
      sentThinkingLevel({ ...RUNNER, declared_model: undefined, thinking_level: "high" }),
    ).toBe("not_sent")
    expect(piThinkingLevelRequest(BUILT_IN)).toEqual({
      sent: true,
      level: "max",
      source: "runner_default",
    })
    // Pi lowered this level to one that the model accepts, and no record says which.
    expect(sentThinkingLevel(BUILT_IN)).toBeUndefined()
  })

  it("gives Pi no guess for a selection that declares nothing: no price and no context length", () => {
    const { models } = JSON.parse(
      buildPiControlContents({ ...COMPAT_SELECTION, maxTokens: 64 }).modelsContent,
    ).providers.openai_compatible
    expect(models).toEqual([
      {
        id: COMPAT_SELECTION.model,
        name: COMPAT_SELECTION.model,
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1_000_000_000,
        maxTokens: 64,
        compat: { supportsStore: false, maxTokensField: "max_tokens" },
      },
    ])
  })
})

describe("the cost of an attempt", () => {
  it("applies the declared prices, whatever price a harness extension gave to Pi", () => {
    // 1000 × 1 + 100 × 10 + 500 × 0.1 + 100 × 2 = 2250 US dollars for one million.
    expect(settlePiUsage(RUNNER, OBSERVED)).toEqual({
      usage: {
        input_tokens: 1_000,
        output_tokens: 100,
        total_tokens: 1_700,
        pi_reported_cost_usd: expect.closeTo(0.00225, 12),
        cost_source: "user_declared_token_prices",
        cache_tokens: { read: 500, write: 100 },
      },
    })
    expect(
      settlePiUsage(
        { ...RUNNER, declared_model: exampleDeclaredModel({ prices: FREE }) },
        OBSERVED,
      ),
    ).toMatchObject({
      usage: { pi_reported_cost_usd: 0, cost_source: "user_declared_token_prices" },
    })
  })

  it("keeps what is known as a lower bound when the provider reported less", () => {
    expect(settlePiUsage(RUNNER, { ...OBSERVED, tokensReported: false })).toEqual({
      unknownCost: {
        kind: "usage_not_reported",
        completed_assistant_messages: 2,
        lower_bound: {
          input_tokens: 1_000,
          output_tokens: 100,
          total_tokens: 1_700,
          pi_reported_cost_usd: expect.closeTo(0.00225, 12),
        },
      },
    })
    expect(settlePiUsage(OPENROUTER, { ...OBSERVED, reportedCostUsd: 0 })).toMatchObject({
      unknownCost: { kind: "cost_not_reported", lower_bound: { pi_reported_cost_usd: 0 } },
    })
    expect(settlePiUsage(OPENROUTER, { ...OBSERVED, costFromProvider: true })).toMatchObject({
      usage: { pi_reported_cost_usd: 0.5, cost_source: "provider_reported" },
    })
  })

  it("names the source of the known part of a cost, and none when nothing is known", () => {
    expect(partialCostSource(RUNNER, 0.1)).toBe("user_declared_token_prices")
    expect(partialCostSource(OPENROUTER, 0.1)).toBe("provider_reported")
    expect(partialCostSource(RUNNER, 0)).toBeNull()
    expect(partialCostSource(BUILT_IN, 0.1)).toBeNull()
  })

  it("leaves the cost that Pi knows for a built-in provider as it was", () => {
    const settled = settlePiUsage(BUILT_IN, OBSERVED)
    expect(settled).toMatchObject({ usage: { pi_reported_cost_usd: 0.5 } })
    expect("usage" in settled && "cost_source" in settled.usage).toBe(false)
  })

  it("reads a cost of 0 from Goppi 0.0.5 and earlier as unknown", () => {
    const tokens = { input_tokens: 10, output_tokens: 5, total_tokens: 15 }
    const legacy = { ...tokens, pi_reported_cost_usd: 0 }
    expect(readPiUsage(RUNNER, { usage: legacy })).toMatchObject({
      tokens,
      cost: null,
      cost_source: null,
    })
    expect(
      readPiUsage(RUNNER, {
        usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0, pi_reported_cost_usd: 0 },
      }),
    ).toMatchObject({ tokens: null, cost: null })
    expect(readPiUsage(BUILT_IN, { usage: legacy })).toMatchObject({ tokens, cost: 0 })
    expect(
      readPiUsage(RUNNER, { usage: { ...legacy, cost_source: "user_declared_token_prices" } }),
    ).toMatchObject({ tokens, cost: 0, cost_source: "user_declared_token_prices" })
  })
})
