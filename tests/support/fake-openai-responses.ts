import type {
  FakeProviderFinish,
  FakeProviderRequest,
  FakeProviderUsage,
} from "./fake-openai-provider.js"

/** What the fake model reasons before it answers or calls a tool. */
export type FakeReasoning = Readonly<{
  /** The value that the client must send back unchanged. It is sent only if `include` asks for it. */
  encrypted?: string
  /** The summary that the provider writes only for a request that asks for one. */
  summary?: string
}>

/**
 * The event stream of `POST /v1/responses`, in the order and with the fields that the
 * OpenAI client inside Pi 1.8.0 declares and that Pi reads. `content_filter` ends the response as `incomplete` with that reason, `length…` as
 * `incomplete` with `max_output_tokens`, and `missing` closes the stream without a last event.
 */
export function responsesEventStream(
  input: Readonly<{
    requestNumber: number
    request: FakeProviderRequest
    model: string
    answer: string
    finish: FakeProviderFinish
    /** The file that a `tool_calls` response reads. The default is a call of `echo`. */
    readPath: string | undefined
    usage: FakeProviderUsage
    reasoning: FakeReasoning | undefined
    /** The code of a response that ends with `failed`. */
    failureCode: string
    /** How many pieces the provider cuts the summary into. */
    pieces: number
  }>,
): string {
  const { finish, requestNumber: number, usage } = input
  const events: string[] = []
  let sequence = 0
  const send = (type: string, fields: Readonly<Record<string, unknown>>) => {
    events.push(
      `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...fields })}\n\n`,
    )
  }
  const output: unknown[] = []
  const response = (status: string, extra: Readonly<Record<string, unknown>> = {}) => ({
    id: `resp_${number}`,
    object: "response",
    created_at: 1,
    status,
    error: null,
    incomplete_details: null,
    model: input.model,
    output,
    store: input.request.body["store"] ?? true,
    ...extra,
  })
  send("response.created", { response: response("in_progress") })
  send("response.in_progress", { response: response("in_progress") })

  if (input.reasoning !== undefined) {
    const { encrypted, summary } = input.reasoning
    const id = `rs_${number}`
    const index = output.length
    const wantsSummary =
      summary !== undefined && Reflect.get(Object(input.request.body["reasoning"]), "summary")
    const parts = wantsSummary ? [{ type: "summary_text", text: summary }] : []
    send("response.output_item.added", {
      output_index: index,
      item: { id, type: "reasoning", summary: [] },
    })
    if (wantsSummary) {
      const at = { item_id: id, output_index: index, summary_index: 0 }
      send("response.reasoning_summary_part.added", {
        ...at,
        part: { type: "summary_text", text: "" },
      })
      const size = Math.ceil(summary.length / Math.max(1, input.pieces))
      for (let start = 0; start < summary.length; start += size)
        send("response.reasoning_summary_text.delta", {
          ...at,
          delta: summary.slice(start, start + size),
        })
      send("response.reasoning_summary_text.done", { ...at, text: summary })
      send("response.reasoning_summary_part.done", { ...at, part: parts[0] })
    }
    const item = {
      id,
      type: "reasoning",
      summary: parts,
      ...(encrypted === undefined || !asksForEncryptedReasoning(input.request)
        ? {}
        : { encrypted_content: encrypted }),
    }
    output.push(item)
    send("response.output_item.done", { output_index: index, item })
  }

  const cut = finish.startsWith("length")
  if (finish === "tool_calls" || finish === "length_in_tool_call") {
    const read = cut ? undefined : input.readPath
    const name = read === undefined ? "bash" : "read"
    const complete = JSON.stringify(read === undefined ? { command: "echo fake" } : { path: read })
    const text = cut ? complete.slice(0, -5) : complete
    const index = output.length
    const item = {
      id: `fc_${number}`,
      type: "function_call",
      status: "in_progress",
      call_id: `call_${number}`,
      name,
      arguments: "",
    }
    send("response.output_item.added", { output_index: index, item })
    const at = { item_id: item.id, output_index: index }
    send("response.function_call_arguments.delta", { ...at, delta: text })
    send("response.function_call_arguments.done", { ...at, name, arguments: text })
    const done = { ...item, status: cut ? "incomplete" : "completed", arguments: text }
    output.push(done)
    send("response.output_item.done", { output_index: index, item: done })
  } else if (finish !== "length_without_text") {
    const index = output.length
    const id = `msg_${number}`
    const refusal = finish === "refusal"
    const at = { item_id: id, output_index: index, content_index: 0 }
    const part = refusal
      ? { type: "refusal", refusal: input.answer }
      : { type: "output_text", text: input.answer, annotations: [] }
    send("response.output_item.added", {
      output_index: index,
      item: { id, type: "message", status: "in_progress", role: "assistant", content: [] },
    })
    send("response.content_part.added", {
      ...at,
      part: refusal ? { type: "refusal", refusal: "" } : { ...part, text: "" },
    })
    send(refusal ? "response.refusal.delta" : "response.output_text.delta", {
      ...at,
      delta: input.answer,
    })
    if (finish === "missing") return events.join("")
    send(
      refusal ? "response.refusal.done" : "response.output_text.done",
      refusal ? { ...at, refusal: input.answer } : { ...at, text: input.answer },
    )
    send("response.content_part.done", { ...at, part })
    const item = {
      id,
      type: "message",
      status: cut || finish === "content_filter" ? "incomplete" : "completed",
      role: "assistant",
      content: [part],
    }
    output.push(item)
    send("response.output_item.done", { output_index: index, item })
  }

  const reported = usage === undefined ? {} : { usage: responsesUsage(usage) }
  if (cut || finish === "content_filter")
    send("response.incomplete", {
      response: response("incomplete", {
        incomplete_details: { reason: cut ? "max_output_tokens" : "content_filter" },
        ...reported,
      }),
    })
  else if (finish === "failed")
    send("response.failed", {
      response: response("failed", {
        error: { code: input.failureCode, message: "fake provider failure" },
      }),
    })
  else send("response.completed", { response: response("completed", reported) })
  return events.join("")
}

