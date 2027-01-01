import { normalizeSafeIdentifier } from "../binding/safe-identifier.js"
import { canonicalJson } from "../content-addressing/canonical-json.js"
import {
  REDACTED_RESPONSE_MODEL_NAME,
  RESPONSE_MODEL_NAME_LIMIT,
  type ResponseModelRecord,
  type SelectedModel,
  type SelectedModelRecord,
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

/**
 * The models that Pi named in the assistant messages of one attempt, or `undefined` when there is
 * no message with a provider and model name. Models are counted before redaction so two different
 * hidden models count as two, and `other_than_plan` compares raw names against `plan` when given.
 */
export function recordPiSelectedModel(
  messages: readonly Readonly<{ provider: string; model: string }>[],
  plan?: SelectedModel,
): SelectedModelRecord | undefined {
  if (messages.length === 0) return undefined
  const models = new Map<
    string,
    SelectedModel & { messages: number; plan_match?: "plan" | "other" }
  >()
  let otherThanPlan = false
  for (const message of messages) {
    const matchesPlan =
      plan !== undefined && message.provider === plan.provider && message.model === plan.model
    if (plan !== undefined && !matchesPlan) otherThanPlan = true
    const key = canonicalJson([message.provider, message.model])
    const existing = models.get(key)
    if (existing !== undefined) {
      existing.messages += 1
      continue
    }
    models.set(key, {
      provider: normalizeSafeIdentifier(message.provider),
      model: normalizeSafeIdentifier(message.model),
      messages: 1,
      ...(plan === undefined ? {} : { plan_match: matchesPlan ? "plan" : "other" }),
    })
  }
  return {
    messages: messages.length,
    model_count: models.size,
    models: [...models.values()].slice(0, RESPONSE_MODEL_NAME_LIMIT),
    ...(otherThanPlan ? { other_than_plan: true as const } : {}),
  }
}
