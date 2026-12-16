import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { isSupportedNodeVersion, supportedNodeText } from "../../scripts/supported-node.mjs"

// Opt-in after build: Node 24, installed Codex and Claude Code, no model turn.
// Exit 0 when both connect, 1 on a failed connection, 2 when a client is missing.
// --report preserves the JSON result; all client settings live in disposable temp directories.
const options = parseOptions(process.argv.slice(2))
assert.ok(isSupportedNodeVersion(process.version), `use ${supportedNodeText}`)
const temporaryRoot = await mkdtemp(join(tmpdir(), "goppi-agent-clients-"))
const home = join(temporaryRoot, "home")
const codexHome = join(temporaryRoot, "codex")
const claudeConfig = join(temporaryRoot, "claude")
await Promise.all([mkdir(home), mkdir(codexHome), mkdir(claudeConfig)])

const environment = {
  ...process.env,
  HOME: home,
  CODEX_HOME: codexHome,
  CLAUDE_CONFIG_DIR: claudeConfig,
  XDG_CONFIG_HOME: join(temporaryRoot, "xdg-config"),
  XDG_DATA_HOME: join(temporaryRoot, "xdg-data"),
  XDG_CACHE_HOME: join(temporaryRoot, "xdg-cache"),
}
for (const name of [
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "EXAMPLE_PROVIDER_API_KEY",
]) {
  delete environment[name]
}

const report = {
  schema: "goppi.agent_client_compatibility.v1",
  model_calls: false,
  client_config: "isolated temporary directories",
  goppi_bin: options.bin,
  project: options.project,
  clients: {},
}
const READ_TOOLS = [
  "goppi_get_execution_state",
  "goppi_get_run",
  "goppi_get_task",
  "goppi_get_world_check",
  "goppi_inspect_project",
  "goppi_list_runs",
  "goppi_list_tasks",
  "goppi_validate_plan",
]

try {
  report.clients.claude = await checkClaude(environment, options)
  report.clients.codex = await checkCodex(environment, options)
} finally {
  await rm(temporaryRoot, { recursive: true })
}

const output = `${JSON.stringify(report, null, 2)}\n`
if (options.report !== undefined) await writeFile(options.report, output)
process.stdout.write(output)
if (Object.values(report.clients).some((client) => client.status === "missing"))
  process.exitCode = 2
else if (Object.values(report.clients).some((client) => client.status !== "connected"))
  process.exitCode = 1

function parseOptions(argv) {
  const values = new Map()
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index]
    const value = argv[index + 1]
    if (!["--bin", "--project", "--report"].includes(key) || !value || values.has(key)) {
      throw new Error(
        "usage: node tests/e2e/agent-client-compatibility.mjs [--bin path] [--project path] [--report path]",
      )
    }
    values.set(key, value)
  }
  return {
    bin: resolve(values.get("--bin") ?? "dist/cli.mjs"),
    project: resolve(values.get("--project") ?? "."),
    report: values.has("--report") ? resolve(values.get("--report")) : undefined,
  }
}

async function checkClaude(env, { bin, project }) {
  const version = await run("claude", ["--version"], env)
  if (version.missing) return { status: "missing", reason: "claude binary not found" }
  if (version.exitCode !== 0) return { status: "failed", reason: "claude --version failed" }

  const add = await run(
    "claude",
    [
      "mcp",
      "add",
      "-s",
      "local",
      "goppi",
      "--",
      process.execPath,
      bin,
      "mcp",
      "--project",
      project,
    ],
    env,
  )
  if (add.exitCode !== 0) {
    return {
      status: "failed",
      version: version.stdout.trim(),
      reason: "claude mcp add failed",
      detail: clip(add.stderr || add.stdout),
    }
  }
  const get = await run("claude", ["mcp", "get", "goppi"], env)
  return {
    status: /Status:\s*[^\n]*Connected/i.test(get.stdout) ? "connected" : "failed",
    version: version.stdout.trim(),
    health_check_exit_code: get.exitCode,
    health_check_timed_out: get.timedOut,
    requested_protocol: requestedProtocol(get.stdout),
    health_check: clip(get.stdout),
    ...(get.stderr ? { stderr: clip(get.stderr) } : {}),
  }
}

