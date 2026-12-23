import { describe, expect, it } from "vitest"

import { hasToolResult } from "../../support/fake-openai-provider.js"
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
