import type { Readable, Writable } from "node:stream"
import type { JSONRPCMessage, Transport } from "@modelcontextprotocol/server"
import {
  type StdioServerHandle,
  StdioServerTransport,
  serveStdio,
} from "@modelcontextprotocol/server/stdio"
import { createPlanEvaluation } from "../application/agent-surface/evaluation.js"
import { canonicalAgentSurfaceProjectRoot } from "../application/agent-surface/tools.js"
import { startPackageMeasurement } from "../application/package-measurement.js"
import {
  MCP_INPUT_BUFFER_BYTES,
  MCP_PROTOCOL_VERSION,
  McpServerError,
  safeMcpDiagnostic,
} from "./protocol.js"
import { createGoppiMcpServer, type McpToolDependencies } from "./tools.js"

const SHUTDOWN_TIMEOUT_MS = 10_000

type McpArguments = Readonly<{ readonly projectRoot: string; readonly allowExecution: boolean }>

export async function runMcpServer(argv: readonly string[]): Promise<number> {
  if (argv.length === 1 && argv[0] === "--help") {
    process.stderr.write(
      "goppi mcp --project <directory> [--allow-execution]\nMCP 2025-06-18, 2025-11-25, and 2026-07-28 over stdio; read-only tools by default.\n",
    )
    return 0
  }
  let options: McpArguments
  try {
    options = await parseMcpArguments(argv)
  } catch (error) {
    writeDiagnostic(error)
    return 3
  }
  const active = new Set<Promise<unknown>>()
  const shutdownController = new AbortController()
  let handle: StdioServerHandle | undefined
  let failed = false
  let shutdownPromise: Promise<number> | undefined
  let resolveCompletion: ((exitCode: number) => void) | undefined
  const completion = new Promise<number>((resolveResult) => {
    resolveCompletion = resolveResult
  })

  const track = async <T>(operation: Promise<T>): Promise<T> => {
    const tracked: Promise<T> = Promise.resolve(operation)
    active.add(tracked)
    try {
      return await tracked
    } finally {
      active.delete(tracked)
    }
  }
  const shutdown = (): Promise<number> => {
    shutdownPromise ??= (async () => {
      shutdownController.abort()
      try {
        await handle?.close()
      } catch {
        failed = true
      }
      const drained = await drainActiveOperations(active, SHUTDOWN_TIMEOUT_MS)
      if (!drained) {
        failed = true
        writeDiagnostic(new McpServerError("MCP_SHUTDOWN_TIMEOUT"))
      }
      const exitCode = failed ? 2 : 0
      resolveCompletion?.(exitCode)
      return exitCode
    })()
    return shutdownPromise
  }

  const onSignal = (): void => {
    void shutdown()
  }
  process.once("SIGINT", onSignal)
  process.once("SIGTERM", onSignal)
  process.stdin.once("end", onSignal)
  process.stdin.once("close", onSignal)

  try {
    // Stage seals use the startup measurement even if the first tool call arrives much later.
    void track(startPackageMeasurement(shutdownController.signal))
    const evaluate = options.allowExecution
      ? createPlanEvaluation({
          projectRoot: options.projectRoot,
          shutdownSignal: shutdownController.signal,
          environment: process.env,
          nodeVersion: process.versions.node,
          platform: process.platform,
        })
      : undefined
    handle = serveGoppiMcp(
      {
        projectRoot: options.projectRoot,
        allowExecution: options.allowExecution,
        shutdownSignal: shutdownController.signal,
        track,
        ...(evaluate === undefined ? {} : { evaluate }),
      },
      process.stdin,
      process.stdout,
      {
        onClose: () => {
          if (shutdownPromise !== undefined) return
          failed = true
          void shutdown()
        },
        onError: writeDiagnostic,
      },
    )
    if (process.stdin.readableEnded || process.stdin.closed) void shutdown()
    return await completion
  } catch (error) {
    failed = true
    writeDiagnostic(error)
    return await shutdown()
  } finally {
    process.removeListener("SIGINT", onSignal)
    process.removeListener("SIGTERM", onSignal)
    process.stdin.removeListener("end", onSignal)
    process.stdin.removeListener("close", onSignal)
  }
}

/**
 * Serves one Goppi MCP server over stdio as `goppi mcp` does: the version guard, the bounded input
 * buffer, legacy initialize support and no subscriptions. The agent surface check serves its
 * in-process servers through this too, so it reads the wiring it checks. `onError` hears transport
 * failures and a tool call's unexpected failure alike.
 */
export function serveGoppiMcp(
  dependencies: McpToolDependencies,
  stdin: Readable,
  stdout: Writable,
  events: Readonly<{ onClose?: () => void; onError?: (error: unknown) => void }> = {},
): StdioServerHandle {
  const onError = dependencies.onError ?? events.onError
  return serveStdio(
    () => createGoppiMcpServer({ ...dependencies, ...(onError === undefined ? {} : { onError }) }),
    {
      legacy: "serve",
      maxSubscriptions: 0,
      transport: new GuardedStdioTransport(
        stdin,
        stdout,
        { maxBufferSize: MCP_INPUT_BUFFER_BYTES },
        events.onClose ?? (() => undefined),
      ),
      ...(events.onError === undefined ? {} : { onerror: events.onError }),
    },
  )
}

