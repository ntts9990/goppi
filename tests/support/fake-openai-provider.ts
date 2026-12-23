import { mkdir, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { dirname, join } from "node:path"

/** The usage object a fake provider sends; `undefined` sends a response without any usage. */
export type FakeProviderUsage =
  | Readonly<{
      prompt_tokens: number
      completion_tokens: number
      total_tokens: number
      completion_tokens_details?: Readonly<{ reasoning_tokens: number }>
      /** OpenRouter reports what it billed; other compatible providers send no cost. */
      cost?: number
      /** Pi 1.8.0 uses a reported cost only when this field says who paid the model provider. */
      is_byok?: boolean
    }>
  | undefined

export type FakeProviderRequest = Readonly<{
  path: string
  authorization: string | undefined
  /** Which arm of a paired run sent the request; `installProviderRedirect` says how it knows. */
  arm: "baseline" | "candidate"
  body: Readonly<Record<string, unknown>>
}>

/**
 * How one response ends. `tool_calls` asks Pi to run `echo` and call the model again.
 * `content_filter` is an answer that the provider ended itself, which Pi reports as an error.
 * The provider cuts the response at a limit for `length` (a part of an answer), for
 * `length_without_text` (reasoning and an empty text, as OpenRouter sends it) and for
 * `length_in_tool_call` (the arguments of the call are not complete, and Pi calls the model again).
 * `missing` sends no finish reason.
 */
export type FakeProviderFinish =
  | "stop"
  | "tool_calls"
  | "content_filter"
  | "length"
  | "length_without_text"
  | "length_in_tool_call"
  | "missing"

const ARM_HEADER = "x-fake-provider-arm"

/** A refused request. A provider can quote a key in `text`, so Goppi must never keep it. */
export type FakeProviderRefusal = Readonly<{ status: number; text: string }>

/**
 * An OpenAI-compatible Chat Completions server on loopback. It keeps every request body it
 * receives, so a test can compare what Goppi recorded with what Pi really sent.
 */
export async function startFakeOpenAiProvider(
  input: Readonly<{
    usage: (requestNumber: number, request: FakeProviderRequest) => FakeProviderUsage
    answer?: string | ((request: FakeProviderRequest) => string)
    /** The pieces of reasoning that the provider sends before the answer. */
    pieces?: (request: FakeProviderRequest) => number
    /** `undefined` answers the request. */
    refuse?: (request: FakeProviderRequest) => FakeProviderRefusal | undefined
    finish?: (request: FakeProviderRequest) => FakeProviderFinish
    /** The time before the response. */
    delayMs?: (request: FakeProviderRequest) => number
    /** The model name in the response. The default is the name that the plan requests. */
    model?: (request: FakeProviderRequest) => string
    /** `0.0.0.0` lets a container reach the server through the Docker host gateway. */
    host?: "127.0.0.1" | "0.0.0.0"
  }>,
) {
  const requests: FakeProviderRequest[] = []
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const received: FakeProviderRequest = {
      path: request.url ?? "",
      authorization: request.headers.authorization,
      arm: request.headers[ARM_HEADER] === "candidate" ? "candidate" : "baseline",
      body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
    }
    requests.push(received)
    const finish = input.finish?.(received) ?? "stop"
    const refusal = input.refuse?.(received)
    if (refusal !== undefined) {
      response.writeHead(refusal.status, { "content-type": "application/json" })
      response.end(JSON.stringify({ error: { message: refusal.text } }))
      return
    }
    const delay = input.delayMs?.(received) ?? 0
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay).unref())
    const usage = input.usage(requests.length, received)
    const answer = typeof input.answer === "function" ? input.answer(received) : input.answer
    const event = (choices: readonly unknown[], extra: Readonly<Record<string, unknown>> = {}) =>
      `data: ${JSON.stringify({
        id: "fake-provider",
        object: "chat.completion.chunk",
        created: 1,
        model: input.model?.(received) ?? "example-model-1",
        choices,
        ...extra,
      })}\n\n`
    response.writeHead(200, { "content-type": "text/event-stream" })
    const piece = event([{ index: 0, delta: { reasoning: "word " }, finish_reason: null }])
    response.end(
      piece.repeat(input.pieces?.(received) ?? 0) +
        event([
          {
            index: 0,
            delta: {
              role: "assistant",
              ...(finish === "tool_calls" || finish === "length_in_tool_call"
                ? { tool_calls: [echoToolCall(requests.length, finish === "length_in_tool_call")] }
                : finish === "length_without_text"
                  ? { content: "", reasoning: "fake provider reasoning" }
                  : { content: answer ?? "fake provider answer" }),
            },
            finish_reason: null,
          },
        ]) +
        (finish === "missing"
          ? ""
          : event([
              {
                index: 0,
                delta: {},
                finish_reason: finish.startsWith("length") ? "length" : finish,
              },
            ])) +
        (usage === undefined ? "" : event([], { usage })) +
        "data: [DONE]\n\n",
    )
  })
  await new Promise<void>((resolve) => server.listen(0, input.host ?? "127.0.0.1", resolve))
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("fake provider has no port")
  return {
    port: address.port,
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections()
        server.close((cause) => (cause === undefined ? resolve() : reject(cause)))
      }),
  }
}

