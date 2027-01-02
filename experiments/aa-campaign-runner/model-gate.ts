import { mkdtemp, rm } from "node:fs/promises"
import { createServer, type IncomingMessage, request, type ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"

import { digestOf } from "./digest.js"
import type { ModelRequest, UnitReport } from "./provider.js"

/** What every request of a session must look like. */
export type RequestRule = Readonly<{
  model: string
  /** The settings that a request carries, with their values. A request carries no other one. */
  settings: Readonly<Record<string, string | number>>
  /** The most requests that one session may make. */
  requestsPerSession: number
}>
export type GateInput = Readonly<{
  /** The port at which a session expects the model server on 127.0.0.1. */
  port: number
  /** The port of the server that gets the requests. It differs from `port` for a fake model. */
  upstreamPort: number
  rule: RequestRule
  /** The most sessions that may ask the model while the gate is open. */
  sessions: number
  /** Goppi's ids of these sessions, when they are known before the run. */
  attemptIds?: readonly string[]
  /** Finds goppi's id of the attempt whose run directory has this name. */
  attemptOf?: (directoryName: string) => Promise<string | undefined>
}>
export type GateRequest = ModelRequest &
  Readonly<{
    /** Goppi's id of the attempt, from the path of its work directory in the system prompt. */
    attemptId: string
    receivedAt: string
  }>
type Violation = NonNullable<UnitReport["violation"]>

export type ModelGate = Readonly<{
  socketPath: string
  requests: readonly GateRequest[]
  violation(): Violation | null
  close(): Promise<void>
}>

const PATH = "/v1/chat/completions"
/** What Pi puts into every request next to the model, the messages and the settings. */
const STREAM = { stream: true, stream_options: { include_usage: true } }
const TOOL_KEYS = ["tools", "tool_choice", "functions", "function_call", "parallel_tool_calls"]
const REQUEST_LIMIT = 1024 * 1024
const ANSWER_LIMIT = 16 * 1024 * 1024
const TextSchema = z.union([
  z.string(),
  z.array(z.strictObject({ type: z.literal("text"), text: z.string() })),
])
/** The system prompt and one question. A tool call, a tool result or an image has another form. */
const MessagesSchema = z.tuple([
  z.strictObject({ role: z.literal("system"), content: TextSchema }),
  z.strictObject({ role: z.literal("user"), content: TextSchema }),
])
/** The work directory of an attempt of goppi 0.0.5. Its path holds the id. */
const ATTEMPT = /native-attempts\/([0-9a-f]{64})\/work/g
/** The work directory of an attempt of a later goppi. It is outside the project, and hides the id. */
const RUN_DIRECTORY = /\/goppi-\d+\/([0-9a-f]{16})\/w(?![\w.-])/g

/**
 * The only way from the sandbox to the model server. The gate checks each request and passes it on
 * without a change. After the first request or answer that breaks the rule it refuses every
 * request, so nothing more reaches the model. It keeps no text of a request or an answer.
 */
export async function openModelGate(input: GateInput): Promise<ModelGate> {
  const directory = await mkdtemp(join(tmpdir(), "aa-gate-"))
  const socketPath = join(directory, "s")
  const requests: GateRequest[] = []
  let violation: Violation | null = null

  async function handle(incoming: IncomingMessage, response: ServerResponse): Promise<void> {
    const receivedAt = new Date().toISOString()
    const body = await readBody(incoming)
    if (body === undefined) {
      violation ??= { code: "request_too_large", detail: `more than ${REQUEST_LIMIT} bytes` }
      response.destroy()
      return
    }
    // After this step, nothing waits until the request is in the list.
    const attempts = await runDirectories(body, input)
    const checked = violation ?? checkRequest(incoming, body, input, requests, attempts)
    if ("code" in checked) {
      violation = checked
      response.writeHead(403, { "content-type": "text/plain" }).end(checked.code)
      return
    }
    const { attemptId } = checked
    const position = requests.push({ attemptId, receivedAt, ...NO_ANSWER }) - 1
    forward(input.upstreamPort, body, response, (answer) => {
      requests[position] = { attemptId, receivedAt, ...answer }
      if (answer.reasoning)
        violation ??= { code: "reasoning_in_answer", detail: `attempt ${attemptId}` }
    })
  }

  const server = createServer((incoming, response) => {
    handle(incoming, response).catch(() => response.destroy())
  })
  await new Promise<void>((resolve, reject) => {
    server.on("error", reject)
    server.listen(socketPath, resolve)
  })
  return {
    socketPath,
    requests,
    violation: () => violation,
    close: async () => {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
      await rm(directory, { recursive: true, force: true })
    },
  }
}

/** The body of a request, or undefined when it is larger than any request of a session. */
async function readBody(incoming: IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of incoming as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > REQUEST_LIMIT) return undefined
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

/**
 * The attempts of the run directories that a request names, by the name of the directory. A search
 * that fails finds no attempt, so the gate refuses the request.
 */
async function runDirectories(body: Buffer, { attemptOf }: GateInput) {
  const attempts = new Map<string, string | undefined>()
  for (const [, name = ""] of body.toString("utf8").matchAll(RUN_DIRECTORY))
    if (!attempts.has(name)) attempts.set(name, await attemptOf?.(name).catch(() => undefined))
  return attempts
}

function checkRequest(
  { method, url, headers }: Pick<IncomingMessage, "method" | "url" | "headers">,
  body: Buffer,
  { port, rule, sessions, attemptIds }: GateInput,
  earlier: readonly GateRequest[],
  runDirectoryAttempts: ReadonlyMap<string, string | undefined>,
): Violation | Readonly<{ attemptId: string }> {
  const address = `${method} http://${headers.host}${url}`
  if (address !== `POST http://127.0.0.1:${port}${PATH}`)
    return { code: "wrong_address", detail: address.slice(0, 300) }
  const content = parseObject(body.toString("utf8"))
  if (content === undefined) return { code: "unreadable_request", detail: "the body is no object" }

  const tool = TOOL_KEYS.find((key) => Object.hasOwn(content, key))
  if (tool !== undefined) return { code: "tool_in_request", detail: `the request has ${tool}` }
  if (content["model"] !== rule.model)
    return { code: "wrong_model", detail: String(content["model"]).slice(0, 200) }
  const { model: _model, messages, ...settings } = content
  // A map has no value for a name like `__proto__`, and an object has one.
  const found = new Map(Object.entries(settings))
  const wanted = new Map<string, unknown>(Object.entries({ ...STREAM, ...rule.settings }))
  for (const key of new Set([...found.keys(), ...wanted.keys()])) {
    const [value, planned] = [JSON.stringify(found.get(key)), JSON.stringify(wanted.get(key))]
    if (value === planned) continue
    const detail = `${key} is ${value?.slice(0, 100) ?? "missing"}, and the study has ${planned ?? "no such setting"}`
    return { code: "wrong_setting", detail }
  }

  if (!MessagesSchema.safeParse(messages).success)
    return { code: "wrong_messages", detail: "a request has one system prompt and one question" }

  const text = JSON.stringify(messages)
  const attempts = new Set([
    ...[...text.matchAll(ATTEMPT)].map(([, id]) => id),
    // A directory that belongs to no attempt of the run gives undefined, and no session.
    ...[...text.matchAll(RUN_DIRECTORY)].map(([, name = ""]) => runDirectoryAttempts.get(name)),
  ])
  const [attemptId] = attempts
  if (attempts.size !== 1 || attemptId === undefined)
    return { code: "unknown_session", detail: `the request names ${attempts.size} attempts` }
  if (attemptIds !== undefined && !attemptIds.includes(attemptId))
    return { code: "unknown_session", detail: `attempt ${attemptId} is not one of this run` }
  const before = earlier.filter((other) => other.attemptId === attemptId).length
  if (before >= rule.requestsPerSession)
    return { code: "too_many_requests", detail: `attempt ${attemptId} made ${before} before` }
  const others = new Set(earlier.map((other) => other.attemptId)).size
  if (before === 0 && others >= sessions)
    return { code: "too_many_sessions", detail: `attempt ${attemptId} is session ${others + 1}` }
  return { attemptId }
}

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? { ...value }
      : undefined
  } catch {
    return undefined
  }
}

