import { describe, expect, it } from "vitest"

import { PI_THINKING_LEVELS } from "../../../src/application/live-execution/pi-declared-model.js"
import { type FakeProviderRequest, hasToolResult } from "../../support/fake-openai-provider.js"
import { realPiRequests } from "../../support/pi-provider-requests.js"
import { exampleDeclaredModel } from "../../support/provider-selection.js"

const TIMEOUT_MS = 180_000
/** Pi 1.8.0 selects another reasoning field for each of these addresses when Goppi names none. */
const REASONING_KEYS = ["enable_thinking", "reasoning", "reasoning_effort", "thinking"]
const OUTPUT_LIMIT = 4_096

async function reasoningFields(endpoint: string, level: "low" | "high" | "max" | undefined) {
  const requests = await realPiRequests({
    endpoint,
    ...(level === undefined ? {} : { thinkingLevel: level }),
    declaredModel: exampleDeclaredModel({ reasoning: true }),
  })
  expect(requests).toHaveLength(1)
  return Object.fromEntries(
    Object.entries(requests[0]?.body ?? {}).filter(([key]) => REASONING_KEYS.includes(key)),
  )
}

/** Every output limit of each request, under the name of its field. */
async function outputLimits(input: Parameters<typeof realPiRequests>[0]) {
  const requests = await realPiRequests({ maxTokens: OUTPUT_LIMIT, ...input })
  return requests.map(({ body }) =>
    Object.fromEntries(Object.entries(body).filter(([key]) => /^max_.*tokens$/u.test(key))),
  )
}

describe("the reasoning level in the request that a provider receives", () => {
  it(
    "is in reasoning_effort for every address, and absent when the plan names none",
    async () => {
      const [openRouter, zai, deepSeek, other, none] = await Promise.all([
        reasoningFields("https://openrouter.ai/api/v1", "high"),
        reasoningFields("https://api.z.ai/api/paas/v4", "low"),
        reasoningFields("https://api.deepseek.com/v1", "max"),
        reasoningFields("https://models.example.com/v1", "high"),
        reasoningFields("https://api.z.ai/api/paas/v4", undefined),
      ])
      expect(openRouter).toEqual({ reasoning_effort: "high" })
      expect(zai).toEqual({ reasoning_effort: "low" })
      expect(deepSeek).toEqual({ reasoning_effort: "max" })
      expect(other).toEqual({ reasoning_effort: "high" })
      expect(none).toEqual({})
    },
    TIMEOUT_MS,
  )
})

/** A request without the values that Pi makes new for each run: its temporary folder and its UUID. */
function comparable(request: FakeProviderRequest | undefined) {
  return JSON.parse(
    JSON.stringify({ path: request?.path, body: request?.body })
      .replaceAll(/goppi-provider-request-\w+/gu, "ROOT")
      .replaceAll(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gu, "UUID"),
  )
}

const APIS = [
  ["chat_completions", exampleDeclaredModel({ reasoning: true }), "/v1/chat/completions"],
  ["responses", exampleDeclaredModel({ api: "responses" }), "/v1/responses"],
] as const

describe.each(APIS)("each level in %s", (api, declaredModel, path) => {
  it.each(PI_THINKING_LEVELS)(
    "%s is sent unchanged, in the request that Pi sends when it starts with this level",
    async (level) => {
      const input = { thinkingLevel: level, declaredModel }
      const [[mapped], [direct]] = await Promise.all([
        realPiRequests(input),
        realPiRequests({ ...input, startWithLevel: true }),
      ])
      expect(comparable(mapped)).toEqual(comparable(direct))
      expect(mapped?.path.endsWith(path.slice(3))).toBe(true)
      expect(mapped?.body["reasoning_effort"]).toBe(api === "responses" ? undefined : level)
      expect(mapped?.body["reasoning"]).toEqual(api === "responses" ? { effort: level } : undefined)
      expect(mapped?.body["include"]).toEqual(
        api === "responses" && level !== "none" ? ["reasoning.encrypted_content"] : undefined,
      )
    },
    TIMEOUT_MS,
  )
})