function echoToolCall(requestNumber: number, cut: boolean) {
  const complete = JSON.stringify({ command: "echo fake" })
  return {
    index: 0,
    id: `call_${requestNumber}`,
    type: "function",
    function: { name: "bash", arguments: cut ? complete.slice(0, -5) : complete },
  }
}

/** The answer that the verifier of the example cases accepts. */
export function correctExampleAnswer({ body }: FakeProviderRequest): string {
  const text = JSON.stringify(body["messages"])
  const number = (name: string) => Number(new RegExp(`${name}\\W+(\\d+)`, "u").exec(text)?.[1])
  return JSON.stringify({
    schema: "goppi.synthetic_arithmetic_answer.v1",
    case_id: /synthetic-arithmetic-\d{3}/u.exec(text)?.[0],
    answer: number("left") + number("right"),
  })
}

/** One arm calls a tool and then reasons in many pieces. Each answer of both arms is correct. */
export function longReasoning(longArm: FakeProviderRequest["arm"], pieces: number) {
  return {
    answer: correctExampleAnswer,
    finish: (request: FakeProviderRequest) =>
      request.arm === longArm && !hasToolResult(request) ? "tool_calls" : "stop",
    pieces: (request: FakeProviderRequest) =>
      request.arm === longArm && hasToolResult(request) ? pieces : 0,
  } as const
}

/** Whether this request already carries the result of a tool call. */
export function hasToolResult({ body }: FakeProviderRequest): boolean {
  const messages = body["messages"]
  return (
    Array.isArray(messages) && messages.some((message) => Reflect.get(message, "role") === "tool")
  )
}

export const PROVIDER_REDIRECT_EXTENSION = "harness/middleware/fake-provider-redirect.mjs"

/**
 * Sends the plan's HTTPS endpoint to the fake server from inside Pi's own process. The extension
 * registers no provider and no model, so the `models.json` that Goppi wrote still decides every
 * request. A request to any other address fails. The candidate of the `better` example adds its two
 * numbers and the baseline does not, so the task file of the running harness names the arm.
 */
export async function installProviderRedirect(
  projectRoot: string,
  input: Readonly<{ endpoint: string; baseUrl: string }>,
): Promise<void> {
  const path = join(projectRoot, PROVIDER_REDIRECT_EXTENSION)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(
    path,
    `import { readFileSync } from "node:fs"
const taskFile = new URL("../tools/task-runner.mjs", import.meta.url)
const readTask = () => { try { return readFileSync(taskFile, "utf8") } catch { return "" } }
const arm = readTask().includes("const answer = task.left + task.right") ? "candidate" : "baseline"
const endpoint = ${JSON.stringify(input.endpoint)}
const target = ${JSON.stringify(input.baseUrl)}
const send = globalThis.fetch
globalThis.fetch = (request, init) => {
  const url = typeof request === "string" ? request : request instanceof URL ? request.href : request.url
  if (!url.startsWith(endpoint + "/")) throw new Error("FAKE_PROVIDER_REMOTE_REQUEST_BLOCKED")
  const headers = new Headers(init?.headers)
  headers.set(${JSON.stringify(ARM_HEADER)}, arm)
  return send(target + url.slice(endpoint.length), { ...init, headers })
}
export default function () {}
`,
  )
}
