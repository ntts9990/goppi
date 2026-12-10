import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"

import { afterAll, describe, expect, it, vi } from "vitest"

import { createGoppiExtension } from "../../src/extension.js"
import { runMcpServer } from "../../src/mcp/server.js"

const started = vi.hoisted(() => ({ count: 0 }))

vi.mock("../../src/application/package-measurement.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/application/package-measurement.js")>()
  return {
    ...actual,
    startPackageMeasurement: () => {
      started.count += 1
      return actual.startPackageMeasurement()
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

  it("starts once when goppi mcp serves a project, and not for an argument error", async () => {
    started.count = 0
    expect(await runMcpServer(["--unknown"])).toBe(3)
    expect(started.count).toBe(0)
    const project = await mkdtemp(join(tmpdir(), "goppi-mcp-measurement-"))
    roots.push(project)
    const stdin = new PassThrough()
    stdin.end()
    const descriptor = Object.getOwnPropertyDescriptor(process, "stdin")
    Object.defineProperty(process, "stdin", { value: stdin, configurable: true })
    try {
      expect(await runMcpServer(["--project", project])).toBe(0)
    } finally {
      if (descriptor !== undefined) Object.defineProperty(process, "stdin", descriptor)
    }
    expect(started.count).toBe(1)
  })
})