describe("a request of the Responses API", () => {
  it(
    "keeps the reasoning over tool turns without a level",
    async () => {
      const requests = await realPiRequests({
        declaredModel: exampleDeclaredModel({ api: "responses" }),
        finish: (request) => (hasToolResult(request) ? "stop" : "tool_calls"),
        reasoning: () => ({ encrypted: "encrypted-1" }),
      })
      expect(requests).toHaveLength(2)
      expect(requests.map(({ body }) => body["reasoning"])).toEqual([undefined, undefined])
      expect(requests[1]?.body["input"]).toContainEqual(
        expect.objectContaining({ type: "reasoning", encrypted_content: "encrypted-1" }),
      )
    },
    TIMEOUT_MS,
  )

  it(
    "has no reasoning field without a level, and never asks the provider to store it",
    async () => {
      const [request] = await realPiRequests({
        declaredModel: exampleDeclaredModel({ api: "responses" }),
      })
      expect(Object.keys(request?.body ?? {}).sort()).toEqual([
        "include",
        "input",
        "max_output_tokens",
        "model",
        "prompt_cache_key",
        "store",
        "stream",
        "tools",
      ])
      expect(request?.body["include"]).toEqual(["reasoning.encrypted_content"])
      expect(request?.body["store"]).toBe(false)
    },
    TIMEOUT_MS,
  )

  it.each([
    [16, 1_000_000],
    [OUTPUT_LIMIT, 10],
  ])(
    "keeps the output limit %i and gives the reasoning back unchanged over five tool turns",
    async (maxTokens, inputTokens) => {
      const answered = (request: FakeProviderRequest) =>
        (request.body["input"] as { type?: string }[]).filter(
          ({ type }) => type === "function_call_output",
        ).length
      const secret = (turn: number) => `encrypted-${turn}-${"x".repeat(2_000)}`
      const requests = await realPiRequests({
        maxTokens,
        declaredModel: exampleDeclaredModel({ api: "responses" }),
        thinkingLevel: "medium",
        usage: {
          prompt_tokens: inputTokens,
          completion_tokens: 15,
          total_tokens: inputTokens + 15,
        },
        finish: (request) => (answered(request) < 5 ? "tool_calls" : "stop"),
        reasoning: (_request, turn) => ({ encrypted: secret(turn), summary: "a summary" }),
      })
      expect(requests).toHaveLength(6)
      expect(requests.map(({ body }) => body["max_output_tokens"])).toEqual(
        Array.from({ length: 6 }, () => maxTokens),
      )
      const returned = ((requests.at(-1)?.body["input"] ?? []) as Record<string, unknown>[])
        .filter(({ type }) => type === "reasoning")
        .map(({ encrypted_content }) => encrypted_content)
      expect(returned).toEqual([1, 2, 3, 4, 5].map(secret))
      expect(JSON.stringify(requests)).not.toContain("a summary")
    },
    TIMEOUT_MS,
  )
})

describe("the output limit in the request that a provider receives", () => {
  it.each([480_000, 520_000])(
    "is the limit of the plan for a prompt of %i characters",
    async (characters) => {
      const prompt = "word ".repeat(characters / 5)
      expect(await outputLimits({ prompt })).toEqual([{ max_tokens: OUTPUT_LIMIT }])
    },
    TIMEOUT_MS,
  )

  it(
    "stays the limit of the plan after a response that reported a very large input",
    async () => {
      const limits = await outputLimits({
        usage: { prompt_tokens: 1_000_000, completion_tokens: 5, total_tokens: 1_000_005 },
        finish: (request) => (hasToolResult(request) ? "stop" : "tool_calls"),
      })
      expect(limits).toEqual([{ max_tokens: OUTPUT_LIMIT }, { max_tokens: OUTPUT_LIMIT }])
    },
    TIMEOUT_MS,
  )

  it.each(["max_tokens", "max_completion_tokens"] as const)(
    "is only in %s when the plan names this field",
    async (field) => {
      const limits = await outputLimits({
        declaredModel: { ...exampleDeclaredModel(), output_limit_request_field: field },
      })
      expect(limits).toEqual([{ [field]: OUTPUT_LIMIT }])
    },
    TIMEOUT_MS,
  )
})