async function checkCodex(env, { bin, project }) {
  const version = await run("codex", ["--version"], env)
  if (version.missing) return { status: "missing", reason: "codex binary not found" }
  if (version.exitCode !== 0) return { status: "failed", reason: "codex --version failed" }

  const add = await run(
    "codex",
    ["mcp", "add", "goppi", "--", process.execPath, bin, "mcp", "--project", project],
    env,
  )
  if (add.exitCode !== 0) {
    return {
      status: "failed",
      version: version.stdout.trim(),
      reason: "codex mcp add failed",
      detail: clip(add.stderr || add.stdout),
    }
  }
  try {
    const status = await codexAppServerStatus(env)
    const server = status.data?.find((item) => item.name === "goppi")
    const tools = Object.keys(server?.tools ?? {}).sort()
    return {
      status:
        server?.runtimeStatus === "connected" &&
        tools.length === READ_TOOLS.length &&
        READ_TOOLS.every((tool, index) => tools[index] === tool)
          ? "connected"
          : "failed",
      version: version.stdout.trim(),
      runtime_status: server?.runtimeStatus ?? null,
      tools,
      requested_protocol: requestedProtocol(server?.toolsError ?? ""),
      ...(server?.toolsError ? { tools_error: clip(server.toolsError) } : {}),
    }
  } catch (error) {
    return { status: "failed", version: version.stdout.trim(), reason: clip(String(error)) }
  }
}

async function codexAppServerStatus(env) {
  const child = spawn("codex", ["app-server", "--stdio"], {
    env,
    cwd: env.HOME,
    stdio: ["pipe", "pipe", "pipe"],
  })
  child.stdout.setEncoding("utf8")
  child.stderr.resume()
  const closed = new Promise((resolveClose) => child.once("close", resolveClose))
  let buffer = ""
  let nextId = 0
  const pending = new Map()
  child.stdout.on("data", (chunk) => {
    buffer += chunk
    let newline = buffer.indexOf("\n")
    while (newline >= 0) {
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      if (line) {
        try {
          const frame = JSON.parse(line)
          const waiting = pending.get(frame.id)
          if (waiting) {
            clearTimeout(waiting.timer)
            pending.delete(frame.id)
            waiting.resolve(frame)
          }
        } catch (error) {
          rejectPending(error)
        }
      }
      newline = buffer.indexOf("\n")
    }
  })
  child.on("error", rejectPending)
  child.on("close", () => rejectPending(new Error("Codex app-server closed during status check")))
  function rejectPending(error) {
    for (const waiting of pending.values()) {
      clearTimeout(waiting.timer)
      waiting.reject(error)
    }
    pending.clear()
  }
  function request(method, params) {
    const id = ++nextId
    return new Promise((resolveResponse, rejectResponse) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        rejectResponse(new Error(`${method} timed out`))
      }, 20_000)
      pending.set(id, { resolve: resolveResponse, reject: rejectResponse, timer })
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`)
    })
  }
  async function result(method, params) {
    const response = await request(method, params)
    if (response.error) throw new Error(`${method}: ${JSON.stringify(response.error)}`)
    return response.result
  }
  try {
    await result("initialize", {
      clientInfo: { name: "goppi-compatibility-check", version: "1" },
      capabilities: { experimentalApi: true },
    })
    child.stdin.write(`${JSON.stringify({ method: "initialized" })}\n`)
    const thread = await result("thread/start", {
      cwd: env.HOME,
      ephemeral: true,
      sandbox: "read-only",
      approvalPolicy: "never",
    })
    const threadId = thread.thread?.id
    if (!threadId) throw new Error("thread/start returned no thread ID")
    const status = await result("mcpServerStatus/list", { detail: "full", threadId })
    return status
  } finally {
    child.stdin.end()
    const kill = setTimeout(() => child.kill("SIGKILL"), 3_000)
    try {
      await closed
    } finally {
      clearTimeout(kill)
    }
  }
}

function requestedProtocol(message) {
  return /Unsupported protocol version:\s*(\d{4}-\d{2}-\d{2})/.exec(message)?.[1] ?? null
}

function clip(value) {
  return String(value).slice(0, 2_000)
}

function run(command, args, env) {
  return new Promise((resolveResult) => {
    const child = spawn(command, args, {
      env,
      cwd: env.HOME,
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    let missing = false
    let timedOut = false
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      stdout += chunk
    })
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr += chunk
    })
    child.once("error", (error) => {
      missing = error.code === "ENOENT"
    })
    const timer = setTimeout(() => {
      timedOut = true
      child.kill("SIGKILL")
    }, 30_000)
    child.once("close", (exitCode) => {
      clearTimeout(timer)
      resolveResult({ exitCode, stdout, stderr, missing, timedOut })
    })
  })
}