function asksForEncryptedReasoning({ body }: FakeProviderRequest): boolean {
  const include = body["include"]
  return Array.isArray(include) && include.includes("reasoning.encrypted_content")
}

/**
 * OpenAI does not store a response with `store: false`, so it answers 404 when such a request gives
 * back a reasoning item without its encrypted content.
 */
export function refuseUnstoredReasoning({ path, body }: FakeProviderRequest) {
  if (!path.endsWith("/responses") || body["store"] !== false) return undefined
  const items = (body["input"] ?? []) as readonly Readonly<Record<string, unknown>>[]
  const lost = items.find(
    ({ type, encrypted_content }) => type === "reasoning" && typeof encrypted_content !== "string",
  )
  return lost === undefined
    ? undefined
    : {
        status: 404,
        text: `Item with id '${lost["id"]}' not found. Items are not persisted when \`store\` is set to false.`,
      }
}

/** `input_tokens` includes the cached tokens, and `output_tokens` includes the reasoning tokens. */
function responsesUsage(usage: NonNullable<FakeProviderUsage>) {
  return {
    input_tokens: usage.prompt_tokens,
    input_tokens_details: {
      cached_tokens: usage.prompt_tokens_details?.cached_tokens ?? 0,
      cache_write_tokens: usage.prompt_tokens_details?.cache_write_tokens ?? 0,
    },
    output_tokens: usage.completion_tokens,
    output_tokens_details: {
      reasoning_tokens: usage.completion_tokens_details?.reasoning_tokens ?? 0,
    },
    total_tokens: usage.total_tokens,
    ...(usage.cost === undefined ? {} : { cost: usage.cost }),
  }
}
