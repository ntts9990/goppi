import { spawn } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { startLoopbackProvider } from "../support/pi-loopback.js"

const PI = resolve("node_modules/.bin/pi")
const REQUESTED = "example-model-1"
const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

/** One answer of a provider that reports `name`, or no name for `null`. */
function answer(name: string | null): string {
  const chunk = (extra: object) =>
    `data: ${JSON.stringify({
      id: "fixture",
      object: "chat.completion.chunk",
      created: 1,
      ...(name === null ? {} : { model: name }),
      ...extra,
    })}\n\n`
  return `${chunk({
    choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }],
  })}${chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}${chunk({
    choices: [],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  })}data: [DONE]\n\n`
}

/** The assistant message that a real Pi prints for one answer. */
async function assistantMessage(name: string | null): Promise<Record<string, unknown>> {
  const root = await mkdtemp(join(tmpdir(), "goppi-pi-response-model-"))
  roots.push(root)
  const provider = await startLoopbackProvider(({ response }) =>
    response.writeHead(200, { "content-type": "text/event-stream" }).end(answer(name)),
  )
  try {
    await writeFile(
      join(root, "provider.mjs"),
      `export default function (pi) {
  pi.registerProvider("fixture", ${JSON.stringify({
    baseUrl: provider.baseUrl,
    api: "openai-completions",
    apiKey: "synthetic-only",
    models: [
      {
        id: REQUESTED,
        name: REQUESTED,
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 8192,
        maxTokens: 128,
      },
    ],
  })})
}
`,
    )
    const child = spawn(
      PI,
      [
        ...["--mode", "json", "--no-session", "--extension", join(root, "provider.mjs")],
        ...["--provider", "fixture", "--model", REQUESTED, "--print", "hello"],
      ],
      {
        cwd: root,
        env: { HOME: root, PATH: process.env["PATH"], PI_OFFLINE: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    )
    let output = ""
    let errors = ""
    child.stdout.on("data", (chunk) => {
      output += String(chunk)
    })
    child.stderr.on("data", (chunk) => {
      errors += String(chunk)
    })
    await new Promise((done) => child.once("close", done))
    const messages = output
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line))
      .filter((event) => event.type === "message_end" && event.message.role === "assistant")
      .map((event) => event.message)
    expect(messages, errors).toHaveLength(1)
    expect(provider.requests[0]?.body).toMatchObject({ model: REQUESTED })
    return messages[0]
  } finally {
    await provider.close()
  }
}

describe("the model name that Pi 1.8.0 passes on", () => {
  it("is there only when the provider reports another name than the requested one", async () => {
    const [other, same, none] = await Promise.all(
      ["served-model-a", REQUESTED, null].map(assistantMessage),
    )
    expect(other).toMatchObject({ model: REQUESTED, responseModel: "served-model-a" })
    // The same name and no name look alike. So "no other name came" is all that Goppi can say.
    expect(same).toMatchObject({ model: REQUESTED })
    expect(same).not.toHaveProperty("responseModel")
    expect(none).not.toHaveProperty("responseModel")
  }, 60_000)

  it("is not checked by Pi", async () => {
    const unsafe = "served\nline\u001b[31m 한국어"
    expect(await assistantMessage(unsafe)).toHaveProperty("responseModel", unsafe)
  }, 60_000)
})
