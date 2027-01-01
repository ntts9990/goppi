import { describe, expect, it } from "vitest"

import {
  countProviderErrors,
  describeProviderError,
  type ProviderErrorCounts,
  ProviderErrorCountsSchema,
  ProviderErrorSchema,
  providerErrorLines,
  providerErrorOfStatus,
} from "../../src/contracts/provider-error.js"

/** Every kind, the codes that give it, whether it can have no code, and its fixed reason. */
const TABLE = [
  ["authentication", [401, 403], false, "the provider refused the API key or its access"],
  ["payment_required", [402], false, "the provider asked for payment or credit"],
  ["not_found", [404], false, "the provider did not find the model or the address"],
  [
    "rate_limited",
    [429],
    false,
    "the provider refused the request because of a rate or usage limit",
  ],
  ["request_rejected", [400, 405, 422, 499], false, "the provider rejected the request"],
  ["provider_failure", [500, 503, 529, 599], false, "the provider had an internal failure"],
  ["timeout", [408], true, "the provider did not respond in time"],
  ["connection_failed", [], true, "the connection to the provider failed"],
  ["incomplete_response", [], true, "the provider response was not a complete model answer"],
  ["content_filtered", [], true, "the content filter of the provider stopped the answer"],
  ["unknown", [], true, "the cause of the provider error is not known"],
] as const

describe("provider error kinds", () => {
  it.each(TABLE)("gives %s its status codes and its reason", (kind, codes, withoutCode, reason) => {
    for (const status_code of codes) {
      expect(providerErrorOfStatus(status_code)).toEqual({ kind, status_code })
      expect(ProviderErrorSchema.parse({ kind, status_code })).toEqual({ kind, status_code })
      expect(describeProviderError({ kind, status_code })).toBe(
        `${reason} (${kind}, status code ${status_code})`,
      )
    }
    expect(ProviderErrorSchema.safeParse({ kind, status_code: null }).success).toBe(withoutCode)
    if (withoutCode)
      expect(describeProviderError({ kind, status_code: null })).toBe(
        `${reason} (${kind}, no status code)`,
      )
  })

  it("accepts no other status, and no kind that contradicts its status", () => {
    for (const status of [0, 200, 399, 600, 401.5, Number.NaN])
      expect(providerErrorOfStatus(status)).toBeUndefined()
    for (const invalid of [
      { kind: "authentication", status_code: 500 },
      { kind: "unknown", status_code: 401 },
      { kind: "timeout", status_code: 504 },
      { kind: "provider_failure", status_code: 600 },
      { kind: "other", status_code: null },
      { kind: "unknown" },
      { kind: "authentication", status_code: "401" },
      { kind: "authentication", status_code: 401, message: "text" },
    ])
      expect(ProviderErrorSchema.safeParse(invalid).success, JSON.stringify(invalid)).toBe(false)
  })
})

describe("provider error counts", () => {
  const unauthorized = { kind: "authentication", status_code: 401 } as const
  const forbidden = { kind: "authentication", status_code: 403 } as const
  const slow = { kind: "timeout", status_code: null } as const
  const slowStatus = { kind: "timeout", status_code: 408 } as const

  it("counts one entry per kind and code, in the same order for every order of the attempts", () => {
    const errors = [slowStatus, forbidden, slow, unauthorized, forbidden]
    const counts = [
      { ...unauthorized, attempts: 1 },
      { ...forbidden, attempts: 2 },
      { ...slow, attempts: 1 },
      { ...slowStatus, attempts: 1 },
    ]
    expect(countProviderErrors(errors)).toEqual(counts)
    expect(countProviderErrors(errors.toReversed())).toEqual(counts)
    expect(ProviderErrorCountsSchema.parse(counts)).toEqual(counts)
    expect(countProviderErrors([])).toBeUndefined()
  })

  it.each([
    ["no entry", []],
    [
      "another order",
      [
        { ...forbidden, attempts: 1 },
        { ...unauthorized, attempts: 1 },
      ],
    ],
    [
      "a repeated entry",
      [
        { ...slow, attempts: 1 },
        { ...slow, attempts: 1 },
      ],
    ],
    ["zero attempts", [{ ...slow, attempts: 0 }]],
    ["a kind that contradicts its code", [{ kind: "unknown", status_code: 401, attempts: 1 }]],
  ])("refuses counts with %s", (_label, counts) => {
    expect(ProviderErrorCountsSchema.safeParse(counts).success).toBe(false)
  })
})

describe("the lines for counted provider errors", () => {
  it("name the usual causes after a status code 400, and only then", () => {
    const lines = (
      kind: "authentication" | "not_found" | "request_rejected",
      status_code: number,
    ) => providerErrorLines([{ kind, status_code, attempts: 3 }])
    const refused = lines("request_rejected", 400)
    expect(refused[1]).toContain("3: the provider rejected the request")
    expect(refused[2]).toContain("--output-limit-field")
    expect(refused[2]).toContain("--reasoning-field")
    expect(refused[2]).toContain("tools only in the Responses API")
    expect(refused[2]).toContain("--request-api responses")
    expect(refused[2]).toContain("does not support for OpenRouter")
    expect(refused[2]).toMatch(/can have one of these causes/u)
    expect(lines("authentication", 401)).toHaveLength(2)
    expect(lines("not_found", 404)).toHaveLength(2)
    expect(lines("request_rejected", 422)).toHaveLength(2)
    expect(providerErrorLines(undefined)).toEqual([])
  })

  it("name the causes that fit the Responses API after a run that used it", () => {
    const lines = providerErrorLines(
      [
        { kind: "not_found", status_code: 404, attempts: 1 },
        { kind: "request_rejected", status_code: 400, attempts: 1 },
      ],
      "responses",
    )
    expect(lines).toHaveLength(5)
    expect(lines[3]).toMatch(/404 can also mean .*--request-api chat_completions/u)
    expect(lines[4]).toMatch(/400 can have one of these causes.*--thinking-level.*--request-api/u)
    expect(lines[4]).toContain("The model does no reasoning")
    expect(lines[4]).not.toMatch(/--reasoning-field|--output-limit-field/u)
  })

  it("name image input only for a plan that declares it, at a status that can mean it", () => {
    const last = (status_code: number, declared = true) =>
      providerErrorLines(
        [{ ...providerErrorOfStatus(status_code), attempts: 1 }] as ProviderErrorCounts,
        "chat_completions",
        declared ? ["text", "image"] : undefined,
      ).at(-1)
    for (const status of [400, 404, 413, 415, 422]) {
      expect(last(status)).toContain("accepts no images")
      expect(last(status, false)).not.toContain("images")
    }
    for (const status of [401, 429, 500]) expect(last(status)).not.toContain("images")
  })

  it("say what a failure in an open stream of the Responses API can be", () => {
    const errors = [{ kind: "incomplete_response", status_code: null, attempts: 1 }] as const
    expect(providerErrorLines(errors, "responses").at(-1)).toContain("because of a rate limit")
    expect(providerErrorLines(errors, "chat_completions")).toHaveLength(2)
  })
})
