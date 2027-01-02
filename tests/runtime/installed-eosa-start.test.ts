import { EventEmitter } from "node:events"
import { afterEach, expect, it, vi } from "vitest"

import { runInstalledEosa } from "../../src/runtime/installed-eosa.js"

// What Node 26 gives when no file handle is free: a child without streams and a later error.
const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }))
vi.mock("node:child_process", () => ({ spawn }))
afterEach(() => vi.useRealTimers())

it("reports a computer without free file handles and starts no timer", async () => {
  vi.useFakeTimers()
  const child = new EventEmitter()
  spawn.mockReturnValue(child)
  const result = runInstalledEosa({
    executable: "/usr/bin/eosa",
    argv: [],
    home: undefined,
    timeoutMs: 1,
    outputLimitBytes: 1,
    signal: new AbortController().signal,
  })
  expect(vi.getTimerCount()).toBe(0)
  child.emit("error", Object.assign(new Error("spawn"), { code: "EMFILE" }))
  expect(await result).toMatchObject({ kind: "spawn_error", code: "EMFILE" })
})
