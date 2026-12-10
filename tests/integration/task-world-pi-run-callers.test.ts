import type { ChildProcess } from "node:child_process"
import { EventEmitter } from "node:events"
import { readFile } from "node:fs/promises"

import { describe, expect, it } from "vitest"

import { isPiCallerSettlement, PiRunCallers } from "./task-world-pi-run-callers.js"
import { piRunDeadline } from "./task-world-pi-run-gate.js"

function worker(killSucceeds = true): ChildProcess {
  const child = new EventEmitter() as ChildProcess
  Object.assign(child, { exitCode: null, signalCode: null, pid: 12345 })
  child.kill = () => {
    if (!killSucceeds) return false
    queueMicrotask(() => {
      Object.assign(child, { signalCode: "SIGKILL" })
      child.emit("exit", null, "SIGKILL")
    })
    return true
  }
  return child
}

describe("Pi fixture caller settlement", () => {
  it("keeps direct wrapper-capable calls out of real-Docker test bodies", async () => {
    const files = [
      "task-world-pi-run.test.ts",
      "task-world-pi-evaluation.test.ts",
      "task-world-pi-evaluation-recovery.test.ts",
      "task-world-pi-evaluation-fixture.ts",
      "task-world-evaluator-attack.test.ts",
    ]
    for (const name of files) {
      const source = await readFile(new URL(`./${name}`, import.meta.url), "utf8")
      expect(source, name).not.toMatch(
        /\b(?:runTaskWorldPiAttempt|evaluateTaskWorldPiAttempt|runTaskCli|inspectTaskWorldExecutionReadiness)\s*\(/u,
      )
      expect(source, name).not.toMatch(/\bfork\s*\(/u)
      expect(source, name).not.toMatch(/await\s+(?:writeFile|appendFile|chmod)\s*\(/u)
      if (name !== "task-world-evaluator-attack.test.ts")
        expect(source, name).not.toContain("calibrateTaskWorldAcceptance(")
      else {
        expect(source.match(/calibrateTaskWorldAcceptance\(/gu)).toHaveLength(1)
        expect(source).toMatch(/registry\.run\(\(signal\)\s*=>\s*calibrateTaskWorldAcceptance\(/u)
      }
    }
    const fixture = await readFile(
      new URL("./task-world-pi-run-fixture.ts", import.meta.url),
      "utf8",
    )
    expect(fixture).toMatch(
      /inspectReadiness:\s*\([^)]*\)\s*=>\s*runRegistry\.run\(\(\)\s*=>\s*inspectTaskWorldExecutionReadiness\(/u,
    )
  })

  it("closes admission synchronously and waits for an active in-process caller", async () => {
    const registry = new PiRunCallers()
    const hold = Promise.withResolvers<void>()
    const call = registry.run(() => hold.promise)
    const settling = registry.closeAndSettle(piRunDeadline(10_000))
    expect(() => registry.run(async () => undefined)).toThrow("ADMISSION_CLOSED")
    let done = false
    void settling.then(() => {
      done = true
    })
    await new Promise<void>((resolve) => setTimeout(resolve, 50))
    expect(done).toBe(false)
    hold.resolve()
    await call
    expect(isPiCallerSettlement(await settling)).toBe(true)
  })

  it("reserves worker ownership before launch and kills and awaits it at settlement", async () => {
    const registry = new PiRunCallers()
    let launched = false
    const child = worker()
    registry.startWorker(() => {
      launched = true
      return child
    })
    expect(launched).toBe(true)
    expect(isPiCallerSettlement(await registry.closeAndSettle(piRunDeadline(10_000)))).toBe(true)
    expect(child.signalCode).toBe("SIGKILL")
    expect(() => registry.startWorker(() => worker())).toThrow("ADMISSION_CLOSED")
  })

  it("permits only the same gate binding on closed-root cleanup retry", async () => {
    const registry = new PiRunCallers("fixture-root")
    registry.bindGate("gate-one")
    expect((await registry.closeAndSettle(piRunDeadline(10_000))).scope).toBe("gate-one")
    registry.bindGate("gate-one")
    expect((await registry.closeAndSettle(piRunDeadline(10_000))).scope).toBe("gate-one")
    expect(() => registry.bindGate("gate-two")).toThrow("GATE_MISMATCH")
  })

  it("retains authority when a worker cannot be killed or a caller never settles", async () => {
    const failed = new PiRunCallers()
    failed.startWorker(() => worker(false))
    await expect(failed.closeAndSettle(piRunDeadline(10_000))).rejects.toThrow("WORKER_KILL_FAILED")
    const hanging = new PiRunCallers()
    const hold = Promise.withResolvers<void>()
    void hanging.run(() => hold.promise)
    await expect(hanging.closeAndSettle(piRunDeadline(5_010))).rejects.toThrow(
      "SETTLEMENT_UNPROVEN",
    )
    hold.resolve()
  })
})
