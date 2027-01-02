import { PassThrough } from "node:stream"

import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio"
import { describe, expect, it, vi } from "vitest"

import { sealApplicationCommandResult } from "../../src/application/command-contracts.js"
import { DELEGATION_CONDUCT_EVIDENCE_LIMITATION } from "../../src/application/live-execution/run-view.js"
import { MCP_PROTOCOL_VERSION } from "../../src/mcp/protocol.js"
import { drainActiveOperations } from "../../src/mcp/server.js"
import { createGoppiMcpServer } from "../../src/mcp/tools.js"

describe("MCP attached execution lifecycle", () => {
  it.each(["modern", "2025"])(
    "suppresses a cancelled %s response but tracks the handler through cleanup settlement",
    async (era) => {
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const frames: Record<string, unknown>[] = []
      stdout.on("data", (chunk: Buffer) => {
        for (const line of chunk.toString("utf8").split("\n")) {
          if (line.length > 0) frames.push(JSON.parse(line) as Record<string, unknown>)
        }
      })
      const active = new Set<Promise<unknown>>()
      const shutdown = new AbortController()
      let settleCleanup: (() => void) | undefined
      let requestAborted = false
      const cleanup = new Promise<void>((resolveCleanup) => {
        settleCleanup = resolveCleanup
      })
      const track = async <T>(operation: Promise<T>): Promise<T> => {
        active.add(operation)
        try {
          return await operation
        } finally {
          active.delete(operation)
        }
      }
      const handle = serveStdio(
        () =>
          createGoppiMcpServer({
            projectRoot: process.cwd(),
            allowExecution: true,
            shutdownSignal: shutdown.signal,
            track,
            executeRead: async () => successResult("run", { fixture: true }),
            evaluate: async (_input, options) => {
              options.onProgress({ phase: "preparing" })
              if (options.signal.aborted) requestAborted = true
              options.signal.addEventListener("abort", () => {
                requestAborted = true
              })
              await cleanup
              return successResult("cycle", localRunView())
            },
          }),
        {
          legacy: "serve",
          transport: new StdioServerTransport(stdin, stdout, { maxBufferSize: 262_144 }),
        },
      )

      if (era === "2025") {
        stdin.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: 0,
            method: "initialize",
            params: {
              protocolVersion: "2025-11-25",
              capabilities: {},
              clientInfo: { name: "lifecycle-test", version: "1" },
            },
          })}\n`,
        )
        await until(() => frames.some((frame) => frame["id"] === 0))
        stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`)
      }
      const requestForEra = era === "2025" ? legacyRpc : rpc
      const notificationForEra = era === "2025" ? legacyNotification : notification

      stdin.write(
        `${JSON.stringify(
          requestForEra(1, "tools/call", {
            name: "goppi_evaluate_plan",
            arguments: { plan: "plan-1", run_alias: "run-1" },
          }),
        )}\n`,
      )
      await until(() => active.size === 1)
      expect(frames.some((frame) => frame["method"] === "notifications/progress")).toBe(false)
      stdin.write(
        `${JSON.stringify(
          requestForEra(2, "tools/call", {
            name: "goppi_evaluate_plan",
            arguments: { plan: "plan-1", run_alias: "run-1" },
          }),
        )}\n`,
      )
      await until(() => frames.some((frame) => frame["id"] === 2))
      const duplicate = frames.find((frame) => frame["id"] === 2)?.["result"] as Record<
        string,
        unknown
      >
      expect(duplicate["isError"]).toBe(true)
      // The duplicate is refused with the state of the running alias as its next action.
      expect(duplicate["structuredContent"]).toMatchObject({
        status: "refused",
        error: { code: "MCP_EVALUATION_IN_PROGRESS", category: "conflict" },
        next_actions: [
          {
            action: "get_execution_state",
            via: [{ tool: "goppi_get_execution_state", arguments: { run_alias: "run-1" } }, {}],
          },
        ],
      })
      expect(active.size).toBe(1)
      stdin.write(
        `${JSON.stringify(notificationForEra("notifications/cancelled", { requestId: 1, reason: "test" }))}\n`,
      )
      await until(() => requestAborted)
      expect(frames.some((frame) => frame["id"] === 1)).toBe(false)

      settleCleanup?.()
      await until(() => active.size === 0)
      await nextTurn()
      expect(frames.some((frame) => frame["id"] === 1)).toBe(false)

      await handle.close()
    },
  )

  it("emits ordered bounded progress only when a token is supplied", async () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const frames: Record<string, unknown>[] = []
    stdout.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        if (line.length > 0) frames.push(JSON.parse(line) as Record<string, unknown>)
      }
    })
    const handle = serveStdio(
      () =>
        createGoppiMcpServer({
          projectRoot: process.cwd(),
          allowExecution: true,
          shutdownSignal: new AbortController().signal,
          track: async (operation) => operation,
          executeRead: async () => successResult("run", { fixture: true }),
          evaluate: async (_input, options) => {
            options.onProgress({ phase: "preparing" })
            options.onProgress({
              phase: "stage_started",
              stage: "same_batch",
              run_id: `sha256:${"a".repeat(64)}`,
            })
            return successResult("cycle", localRunView())
          },
        }),
      { legacy: "reject", transport: new StdioServerTransport(stdin, stdout) },
    )

    stdin.write(
      `${JSON.stringify(
        rpc(
          2,
          "tools/call",
          { name: "goppi_evaluate_plan", arguments: { plan: "plan-1", run_alias: "run-1" } },
          { progressToken: "progress-1" },
        ),
      )}\n`,
    )
    await until(() => frames.some((frame) => frame["id"] === 2))
    const result = frames.find((frame) => frame["id"] === 2)?.["result"] as Record<string, unknown>
    expect(result["structuredContent"]).toMatchObject({
      operation: "plan.evaluate",
      status: "complete",
      subject: { data: { limitations: [DELEGATION_CONDUCT_EVIDENCE_LIMITATION] } },
    })
    const notifications = frames.filter((frame) => frame["method"] === "notifications/progress")
    const methods = notifications.map((frame) => frame["method"])
    expect(methods).toEqual(["notifications/progress", "notifications/progress"])
    expect(JSON.stringify(notifications)).not.toContain(`sha256:${"a".repeat(64)}`)

    await handle.close()
  })

  it("drains settled work and reports a bounded timeout for work that survives shutdown", async () => {
    const settled = new Set<Promise<unknown>>()
    const operation = Promise.resolve()
    settled.add(operation)
    operation.finally(() => settled.delete(operation))
    await expect(drainActiveOperations(settled, 100)).resolves.toBe(true)

    const pending = new Set<Promise<unknown>>([new Promise(() => undefined)])
    await expect(drainActiveOperations(pending, 10)).resolves.toBe(false)
  })

  it("clears the shutdown timer when work settles before the timeout", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      const work = Promise.withResolvers<void>()
      const active = new Set<Promise<unknown>>([work.promise])
      void work.promise.then(() => active.delete(work.promise))
      const drained = drainActiveOperations(active, 100)
      expect(vi.getTimerCount()).toBe(1)
      work.resolve()
      await expect(drained).resolves.toBe(true)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})

