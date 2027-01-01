import {
  type ProviderError,
  type ProviderErrorKind,
  providerErrorOfStatus,
} from "../contracts/provider-error.js"

/**
 * The places where Pi 1.8.0 writes the HTTP status into its error text. `401: {...}` and `401 ...`
 * come from openai-completions and anthropic-messages. `<name> API error (401): ...` comes from
 * openai-responses and mistral-conversations, where the name is Pi's own or the provider's ID.
 * Each pattern starts at the first character, so a number inside a sentence is never read.
 */
const LEADING_STATUS = /^(\d{3})(?:: | )/u
const NAMED_STATUS =
  /^(?:OpenAI|Azure OpenAI|Mistral|[a-z0-9][a-z0-9._-]{0,63}) API error \((\d{3})\):/u

/** How Pi and the SDKs inside it start an error that has no HTTP status. */
const FIXED_STARTS: readonly (readonly [RegExp, ProviderErrorKind])[] = [
  [/^Request timed out\./u, "timeout"],
  [/^(?:Mistral|Codex SSE) response headers timed out after /u, "timeout"],
  [/^(?:Connection error\.|fetch failed|terminated)/u, "connection_failed"],
  [
    /^(?:Stream|(?:Anthropic|Google|Google Vertex|Mistral|Codex|OpenAI Responses|Azure OpenAI Responses) stream) ended (?:without|before) /u,
    "incomplete_response",
  ],
  // The provider chooses the last word of these, so only the whole text is a fixed phrase.
  [
    /^(?:Provider finish_reason: content_filter|(?:Response )?incomplete: content_filter|Provider stopped with: (?:sensitive|SAFETY))$/u,
    "content_filtered",
  ],
  // openai-responses: a response with the status `incomplete` or `failed`, and an `error` event.
  [
    /^(?:Response incomplete without a provider reason|Unknown error \(no error details in response\)|(?:Response )?incomplete: [a-z_]{1,64})$/u,
    "incomplete_response",
  ],
  // A kind such as `rate_limited` always has a status code, and an open stream has none.
  [
    /^(?:Error Code [a-z_]{1,64}|server_error|rate_limit_exceeded|invalid_prompt): /u,
    "incomplete_response",
  ],
]

/**
 * Reduces the text of an error that Pi reported to a kind and a status code. The text can quote a
 * part of the API key, so no caller may keep it. The same rules read the text that goppi 0.0.5 and
 * earlier stored.
 */
export function classifyPiErrorText(text: unknown): ProviderError {
  if (typeof text === "string") {
    const status =
      LEADING_STATUS.exec(text)?.[1] ?? NAMED_STATUS.exec(text)?.[1] ?? jsonErrorCode(text)
    const byStatus = status === undefined ? undefined : providerErrorOfStatus(Number(status))
    if (byStatus !== undefined) return byStatus
    const kind = FIXED_STARTS.find(([start]) => start.test(text))?.[1]
    if (kind !== undefined) return { kind, status_code: null }
  }
  return { kind: "unknown", status_code: null }
}

/** google-generative-ai reports the JSON body alone, with the HTTP status in `error.code`. */
function jsonErrorCode(text: string): number | undefined {
  if (!text.startsWith("{")) return undefined
  try {
    const body = JSON.parse(text) as { error?: { code?: unknown } | null }
    return typeof body.error?.code === "number" ? body.error.code : undefined
  } catch {
    return undefined
  }
}