/**
 * Sends the request on, and reports what is known of the answer when the connection closes. When
 * goppi ends a session, the model server stops its answer too.
 */
function forward(
  port: number,
  body: Buffer,
  response: ServerResponse,
  closed: (answer: ModelRequest) => void,
): void {
  const from = performance.now()
  const elapsed = () => Math.round(performance.now() - from)
  const chunks: Buffer[] = []
  let size = 0
  let status: number | null = null
  let firstByteMs: number | null = null
  const headers = { "content-type": "application/json", "content-length": body.length }
  const upstream = request({ host: "127.0.0.1", port, path: PATH, method: "POST", headers })
  upstream.on("response", (answer) => {
    status = answer.statusCode ?? null
    response.writeHead(answer.statusCode ?? 502, {
      "content-type": answer.headers["content-type"] ?? "application/octet-stream",
    })
    answer.on("data", (chunk: Buffer) => {
      firstByteMs ??= elapsed()
      size += chunk.length
      if (size <= ANSWER_LIMIT) chunks.push(chunk)
    })
    answer.on("error", () => response.destroy())
    answer.pipe(response)
  })
  upstream.on("error", () => response.destroy())
  response.on("close", () => {
    upstream.destroy()
    const text = Buffer.concat(chunks).toString("utf8")
    closed({ status, first_byte_ms: firstByteMs, duration_ms: elapsed(), ...readAnswer(text) })
  })
  upstream.end(body)
}

const ChunkSchema = z.object({
  choices: z
    .array(
      z.object({
        delta: z.record(z.string(), z.unknown()).optional(),
        finish_reason: z.string().nullish(),
      }),
    )
    .optional(),
  usage: z.object({ completion_tokens: z.number().int().nonnegative() }).nullish(),
})
type Answer = Pick<
  ModelRequest,
  "finish_reason" | "reasoning" | "answer_characters" | "answer_sha256" | "output_tokens"
>

/** Reads a streamed answer: one JSON object in each `data:` line. The last line can be cut. */
function readAnswer(stream: string): Answer {
  const chunks = stream
    .split("\n")
    .filter((line) => line.startsWith("data: {"))
    .map((line) => ChunkSchema.safeParse(parseObject(line.slice("data: ".length))).data)
  const choices = chunks.flatMap((chunk) => chunk?.choices ?? [])
  const text = (...keys: string[]) =>
    choices.flatMap(({ delta }) => keys.map((key) => delta?.[key] ?? "")).join("")
  const answer = text("content")
  return {
    finish_reason: choices.findLast((choice) => choice.finish_reason)?.finish_reason ?? null,
    reasoning: text("reasoning", "reasoning_content") !== "",
    answer_characters: answer.length,
    answer_sha256: digestOf(answer),
    output_tokens: chunks.findLast((chunk) => chunk?.usage)?.usage?.completion_tokens ?? "unknown",
  }
}
const NO_ANSWER: ModelRequest = {
  status: null,
  first_byte_ms: null,
  duration_ms: null,
  ...readAnswer(""),
}
