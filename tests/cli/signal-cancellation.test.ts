import { EventEmitter } from "node:events"

import { describe, expect, it } from "vitest"

import type { ApplicationCommandRequest } from "../../src/application/command-contracts.js"
import type { LocalCommandOutcome } from "../../src/application/local-command.js"
import {
  holdTerminalSignals,
  localCliExitCode,
  withLocalExecutionSignalHandlers,
} from "../../src/cli/signal-cancellation.js"

const completed: LocalCommandOutcome = {
  status: "success",
  code: "COMMAND_COMPLETED",
  exit_code: 0,
  data: {},
}

function request(command: ApplicationCommandRequest["command"]): ApplicationCommandRequest {
  return {
    schema: "goppi.command_request.v1",
    command,
    args: [],
    format: "json",
    host: { kind: "cli", trusted: true, has_ui: false },
    system: { cwd: "/tmp", env: {}, node_version: "24.20.0", platform: process.platform },
  }
}

function deferred() {
  let resolve!: (value: LocalCommandOutcome) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<LocalCommandOutcome>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

describe("local execution CLI signals", () => {
  it.each([
    { command: "assessment", execute: ["--assessment", "reviewed-one"], other: "prepare" },
    {
      command: "baseline",
      execute: ["--run", "one", "--authorization", "a.json"],
      other: "inspect",
    },
  ] as const)("owns terminal signals during $command execution but not $other", async (sample) => {
    const source = new EventEmitter()
    const controller = new AbortController()
    const pending = deferred()
    const execute = withLocalExecutionSignalHandlers(() => pending.promise, controller, source)
    const executed = { ...request(sample.command), args: ["execute", ...sample.execute] }

    const running = execute(executed)
    expect(source.listenerCount("SIGINT")).toBe(1)
    expect(source.listenerCount("SIGTERM")).toBe(1)
    source.emit("SIGTERM")
    expect(controller.signal.reason).toBe("SIGTERM")
    pending.resolve(completed)
    await running
    expect(source.listenerCount("SIGINT")).toBe(0)
    expect(source.listenerCount("SIGTERM")).toBe(0)

    // Checked while the command runs: afterwards the listeners are gone in any case.
    const other = execute({ ...executed, args: [sample.other] })
    expect(source.listenerCount("SIGINT")).toBe(0)
    expect(source.listenerCount("SIGTERM")).toBe(0)
    await other
  })

  it("owns terminal signals during paired grading but not during a submission", async () => {
    const source = new EventEmitter()
    const controller = new AbortController()
    const pending = deferred()
    const execute = withLocalExecutionSignalHandlers(() => pending.promise, controller, source)
    const assessment = { ...request("assessment"), args: ["paired-grade", "--assessment", "one"] }

    const running = execute(assessment)
    expect(source.listenerCount("SIGINT")).toBe(1)
    expect(source.listenerCount("SIGTERM")).toBe(1)
    source.emit("SIGINT")
    expect(controller.signal.reason).toBe("SIGINT")
    expect(localCliExitCode(controller.signal, 3)).toBe(130)
    pending.resolve(completed)
    await running
    expect(source.listenerCount("SIGINT")).toBe(0)
    expect(source.listenerCount("SIGTERM")).toBe(0)

    // The static read of a submission is synchronous, so a signal there keeps its usual effect.
    await execute({ ...assessment, args: ["paired-submit", "--assessment", "one"] })
    expect(source.listenerCount("SIGINT")).toBe(0)
    expect(source.listenerCount("SIGTERM")).toBe(0)
  })

  it("owns listeners only for the active cycle and removes them after a result", async () => {
    const source = new EventEmitter()
    const unrelated = () => {}
    source.on("SIGINT", unrelated)
    const controller = new AbortController()
    const pending = deferred()
    const execute = withLocalExecutionSignalHandlers(() => pending.promise, controller, source)

    const result = execute(request("cycle"))
    expect(source.listenerCount("SIGINT")).toBe(2)
    expect(source.listenerCount("SIGTERM")).toBe(1)
    pending.resolve(completed)
    expect(await result).toEqual(completed)
    expect(source.listeners("SIGINT")).toEqual([unrelated])
    expect(source.listenerCount("SIGTERM")).toBe(0)
    expect(controller.signal.aborted).toBe(false)

    const nonCycle = execute(request("report"))
    expect(source.listeners("SIGINT")).toEqual([unrelated])
    expect(source.listenerCount("SIGTERM")).toBe(0)
    await nonCycle
    expect(controller.signal.aborted).toBe(false)
  })

  it("removes both listeners after a refused result or thrown error", async () => {
    for (const failureCode of ["LOCAL_EXECUTION_CANCELLED", "LOCAL_CANCELLATION_CLEANUP_PENDING"]) {
      const source = new EventEmitter()
      const controller = new AbortController()
      const refused: LocalCommandOutcome = {
        status: "refused",
        code: "COMMAND_FAILED",
        exit_code: 3,
        data: { failure_code: failureCode },
      }
      const execute = withLocalExecutionSignalHandlers(async () => refused, controller, source)
      expect(await execute(request("cycle"))).toEqual(refused)
      expect(source.listenerCount("SIGINT")).toBe(0)
      expect(source.listenerCount("SIGTERM")).toBe(0)
    }
    const source = new EventEmitter()
    const execute = withLocalExecutionSignalHandlers(
      async () => {
        throw new Error("cycle failed")
      },
      new AbortController(),
      source,
    )
    await expect(execute(request("cycle"))).rejects.toThrow("cycle failed")
    expect(source.listenerCount("SIGINT")).toBe(0)
    expect(source.listenerCount("SIGTERM")).toBe(0)
  })

  it("aborts once and preserves the first signal through repeated delivery", async () => {
    const source = new EventEmitter()
    const controller = new AbortController()
    const pending = deferred()
    let abortEvents = 0
    controller.signal.addEventListener("abort", () => abortEvents++)
    const execute = withLocalExecutionSignalHandlers(() => pending.promise, controller, source)
    const result = execute(request("cycle"))

    source.emit("SIGINT")
    source.emit("SIGINT")
    source.emit("SIGTERM")
    expect(controller.signal.aborted).toBe(true)
    expect(controller.signal.reason).toBe("SIGINT")
    expect(abortEvents).toBe(1)
    expect(localCliExitCode(controller.signal, 3)).toBe(130)
    pending.resolve(completed)
    await result
    expect(source.listenerCount("SIGINT")).toBe(0)
    expect(source.listenerCount("SIGTERM")).toBe(0)
  })

  it("maps the first termination signal and preserves ordinary application exits", () => {
    const controller = new AbortController()
    for (const code of [0, 2, 3, 4] as const)
      expect(localCliExitCode(controller.signal, code)).toBe(code)
    controller.abort("SIGTERM")
    expect(localCliExitCode(controller.signal, 3)).toBe(143)
    expect(localCliExitCode(controller.signal, 0)).toBe(143)

    const hangup = new AbortController()
    hangup.abort("SIGHUP")
    expect(localCliExitCode(hangup.signal, 3)).toBe(129)
    expect(localCliExitCode(hangup.signal, 0)).toBe(129)
  })

  it("owns SIGHUP during gate and cycle so eosa children stop when the terminal closes", async () => {
    const source = new EventEmitter()
    const controller = new AbortController()
    const pending = deferred()
    const execute = withLocalExecutionSignalHandlers(() => pending.promise, controller, source)

    const running = execute({ ...request("gate"), args: ["--run", "try-1"] })
    expect(source.listenerCount("SIGINT")).toBe(1)
    expect(source.listenerCount("SIGTERM")).toBe(1)
    expect(source.listenerCount("SIGHUP")).toBe(1)
    source.emit("SIGHUP")
    expect(controller.signal.aborted).toBe(true)
    expect(controller.signal.reason).toBe("SIGHUP")
    expect(localCliExitCode(controller.signal, 3)).toBe(129)
    pending.resolve(completed)
    await running
    expect(source.listenerCount("SIGINT")).toBe(0)
    expect(source.listenerCount("SIGTERM")).toBe(0)
    expect(source.listenerCount("SIGHUP")).toBe(0)

    const received: string[] = []
    const held = holdTerminalSignals((signal) => received.push(signal), source)
    expect(source.listenerCount("SIGHUP")).toBe(1)
    source.emit("SIGHUP")
    expect(held.signal.reason).toBe("SIGHUP")
    expect(received).toEqual(["SIGHUP"])
    held.stop()
    expect(source.listenerCount("SIGHUP")).toBe(0)
  })
})
