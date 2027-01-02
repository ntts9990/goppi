import { createServer } from "node:http"
import { connect } from "node:net"
import { isAbsolute } from "node:path"
import { createLocalCommandPort } from "../../../src/application/live-execution/command.js"
import { ClaudeAccountRunnerSchema } from "../../../src/application/live-execution/native-claude-account.js"
import { FAKE_CLAUDE_KEY, FAKE_CLAUDE_KEY_VARIABLE } from "./fake-claude-account.js"

const MODEL = "claude-sonnet-4-20250514"

/**
 * A busy machine can need more than ten seconds only to start the CLI, and macOS checks each new copy
 * of a large file at its first start. Tests with a fake CLI use this limit too.
 */
export const REAL_CLAUDE_CASE_TIMEOUT_MS = 60_000

/**
 * Whether the real-CLI tests run. They start the executable itself, so nothing between Goppi and
 * the CLI can block the network: the whole test process must run in a sandbox that does it. See
 * docs/CLAUDE_CODE_VERSIONS.md.
 */
export const CLAUDE_LOOPBACK_ISOLATED = process.env["GOPPI_CLAUDE_LOOPBACK_ISOLATED"] === "1"

/**
 * Starts a provider on 127.0.0.1 and makes the runner as an operator does: `goppi config plan
 * profile` reads the CLI file that `GOPPI_CLAUDE_BIN` names. Goppi then starts that file with the
 * key, the HOME and the flags of a real run. Only `environment` differs: it is the public
 * environment that Goppi gives to the CLI, and it gets the address of this provider.
 */
export async function createClaudeLoopbackProvider(
  environment: Record<string, string>,
  /** Answers every request with this provider error instead of an answer. */
  refusal?: Readonly<{ status: number; type: string; message: string }>,
  /** What the model does in the case with this number, from 1. It answers in every other case. */
  model: (caseNumber: number) => "answers" | "refuses" | "writes_only_text" = () => "answers",
) {
  await assertNoExternalNetwork()
  const runner = await profiledRunner()
  const requests: Readonly<{ path: string; model: string }>[] = []
  // Goppi starts each case in a session of its own.
  const sessions: unknown[] = []
  const server = createServer(async (request, response) => {
    let body = ""
    for await (const chunk of request) body += chunk
    let parsed: { model?: string; stream?: boolean }
    try {
      parsed = JSON.parse(body)
    } catch {
      response.writeHead(400).end()
      return
    }
    const key = request.headers["x-api-key"]
    // After HTTP 404 the CLI asks once more without a stream. A provider refuses that request too.
    const streams = parsed.stream === true || refusal !== undefined
    if (key !== FAKE_CLAUDE_KEY || parsed.model !== MODEL || !streams) {
      response.writeHead(400).end()
      return
    }
    requests.push({ path: request.url ?? "", model: parsed.model })
    const session = request.headers["x-claude-code-session-id"]
    if (!sessions.includes(session)) sessions.push(session)
    const does = model(sessions.indexOf(session) + 1)
    if (refusal !== undefined) {
      const { status, type, message } = refusal
      response.writeHead(status, { "content-type": "application/json" })
      response.end(JSON.stringify({ type: "error", error: { type, message } }))
      return
    }
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
    const event = (type: string, data: unknown) => {
      response.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`)
    }
    const id = `toolu_loopback_${requests.length}`
    event("message_start", {
      type: "message_start",
      message: {
        id: `msg_loopback_${requests.length}`,
        type: "message",
        role: "assistant",
        model: MODEL,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: 11,
          output_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      },
    })
    // A model often thinks and writes text before it uses the tool. The CLI prints each block as
    // its own event, and one progress line for each piece of the thinking. So many lines are over
    // the output limit of a case.
    const blocks = [
      {
        start: { type: "thinking", thinking: "", signature: "" },
        deltas: [
          ...Array.from({ length: 400 }, () => ({
            type: "thinking_delta",
            thinking: "I compute the answer. ",
          })),
          { type: "signature_delta", signature: "c2lnbmF0dXJl" },
        ],
      },
      {
        start: { type: "text", text: "" },
        deltas: [{ type: "text_delta", text: "Here is the answer." }],
      },
      {
        start: { type: "tool_use", id, name: "StructuredOutput", input: {} },
        deltas: [{ type: "input_json_delta", partial_json: JSON.stringify({ answer: "yes" }) }],
      },
    ]
    const sent = { answers: blocks, refuses: [], writes_only_text: blocks.slice(0, 2) }[does]
    const stopReason = { answers: "tool_use", refuses: "refusal", writes_only_text: "end_turn" }[
      does
    ]
    for (const [index, { start, deltas }] of sent.entries()) {
      event("content_block_start", { type: "content_block_start", index, content_block: start })
      for (const delta of deltas)
        event("content_block_delta", { type: "content_block_delta", index, delta })
      event("content_block_stop", { type: "content_block_stop", index })
    }
    event("message_delta", {
      type: "message_delta",
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { output_tokens: 7 },
    })
    event("message_stop", { type: "message_stop" })
    response.end()
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (typeof address !== "object" || address === null) throw new Error("loopback listen failed")
  environment["ANTHROPIC_BASE_URL"] = `http://127.0.0.1:${address.port}`
  return {
    runner,
    requests,
    close: () => {
      delete environment["ANTHROPIC_BASE_URL"]
      return new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      )
    },
  }
}

async function profiledRunner() {
  const executable = process.env["GOPPI_CLAUDE_BIN"]
  if (executable === undefined || !isAbsolute(executable))
    throw new Error("GOPPI_CLAUDE_BIN must be the absolute path of a Claude Code executable")
  const options = {
    "--agent": "claude-account",
    "--executable": executable,
    "--credential-env": FAKE_CLAUDE_KEY_VARIABLE,
    "--model": MODEL,
  }
  const execute = createLocalCommandPort({
    resolveCredential: async () => {
      throw new Error("a profile must not read a key")
    },
  })
  const profile = await execute({
    schema: "goppi.command_request.v1",
    command: "config",
    args: ["plan", "profile", ...Object.entries(options).flat()],
    format: "json",
    host: { kind: "cli", trusted: true, has_ui: false },
    system: {
      cwd: "/",
      env: {},
      node_version: process.version,
      platform: process.platform,
    },
  })
  if (profile.status !== "success") throw new Error(JSON.stringify(profile))
  return ClaudeAccountRunnerSchema.parse(Reflect.get(Object(profile.data), "runner"))
}

async function assertNoExternalNetwork(): Promise<void> {
  const code = await new Promise<string>((resolve) => {
    const socket = connect({ host: "198.51.100.1", port: 80 })
    socket.setTimeout(2_000)
    socket.once("connect", () => {
      socket.destroy()
      resolve("connected")
    })
    socket.once("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? "error"))
    socket.once("timeout", () => {
      socket.destroy()
      resolve("timeout")
    })
  })
  if (!["ENETUNREACH", "EHOSTUNREACH", "EPERM", "EACCES"].includes(code))
    throw new Error(`this process has an external network route (${code})`)
}
