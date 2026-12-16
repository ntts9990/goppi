import { type ChildProcess, spawn } from "node:child_process"
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import http, { type IncomingMessage, type ServerResponse } from "node:http"
import https from "node:https"
import net from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { scanForCredentialLeak } from "../../src/security/credential-leak-scan.js"
import { EXAMPLE_MODEL } from "../support/provider-selection.js"
import { createTestAuthority, type TestAuthority } from "./test-x509.js"

/** Synthetic held key; it never names a real account. */
export const SYNTHETIC_KEY = "goppi-tr3f1-synthetic.k3y0123456789abcdefSYNTH"
export const TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"] as const

export const authority: TestAuthority = createTestAuthority("goppi tr3f1 test ca")

// Maps the container's fixed /goppi/gateway paths into a host temporary directory and makes the
// candidate-UID chown a no-op, so the generated program runs unchanged as a host child process.
const PRELOAD = `
const fs = require('node:fs')
const net = require('node:net')
const root = process.env.GOPPI_TR3F1_GATEWAY_ROOT
const map = path => typeof path === 'string' && (path === '/goppi/gateway' || path.startsWith('/goppi/gateway/')) ? root + path.slice('/goppi/gateway'.length) : path
for (const name of ['openSync', 'lstatSync', 'readFileSync', 'unlinkSync', 'chmodSync']) { const original = fs[name]; fs[name] = (path, ...rest) => original(map(path), ...rest) }
const link = fs.linkSync
fs.linkSync = (from, to) => link(map(from), map(to))
fs.chownSync = () => undefined
const listen = net.Server.prototype.listen
net.Server.prototype.listen = function (...args) { if (typeof args[0] === 'string') args[0] = map(args[0]); return listen.apply(this, args) }
`

export type RunningProgram = Readonly<{
  child: ChildProcess
  stdout: () => Buffer
  stderr: () => Buffer
  exited: Promise<number | null>
  stop: () => Promise<void>
}>

export async function freePort(): Promise<number> {
  const server = net.createServer()
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as net.AddressInfo
  await new Promise((resolve) => server.close(resolve))
  return port
}

export async function startProgram(
  source: string,
  options: Readonly<{ env: Record<string, string>; ready: string; preload?: string }>,
): Promise<RunningProgram> {
  const args =
    options.preload === undefined ? ["-e", source] : ["--require", options.preload, "-e", source]
  const child = spawn(process.execPath, args, {
    env: options.env,
    stdio: ["ignore", "pipe", "pipe"],
  })
  const out: Buffer[] = []
  const err: Buffer[] = []
  child.stdout?.on("data", (chunk: Buffer) => out.push(chunk))
  child.stderr?.on("data", (chunk: Buffer) => err.push(chunk))
  const exited = new Promise<number | null>((resolve) =>
    child.once("exit", (code) => resolve(code)),
  )
  const ready = await Promise.race([
    new Promise<boolean>((resolve) => {
      const check = () => {
        if (Buffer.concat(out).toString("utf8").includes(options.ready)) resolve(true)
      }
      child.stdout?.on("data", check)
      check()
    }),
    exited.then(() => false),
  ])
  const running: RunningProgram = {
    child,
    stdout: () => Buffer.concat(out),
    stderr: () => Buffer.concat(err),
    exited,
    async stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
      await exited
    },
  }
  if (!ready) throw new Error(`program exited before ready: ${child.exitCode}`)
  return running
}

export type UpstreamCall = Readonly<{
  servername: string | false
  method: string | undefined
  url: string | undefined
  headers: http.IncomingHttpHeaders
  rawHeaders: readonly string[]
  body: Buffer
}>

export type UpstreamHandler = (
  request: IncomingMessage,
  response: ServerResponse,
  body: Buffer,
) => void