class GuardedStdioTransport implements Transport {
  readonly #transport: StdioServerTransport
  readonly #onClose: () => void
  onclose?: () => void
  onerror?: (error: Error) => void
  onmessage?: (message: JSONRPCMessage) => void

  constructor(
    stdin: Readable,
    stdout: Writable,
    options: Readonly<{ readonly maxBufferSize: number }>,
    onClose: () => void,
  ) {
    this.#transport = new StdioServerTransport(stdin, stdout, options)
    this.#onClose = onClose
  }

  async start(): Promise<void> {
    this.#transport.onmessage = (message) => {
      const unsupportedVersion = unsupportedVersionClaim(message)
      if (unsupportedVersion !== undefined) {
        if ("id" in message) {
          void this.#transport
            .send(rejectedVersionResponse(message, unsupportedVersion))
            .catch((error: unknown) => {
              this.onerror?.(
                error instanceof Error ? error : new Error("MCP_TRANSPORT_WRITE_FAILED"),
              )
            })
        }
        return
      }
      if (hasClaimedInitialize(message)) {
        if ("id" in message) {
          void this.#transport
            .send({
              jsonrpc: "2.0",
              id: message.id,
              error: { code: -32602, message: "Initialize cannot carry a modern _meta claim" },
            })
            .catch((error: unknown) => {
              this.onerror?.(
                error instanceof Error ? error : new Error("MCP_TRANSPORT_WRITE_FAILED"),
              )
            })
        }
        return
      }
      this.onmessage?.(message)
    }
    this.#transport.onerror = (error) => this.onerror?.(error)
    this.#transport.onclose = () => {
      this.onclose?.()
      this.#onClose()
    }
    await this.#transport.start()
  }

  async close(): Promise<void> {
    await this.#transport.close()
  }

  send(message: JSONRPCMessage): Promise<void> {
    return this.#transport.send(message)
  }
}

function unsupportedVersionClaim(message: JSONRPCMessage): string | undefined {
  if (!("method" in message)) return undefined
  const params = "params" in message && isRecord(message.params) ? message.params : undefined
  const meta = params !== undefined && isRecord(params["_meta"]) ? params["_meta"] : undefined
  const requested = meta?.["io.modelcontextprotocol/protocolVersion"]
  // The SDK pins the connection era, but a later request may still claim an older revision.
  return typeof requested === "string" && requested !== MCP_PROTOCOL_VERSION ? requested : undefined
}

function hasClaimedInitialize(message: JSONRPCMessage): boolean {
  if (!("method" in message) || message.method !== "initialize") return false
  const params = "params" in message && isRecord(message.params) ? message.params : undefined
  const meta = params !== undefined && isRecord(params["_meta"]) ? params["_meta"] : undefined
  // A claimed 2026 envelope must not let the SDK select its 2025 initialize path.
  return meta !== undefined && "io.modelcontextprotocol/protocolVersion" in meta
}

function rejectedVersionResponse(message: JSONRPCMessage, requested: string): JSONRPCMessage {
  if (!("id" in message)) throw new TypeError("MCP_REQUEST_ID_MISSING")
  return {
    jsonrpc: "2.0",
    id: message.id,
    error: {
      code: -32022,
      message: `Unsupported protocol version: ${requested}`,
      data: { supported: [MCP_PROTOCOL_VERSION], requested },
    },
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export async function drainActiveOperations(
  active: ReadonlySet<Promise<unknown>>,
  timeoutMs = SHUTDOWN_TIMEOUT_MS,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (active.size > 0) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) return false
    const settled = Promise.allSettled([...active]).then(() => true)
    const { promise: timedOut, resolve: resolveTimeout } = Promise.withResolvers<false>()
    const timer = setTimeout(() => resolveTimeout(false), remaining)
    timer.unref()
    try {
      if (!(await Promise.race([settled, timedOut]))) return false
    } finally {
      clearTimeout(timer)
    }
  }
  return true
}

async function parseMcpArguments(argv: readonly string[]): Promise<McpArguments> {
  let project: string | undefined
  let allowExecution = false
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === "--allow-execution" && !allowExecution) {
      allowExecution = true
      continue
    }
    if (argument === "--project" && project === undefined) {
      project = argv[index + 1]
      index += 1
      continue
    }
    throw new McpServerError("MCP_ARGUMENTS_INVALID")
  }
  if (project === undefined || project.length === 0) {
    throw new McpServerError("MCP_ARGUMENTS_INVALID")
  }
  const projectRoot = await canonicalAgentSurfaceProjectRoot(project).catch(() => {
    throw new McpServerError("MCP_PROJECT_INVALID")
  })
  return { projectRoot, allowExecution }
}

function writeDiagnostic(error: unknown): void {
  process.stderr.write(`goppi mcp: ${safeMcpDiagnostic(error)}\n`)
}
