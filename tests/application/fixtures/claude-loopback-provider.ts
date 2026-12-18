import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtemp, realpath, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { connect } from "node:net"
import { tmpdir } from "node:os"
import { isAbsolute, join } from "node:path"

const FAKE_KEY = "goppi-loopback-canary-not-real"
const MODEL = "claude-sonnet-4-20250514"
const SANDBOX_PROFILE =
  '(version 1)(allow default)(deny network-outbound)(allow network-outbound (remote ip "localhost:*"))'

export async function createClaudeLoopbackProvider(projectRoot: string) {
  let claudeExecutable: string
  if (process.platform === "darwin") {
    const egressProbe = spawnSync(
      "/usr/bin/sandbox-exec",
      ["-p", SANDBOX_PROFILE, "/usr/bin/nc", "-G", "1", "-v", "-z", "198.51.100.1", "80"],
      { encoding: "utf8", timeout: 3_000 },
    )
    if (egressProbe.status !== 1 || !egressProbe.stderr.includes("Operation not permitted"))
      throw new Error("loopback sandbox did not block external egress")
    claudeExecutable = "/opt/homebrew/bin/claude"
  } else if (
    process.platform === "linux" &&
    process.env["GOPPI_CLAUDE_LOOPBACK_ISOLATED"] === "1" &&
    isAbsolute(process.env["GOPPI_CLAUDE_BIN"] ?? "")
  ) {
    await assertLinuxNetworkIsolation()
    claudeExecutable = process.env["GOPPI_CLAUDE_BIN"] as string
  } else {
    throw new Error("isolated Claude loopback execution is unavailable")
  }
  const requests: Readonly<{ path: string; model: string }>[] = []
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
    if (key !== FAKE_KEY || parsed.model !== MODEL || parsed.stream !== true) {
      response.writeHead(400).end()
      return
    }
    requests.push({ path: request.url ?? "", model: parsed.model })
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
    event("content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id, name: "StructuredOutput", input: {} },
    })
    event("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: JSON.stringify({ answer: "yes" }) },
    })
    event("content_block_stop", { type: "content_block_stop", index: 0 })
    event("message_delta", {
      type: "message_delta",
      delta: { stop_reason: "tool_use", stop_sequence: null },
      usage: { output_tokens: 7 },
    })
    event("message_stop", { type: "message_stop" })
    response.end()
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (typeof address !== "object" || address === null) throw new Error("loopback listen failed")
  const configDirectory = await realpath(await mkdtemp(join(tmpdir(), "goppi-claude-loopback-")))
  const executablePath = join(projectRoot, "claude-loopback-wrapper")
  const body = `#!${process.execPath}
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
if (args[0] === "auth" && args[1] === "status") {
  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", configDirectory: process.env.CLAUDE_CONFIG_DIR }) + "\\n");
  process.exit(0);
}
const selected = process.env.CLAUDE_CONFIG_DIR;
if (selected !== ${JSON.stringify(configDirectory)} || process.env.ANTHROPIC_API_KEY) process.exit(9);
const result = spawnSync(${JSON.stringify(process.platform === "darwin" ? "/usr/bin/sandbox-exec" : claudeExecutable)}, ${process.platform === "darwin" ? `["-p", ${JSON.stringify(SANDBOX_PROFILE)}, ${JSON.stringify(claudeExecutable)}, ...args]` : "args"}, {
  stdio: "inherit",
  env: {
    PATH: process.env.PATH || "/usr/bin:/bin",
    HOME: process.env.HOME || selected,
    CLAUDE_CONFIG_DIR: selected,
    ANTHROPIC_API_KEY: ${JSON.stringify(FAKE_KEY)},
    ANTHROPIC_BASE_URL: "http://127.0.0.1:${address.port}",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_UPDATES: "1",
    CI: "1",
  },
});
if (result.error) process.exit(98);
process.exit(result.status ?? 99);
`
  await writeFile(executablePath, body, { mode: 0o700 })
  return {
    configDirectory,
    executable: {
      path: executablePath,
      content_digest: `sha256:${createHash("sha256").update(body).digest("hex")}`,
    },
    requests,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  }
}

async function assertLinuxNetworkIsolation(): Promise<void> {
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
    throw new Error("Linux process has an external network route")
}