function successResult(command: "run" | "cycle", data: unknown) {
  return sealApplicationCommandResult({
    schema: "goppi.command_result.v1",
    command,
    status: "success",
    code: "COMMAND_COMPLETED",
    exit_code: 0,
    data,
    human_review: "required",
    merge_authorized: false,
    revert_authorized: false,
  })
}

function localRunView() {
  const runId = `sha256:${"a".repeat(64)}`
  return {
    schema: "goppi.local_run_view.v6",
    action: "cycle",
    run_id: runId,
    run_alias: "run-1",
    command_completed: true,
    classification: "indeterminate",
    quality_exit_code: 2,
    comparison_result: "not_available",
    comparison_result_reason: "not_measured",
    hard_failures: [],
    evidence_scope: {
      schema: "goppi.local_evidence_scope.v1",
      subject: {
        run_id: runId,
        reservation_digest: runId,
        cycle_digest: runId,
        result_payload_digest: runId,
      },
      result_authentication: "checked",
      stages: [],
      producer_origin: "not_established",
      limits: {
        verifier_validity: "not_established",
        statistical_independence: "not_established",
        operator_independence: "not_established",
        container_identity_separation: "not_compared",
      },
    },
    observed_change: "not_measured",
    accounting: {
      paired: 0,
      missing: 0,
      effects: [],
      cost: { status: "not_measured" },
      duration: { status: "not_measured" },
    },
    next_action: "Review the stored run.",
    limitations: [DELEGATION_CONDUCT_EVIDENCE_LIMITATION],
  }
}

function rpc(
  id: number,
  method: string,
  params: Record<string, unknown>,
  extraMeta: Record<string, unknown> = {},
) {
  return {
    jsonrpc: "2.0",
    id,
    method,
    params: { ...params, _meta: { ...metadata(), ...extraMeta } },
  }
}

function notification(method: string, params: Record<string, unknown>) {
  return { jsonrpc: "2.0", method, params: { ...params, _meta: metadata() } }
}

function legacyRpc(id: number, method: string, params: Record<string, unknown>) {
  return { jsonrpc: "2.0", id, method, params }
}

function legacyNotification(method: string, params: Record<string, unknown>) {
  return { jsonrpc: "2.0", method, params }
}

function metadata() {
  return {
    "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
    "io.modelcontextprotocol/clientCapabilities": {},
  }
}

async function until(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return
    await nextTurn()
  }
  throw new Error("MCP_TEST_TIMEOUT")
}

function nextTurn(): Promise<void> {
  return new Promise((resolveTurn) => setImmediate(resolveTurn))
}
