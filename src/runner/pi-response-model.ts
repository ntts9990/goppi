import { normalizeSafeIdentifier } from "../binding/safe-identifier.js"
import { canonicalJson } from "../content-addressing/canonical-json.js"
import {
  REDACTED_RESPONSE_MODEL_NAME,
  RESPONSE_MODEL_NAME_LIMIT,
  type ResponseModelRecord,
} from "../contracts/response-model.js"

/**
 * The APIs of Pi 1.8.0 that set `responseModel` when the provider answers with another model name.
 * For each other API the missing field says nothing, so its messages are not checked.
 */
const APIS_THAT_REPORT_ANOTHER_NAME: ReadonlySet<unknown> = new Set([
  "anthropic-messages",
  "openai-completions",
  "pi-messages",
])

/**
 * The other model names in the completed messages of one attempt, or `undefined` when there is no
 * message or when an API in it does not report them. The names are compared before they are made
 * safe, so two different names that Goppi does not store count as two.
 */
export function recordPiResponseModel(
  messages: readonly Readonly<Record<string, unknown>>[],
): ResponseModelRecord | undefined {
  if (messages.length === 0) return undefined
  const names = new Map<string, string>()
  let otherNameMessages = 0
  for (const message of messages) {
    if (!APIS_THAT_REPORT_ANOTHER_NAME.has(message["api"])) return undefined
    const name = message["responseModel"]
    if (name === undefined) continue
    otherNameMessages += 1
    // For `openai-completions`, Pi leaves out a value that is not a string. For the other two APIs
    // it copies the value without a check, so it can be any JSON value.
    names.set(
      canonicalJson(name),
      typeof name === "string" ? normalizeSafeIdentifier(name) : REDACTED_RESPONSE_MODEL_NAME,
    )
  }
  return {
    completed_messages: messages.length,
    other_name_messages: otherNameMessages,
    other_name_count: names.size,
    other_names: [...names.values()].slice(0, RESPONSE_MODEL_NAME_LIMIT),
  }
}
