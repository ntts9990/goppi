import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"

import { afterAll, describe, expect, it, vi } from "vitest"

import { createGoppiExtension } from "../../src/extension.js"
import { runMcpServer } from "../../src/mcp/server.js"

const started = vi.hoisted(() => ({
  count: 0,
  onStart: undefined as ((signal: AbortSignal | undefined) => Promise<void>) | undefined,
}))

vi.mock("../../src/application/package-measurement.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/application/package-measurement.js")>()
  return {
    ...actual,
    startPackageMeasurement: async (signal?: AbortSignal) => {
      started.count += 1
      await started.onStart?.(signal)
      return actual.startPackageMeasurement(signal)
    },
  }
})

const roots: string[] = []

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("long-lived hosts start measuring their package when they start", () => {
  it("starts once when the Pi extension activates", () => {
    started.count = 0
    createGoppiExtension(async () => {
      throw new Error("no command runs in this test")
    })({ registerCommand: () => undefined, sendMessage: () => undefined })
    expect(started.count).toBe(1)
  })

  it("starts once for a valid MCP project and drains the measurement after stdin closes", async () => {
    started.count = 0
    expect(await runMcpServer(["--unknown"])).toBe(3)
    expect(started.count).toBe(0)
    const project = await mkdtemp(join(tmpdir(), "goppi-mcp-measurement-"))
    roots.push(project)
    const stdin = new PassThrough()
    stdin.end()
    const previousSignalListeners = process.listeners("SIGINT")
    const stopping = Promise.withResolvers<void>()
    const cleaned = Promise.withResolvers<void>()
    started.onStart = async (signal) => {
      if (signal === undefined) {
        stopping.reject(new Error("measurement did not receive a shutdown signal"))
        return
      }
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      )
      stopping.resolve()
      await cleaned.promise
    }
    const descriptor = Object.getOwnPropertyDescriptor(process, "stdin")
    Object.defineProperty(process, "stdin", { value: stdin, configurable: true })
    let exited = false
    const server = runMcpServer(["--project", project]).then((code) => {
      exited = true
      return code
    })
    try {
      await stopping.promise
      expect(exited).toBe(false)
      cleaned.resolve()
      expect(await server).toBe(0)
      expect(process.listeners("SIGINT")).toEqual(previousSignalListeners)
    } finally {
      started.onStart = undefined
      cleaned.resolve()
      await server
      if (descriptor !== undefined) Object.defineProperty(process, "stdin", descriptor)
    }
    expect(started.count).toBe(1)
  })
})
