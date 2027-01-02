import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { setTimeout as delay } from "node:timers/promises"

/** One made-up answer. Without a field, the answer is complete, immediate and empty. */
export type FakeAnswer = Readonly<{
  text?: string
  /** Reasoning text next to the answer, as a model sends it when its thinking is on. */
  reasoning?: string
  finish?: "stop" | "length"
  /** The answer has no end: the server closes the stream too early, or the connection breaks. */
  cut?: "closed" | "broken"
  /** An HTTP status other than 200 is an outage. */
  status?: number
  delayMs?: number
}>
export type FakeModelInput = Readonly<{
  model: string
  /** The digest that the server lists for the model. */
  digest?: string
  version?: string
  /** The context length of the loaded model. */
  contextLength?: number
  /** Gets the last user message, and the whole request as it arrived. */
  respond: (question: string, request: string) => FakeAnswer
  /** Called for each GET request, with its path. An HTTP status other than 200 is an outage. */
  onQuestion?: (path: string) => number
  /** Called before the model loads. An HTTP status other than 200 is a load that failed. */
  onLoad?: () => number | Promise<number>
  /** Called before the model unloads. */
  onUnload?: () => Promise<void>
  /** How many times `/api/ps` still lists the model after the answer to an unload. */
  listedAfterUnload?: number
}>
export type FakeModel = Readonly<{
  port: number
  /** The path of each request that asked for an answer, a load or an unload. */
  calls: readonly string[]
  loaded(): boolean
  close(): Promise<void>
}>

/** A local server with the addresses of Ollama that the runner uses. No model runs. */
export async function openFakeModel(input: FakeModelInput): Promise<FakeModel> {
  const calls: string[] = []
  let loaded = false
  let leaving = 0
  const entry = { name: input.model, model: input.model, digest: input.digest ?? "0".repeat(64) }

  async function handle(incoming: IncomingMessage, response: ServerResponse): Promise<void> {
    const reply = (value: unknown) =>
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value))
    const text = await readText(incoming)
    const body: Record<string, unknown> = text === "" ? {} : JSON.parse(text)
    const outage = incoming.method === "GET" ? (input.onQuestion?.(`${incoming.url}`) ?? 200) : 200
    if (outage !== 200) return void response.writeHead(outage).end("fake outage")
    if (incoming.url === "/api/tags") return void reply({ models: [entry] })
    if (incoming.url === "/api/ps") {
      const listed = loaded || leaving > 0
      if (leaving > 0) leaving -= 1
      return void reply({
        models: listed ? [{ ...entry, context_length: input.contextLength ?? 0 }] : [],
      })
    }
    if (incoming.url === "/api/version") return void reply({ version: input.version ?? "0.0.0" })
    if (incoming.url === "/api/generate") {
      const step = body["keep_alive"] === 0 ? "unload" : "load"
      if (step === "unload") await input.onUnload?.()
      calls.push(step)
      const status = step === "load" ? ((await input.onLoad?.()) ?? 200) : 200
      if (status !== 200) return void response.writeHead(status).end("fake load failure")
      loaded = step === "load"
      leaving = loaded ? 0 : (input.listedAfterUnload ?? 0)
      return void reply({ model: input.model, done: true, done_reason: step })
    }
    calls.push(String(incoming.url))
    const answer = input.respond(lastQuestion(body["messages"]), text)
    await delay(answer.delayMs ?? 0)
    if (answer.status !== undefined)
      return void response.writeHead(answer.status).end("fake outage")
    response.writeHead(200, { "content-type": "text/event-stream" })
    if (answer.cut === "broken")
      return void response.write(stream(input.model, answer), () => response.destroy())
    response.end(stream(input.model, answer))
  }

  const server = createServer((incoming, response) => {
    handle(incoming, response).catch(() => response.destroy())
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return {
    port: (server.address() as AddressInfo).port,
    calls,
    loaded: () => loaded || leaving > 0,
    close: async () => {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

async function readText(incoming: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of incoming as AsyncIterable<Buffer>) chunks.push(chunk)
  return Buffer.concat(chunks).toString("utf8")
}

/** Pi sends a text as a string or as a list of parts. */
function lastQuestion(messages: unknown): string {
  const list = messages as readonly { role: string; content: string | { text?: string }[] }[]
  const content = list.findLast(({ role }) => role === "user")?.content ?? ""
  return typeof content === "string" ? content : content.map(({ text }) => text ?? "").join("")
}

function stream(model: string, answer: FakeAnswer): string {
  const { text = "", reasoning, finish = "stop", cut } = answer
  const chunk = (part: object) =>
    `data: ${JSON.stringify({ id: "fake", object: "chat.completion.chunk", created: 1, model, ...part })}\n\n`
  const delta = (value: object) => chunk({ choices: [{ index: 0, delta: value }] })
  const start = [
    ...(reasoning === undefined ? [] : [delta({ role: "assistant", reasoning })]),
    delta({ role: "assistant", content: text }),
  ]
  if (cut !== undefined) return start.join("")
  return [
    ...start,
    chunk({ choices: [{ index: 0, delta: {}, finish_reason: finish }] }),
    chunk({
      choices: [],
      usage: {
        prompt_tokens: 1_200,
        completion_tokens: finish === "length" ? 512 : 9,
        total_tokens: 1_209,
      },
    }),
    "data: [DONE]\n\n",
  ].join("")
}