/** A TLS server presenting `api.example-provider.test` from the test authority (or another certificate). */
export async function startUpstream(
  handler: UpstreamHandler,
  certificate = authority.issue("api.example-provider.test"),
  host = "127.0.0.1",
): Promise<Readonly<{ port: number; calls: UpstreamCall[]; close(): Promise<void> }>> {
  const calls: UpstreamCall[] = []
  const server = https.createServer(
    { key: certificate.keyPem, cert: certificate.certPem },
    (request, response) => {
      const chunks: Buffer[] = []
      request.on("data", (chunk: Buffer) => chunks.push(chunk))
      request.on("end", () => {
        const body = Buffer.concat(chunks)
        calls.push({
          servername: (request.socket as unknown as { servername: string | false }).servername,
          method: request.method,
          url: request.url,
          headers: request.headers,
          rawHeaders: request.rawHeaders,
          body,
        })
        handler(request, response, body)
      })
    },
  )
  const sockets = new Set<net.Socket>()
  server.on("connection", (socket: net.Socket) => {
    sockets.add(socket)
    socket.once("close", () => sockets.delete(socket))
  })
  await new Promise<void>((resolve) => server.listen(0, host, resolve))
  return {
    port: (server.address() as net.AddressInfo).port,
    calls,
    async close() {
      for (const socket of sockets) socket.destroy()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

export async function startTcp(
  onSocket: (socket: net.Socket) => void,
): Promise<Readonly<{ port: number; close(): Promise<void> }>> {
  const sockets = new Set<net.Socket>()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on("error", () => undefined)
    socket.once("close", () => sockets.delete(socket))
    onSocket(socket)
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return {
    port: (server.address() as net.AddressInfo).port,
    async close() {
      for (const socket of sockets) socket.destroy()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

export type PiResponse = Readonly<{
  status: number
  rawHeaders: readonly string[]
  body: Buffer
  /** Status line, header lines and body exactly as Pi's HTTP client parsed them. */
  visible: Buffer
}>

export async function gatewayRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "goppi-tr3f1-"))
  await writeFile(join(root, "preload.cjs"), PRELOAD)
  return root
}

export async function startGateway(
  source: string,
  root: string,
  env: Readonly<Record<string, string>> = { EXAMPLE_PROVIDER_API_KEY: SYNTHETIC_KEY },
): Promise<RunningProgram> {
  return startProgram(source, {
    env: { ...env, GOPPI_TR3F1_GATEWAY_ROOT: root },
    ready: "goppi-gateway-ready\n",
    preload: join(root, "preload.cjs"),
  })
}

export function piRequest(
  root: string,
  body: unknown,
  path = "/v1/chat/completions",
): Promise<PiResponse> {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body), "utf8")
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        socketPath: join(root, "proxy.sock"),
        method: "POST",
        path,
        headers: { "content-type": "application/json" },
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on("data", (chunk: Buffer) => chunks.push(chunk))
        response.on("end", () => {
          const body = Buffer.concat(chunks)
          const lines = [`${response.statusCode} ${response.statusMessage}`]
          for (let index = 0; index + 1 < response.rawHeaders.length; index += 2)
            lines.push(`${response.rawHeaders[index]}: ${response.rawHeaders[index + 1]}`)
          resolve({
            status: response.statusCode ?? 0,
            rawHeaders: response.rawHeaders,
            body,
            visible: Buffer.concat([Buffer.from(`${lines.join("\r\n")}\r\n\r\n`, "latin1"), body]),
          })
        })
        response.on("error", reject)
      },
    )
    // A gateway that exits mid-request (deadline) closes the socket: status 0, nothing visible.
    request.on("error", () =>
      resolve({ status: 0, rawHeaders: [], body: Buffer.alloc(0), visible: Buffer.alloc(0) }),
    )
    request.end(bytes)
  })
}

export function chatRequest(content = "hello", overrides: Record<string, unknown> = {}) {
  return {
    model: EXAMPLE_MODEL,
    stream: true,
    max_tokens: 64,
    messages: [{ role: "user", content }],
    tools: TOOLS.map((name) => ({
      type: "function",
      function: { name, parameters: { type: "object" } },
    })),
    ...overrides,
  }
}

export function sseBody(text: string, finishReason = "stop", done = true): string {
  const chunk = (delta: Record<string, unknown>, finish: string | null) =>
    `data: ${JSON.stringify({ id: "chatcmpl-test", object: "chat.completion.chunk", created: 1, model: EXAMPLE_MODEL, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
  return `${chunk({ role: "assistant", content: text }, null)}${chunk({}, finishReason)}${done ? "data: [DONE]\n\n" : ""}`
}

export type LedgerEvent = Record<string, unknown>

export type GatewayEvidence = Readonly<{
  ledger: readonly LedgerEvent[]
  ledgerBytes: Buffer
  slots: ReadonlyMap<string, Buffer>
  files: readonly Buffer[]
}>

export async function readEvidence(root: string): Promise<GatewayEvidence> {
  const ledgerBytes = await readFile(join(root, "requests.ndjson"))
  const slots = new Map<string, Buffer>()
  const files: Buffer[] = [ledgerBytes]
  for (const name of (await readdir(root)).sort()) {
    if (name === "preload.cjs" || name === "proxy.sock" || name === "requests.ndjson") continue
    const bytes = await readFile(join(root, name))
    files.push(bytes)
    if (name.endsWith(".slot")) slots.set(name, bytes)
  }
  const text = ledgerBytes.toString("utf8")
  return {
    ledger:
      text.length === 0
        ? []
        : text
            .trimEnd()
            .split("\n")
            .map((line) => JSON.parse(line) as LedgerEvent),
    ledgerBytes,
    slots,
    files,
  }
}

/** Asserts with the host scanner that no channel holds the synthetic key in any scanned form. */
export function leakStatus(channels: readonly Uint8Array[], key = SYNTHETIC_KEY): string {
  const statuses = channels.map((bytes) => scanForCredentialLeak([key], [bytes]).status)
  return statuses.find((status) => status !== "clean") ?? "clean"
}

export async function removeRoot(root: string): Promise<void> {
  await rm(root, { recursive: true, force: true })
}
