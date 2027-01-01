import { describe, expect, it } from "vitest"

import { classifyPiErrorText } from "../../src/runner/pi-provider-error.js"

const UNKNOWN = { kind: "unknown", status_code: null }

describe("the kind and the status code of Pi's error text", () => {
  // The texts are the forms that Pi 1.8.0 writes for its APIs.
  it.each([
    ['401: {"message":"Incorrect API key provided"}', "authentication", 401],
    ["403 status code (no body)", "authentication", 403],
    ['402 {"error":{"message":"no credit"}}', "payment_required", 402],
    ["404 page not found", "not_found", 404],
    ["OpenAI API error (429): You exceeded your quota", "rate_limited", 429],
    ["openai_compatible API error (400): bad request", "request_rejected", 400],
    ["Mistral API error (422): bad request", "request_rejected", 422],
    ["Azure OpenAI API error (503): busy", "provider_failure", 503],
    ['529 {"type":"error","error":{"type":"overloaded_error"}}', "provider_failure", 529],
    ['{"error":{"code":403,"message":"denied"}}', "authentication", 403],
    ["408: slow", "timeout", 408],
  ])("reads the status of %s", (text, kind, status_code) => {
    expect(classifyPiErrorText(text)).toEqual({ kind, status_code })
  })

  it.each([
    ["Request timed out.", "timeout"],
    ["Mistral response headers timed out after 1000ms", "timeout"],
    ["Connection error.", "connection_failed"],
    ["Connection error.: connect ECONNREFUSED 127.0.0.1:1", "connection_failed"],
    ["fetch failed: other side closed", "connection_failed"],
    ["terminated", "connection_failed"],
    ["Stream ended without finish_reason", "incomplete_response"],
    ["Anthropic stream ended before message_stop", "incomplete_response"],
    ["Google stream ended without a finish reason after receiving 2 chunks", "incomplete_response"],
    ["Provider finish_reason: content_filter", "content_filtered"],
    ["Response incomplete: content_filter", "content_filtered"],
    ["Provider stopped with: SAFETY", "content_filtered"],
    ["incomplete: content_filter", "content_filtered"],
    ["OpenAI Responses stream ended before a terminal response event", "incomplete_response"],
    ["Response incomplete: reasoning_deadline_exceeded", "incomplete_response"],
    ["Response incomplete without a provider reason", "incomplete_response"],
    ["Unknown error (no error details in response)", "incomplete_response"],
    ["server_error: The model failed", "incomplete_response"],
    ["Error Code server_error: The model failed", "incomplete_response"],
    ["rate_limit_exceeded: Slow down", "incomplete_response"],
    ["Error Code rate_limit_exceeded: Slow down", "incomplete_response"],
    ["invalid_prompt: Not allowed", "incomplete_response"],
    ["Error Code another_code: a text", "incomplete_response"],
  ])("reads the fixed start of %s", (text, kind) => {
    expect(classifyPiErrorText(text)).toEqual({ kind, status_code: null })
  })

  it.each([
    "the model answered 401: ok",
    "I saw OpenAI API error (401): no",
    "The OpenAI API error (401): no",
    "error 401: Connection error.",
    " 401: leading space",
    "4010: four digits",
    "401",
    "200: not an error status",
    "600: not an HTTP status",
    "OpenAI API error (200): not an error status",
    "OpenAI API error 401: no parentheses",
    "The connection said: Connection error.",
    "Provider finish_reason: content_filter_off",
    "Provider finish_reason: 401",
    "Response incomplete: see https://example.com",
    "The server_error: was named",
    "another_code: a text",
    '{"error":{"message":"code 401"}}',
    '{"error":{"code":"401"}}',
    '{"error":{"code":401,"message":"cut by an older gop…',
    '{"error":null}',
    '{"code":401}',
    '["401"]',
    "",
    undefined,
    null,
    401,
    { error: { code: 401 } },
  ])("does not guess from %j", (text) => {
    expect(classifyPiErrorText(text)).toEqual(UNKNOWN)
  })

  // A known limit. Pi gives the text of an error in the body of a 200 response as it is, so a text
  // that starts with a number has the same form as Pi's own status code.
  it("cannot tell a text that starts with a number from a status code", () => {
    expect(classifyPiErrorText("512 tokens is the maximum")).toEqual({
      kind: "provider_failure",
      status_code: 512,
    })
  })
})
