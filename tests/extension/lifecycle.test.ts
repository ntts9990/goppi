import { describe, expect, it, vi } from "vitest"
import {
  type ApplicationCommandResult,
  sealApplicationCommandResult,
} from "../../src/application/command-contracts.js"
import { unreadableLocalRunViewRefusal } from "../../src/application/command-presentation.js"
import {
  createGoppiExtension,
  type GoppiExtensionCommand,
  type GoppiExtensionCommandContext,
  type GoppiExtensionExecutor,
} from "../../src/extension.js"

const context: GoppiExtensionCommandContext = {
  cwd: "/goppi-project",
  hasUI: false,
  isProjectTrusted: () => true,
}

describe("Pi evaluation lifecycle", () => {
  it("rejects conflicts, confines cancel to its project and awaits settlement", async () => {
    const started = deferred<void>()
    const completion = deferred<ApplicationCommandResult>()
    let signal: AbortSignal | undefined
    const execute = vi.fn<GoppiExtensionExecutor>(async (_request, options) => {
      signal = options.signal
      started.resolve()
      return completion.promise
    })
    const host = activate(execute)
    const evaluation = host
      .command("goppi-evaluate")
      .handler("--docker-plan plan --run demo", context)
    await started.promise
    await host.command("goppi-evaluate").handler("--docker-plan plan --run demo", context)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(host.messages.at(-1)?.details).toMatchObject({
      data: { failure_code: "LOCAL_EVALUATION_ALREADY_RUNNING" },
    })
    await host.command("goppi-cancel").handler("--run demo", { ...context, cwd: "/other-project" })
    expect(signal?.aborted).toBe(false)
    expect(host.messages.at(-1)?.details).toEqual({ run_alias: "demo", status: "not_running" })
    let finished = false
    const cancel = host
      .command("goppi-cancel")
      .handler("--run demo", context)
      .then(() => {
        finished = true
      })
    await Promise.resolve()
    expect(signal?.aborted).toBe(true)
    expect(finished).toBe(false)
    completion.resolve(failure("LOCAL_EXECUTION_CANCELLED"))
    await Promise.all([evaluation, cancel])
    expect(host.messages.at(-1)?.details).toEqual({ run_alias: "demo", status: "cancelled" })
    await host.command("goppi-cancel").handler("--run demo", context)
    expect(host.messages.at(-1)?.details).toEqual({ run_alias: "demo", status: "not_running" })
  })

  it("refuses a cancel whose run alias breaks the shared alias grammar", async () => {
    const execute = vi.fn<GoppiExtensionExecutor>()
    const host = activate(execute)
    for (const args of ["--run ../demo", "--run -demo", `--run ${"a".repeat(129)}`, "--run"]) {
      await host.command("goppi-cancel").handler(args, context)
      expect(host.messages.at(-1)?.details).toMatchObject({
        data: { failure_code: "LOCAL_CANCEL_ARGUMENTS_INVALID" },
      })
    }
    await host.command("goppi-cancel").handler(`--run ${"a".repeat(128)}`, context)
    expect(host.messages.at(-1)?.details).toEqual({
      run_alias: "a".repeat(128),
      status: "not_running",
    })
    expect(execute).not.toHaveBeenCalled()
  })

  it("shutdown aborts every owned evaluation and waits before teardown", async () => {
    const jobs: Array<{
      signal: AbortSignal | undefined
      completion: ReturnType<typeof deferred<ApplicationCommandResult>>
    }> = []
    const started = deferred<void>()
    const execute = vi.fn<GoppiExtensionExecutor>(async (_request, options) => {
      const completion = deferred<ApplicationCommandResult>()
      jobs.push({ signal: options.signal, completion })
      if (jobs.length === 2) started.resolve()
      return completion.promise
    })
    const host = activate(execute)
    const first = host.command("goppi-evaluate").handler("--docker-plan plan --run first", context)
    const second = host
      .command("goppi-evaluate")
      .handler("--docker-plan plan --run second", context)
    await started.promise
    let finished = false
    const shutdown = host.shutdown().then(() => {
      finished = true
    })
    await Promise.resolve()
    expect(jobs.every((job) => job.signal?.aborted)).toBe(true)
    expect(finished).toBe(false)
    for (const job of jobs) job.completion.resolve(failure("LOCAL_EXECUTION_CANCELLED"))
    await Promise.all([first, second, shutdown])
    await host.shutdown()
    await host.command("goppi-evaluate").handler("--docker-plan plan --run third", context)
    expect(execute).toHaveBeenCalledTimes(2)
    expect(host.messages.at(-1)?.details).toMatchObject({
      data: { failure_code: "PI_SESSION_CLOSING" },
    })
  })

  it.each([
    ["LOCAL_CANCELLATION_CLEANUP_PENDING", "cleanup_pending"],
    ["OTHER_FAILURE", "failed"],
  ])("never acknowledges %s as completed cancellation", async (code, status) => {
    const started = deferred<void>()
    const completion = deferred<ApplicationCommandResult>()
    const host = activate(async () => {
      started.resolve()
      return completion.promise
    })
    const evaluation = host
      .command("goppi-evaluate")
      .handler("--docker-plan plan --run demo", context)
    await started.promise
    const cancel = host.command("goppi-cancel").handler("--run demo", context)
    completion.resolve(failure(code))
    await Promise.all([evaluation, cancel])
    expect(host.messages.at(-1)?.details).toEqual({ run_alias: "demo", status })
  })

  it.each([
    [true, "error", { failure_code: "LOCAL_RUN_VIEW_UNREADABLE" }],
    [false, "info", {}],
  ] as const)(
    "says that a completed run has no decision when its view cannot be read: %s",
    async (unreadable, level, details) => {
      const started = deferred<void>()
      const completion = deferred<ApplicationCommandResult>()
      const notify = vi.fn()
      const host = activate(async () => {
        started.resolve()
        return completion.promise
      })
      const evaluation = host
        .command("goppi-evaluate")
        .handler("--docker-plan plan --run demo", context)
      await started.promise
      const cancel = host.command("goppi-cancel").handler("--run demo", {
        ...context,
        hasUI: true,
        ui: { notify, setStatus: () => undefined },
      })
      completion.resolve(
        unreadable
          ? unreadableLocalRunViewRefusal("cycle", ["schema: a later name"])
          : sealApplicationCommandResult({
              schema: "goppi.command_result.v1",
              command: "cycle",
              status: "success",
              code: "COMMAND_COMPLETED",
              exit_code: 0,
              data: {},
              human_review: "required",
              merge_authorized: false,
              revert_authorized: false,
            }),
      )
      await Promise.all([evaluation, cancel])
      const message = host.messages.at(-1)
      const text = unreadable
        ? "goppi demo: completed. The run finished before the cancellation took effect. Its result cannot be read, so there is no decision."
        : "goppi demo: completed"
      expect(message).toMatchObject({ customType: "goppi-cancel", content: text })
      expect(message?.details).toEqual({ run_alias: "demo", status: "completed", ...details })
      expect(notify).toHaveBeenLastCalledWith(text, level)
    },
  )

  it("composes the host signal and tolerates failing progress and notification hooks", async () => {
    const parent = new AbortController()
    parent.abort()
    const execute = vi.fn<GoppiExtensionExecutor>(async (_request, options) => {
      expect(options.signal?.aborted).toBe(true)
      options.onProgress?.({ phase: "preparing" })
      return failure("LOCAL_EXECUTION_CANCELLED")
    })
    const host = activate(execute)
    const ui = {
      notify: () => {
        throw new Error("UI_CANARY")
      },
      setStatus: () => {
        throw new Error("UI_CANARY")
      },
    }
    await expect(
      host.command("goppi-evaluate").handler("--docker-plan plan --run demo", {
        ...context,
        hasUI: true,
        signal: parent.signal,
        ui,
      }),
    ).resolves.toBeUndefined()
    await host.shutdown()
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it("surfaces sanitized message publication failures to the host", async () => {
    const host = activate(async () => failure("LOCAL_EXECUTION_CANCELLED"), true)
    await expect(
      host.command("goppi-evaluate").handler("--docker-plan plan --run demo", context),
    ).rejects.toThrow("GOPPI_MESSAGE_PUBLICATION_FAILED")
    await host.shutdown()
  })
})

function activate(execute: GoppiExtensionExecutor, brokenDisplay = false) {
  const commands = new Map<string, GoppiExtensionCommand>()
  const messages: Array<{ customType: string; details?: unknown }> = []
  let shutdown: (() => Promise<void>) | undefined
  createGoppiExtension(execute)({
    registerCommand: (name, command) => commands.set(name, command),
    on: (_event, handler) => {
      shutdown = handler
    },
    sendMessage: (message, options) => {
      expect(message.display).toBe(true)
      expect(options).toEqual({ triggerTurn: false })
      if (brokenDisplay) throw new Error("UI_CANARY")
      messages.push(message)
    },
  })
  return {
    messages,
    command: (name: string) => {
      const command = commands.get(name)
      if (!command) throw new Error("missing command")
      return command
    },
    shutdown: async () => {
      if (!shutdown) throw new Error("missing shutdown hook")
      await shutdown()
    },
  }
}

function failure(code: string): ApplicationCommandResult {
  return sealApplicationCommandResult({
    schema: "goppi.command_result.v1",
    command: "cycle",
    status: "refused",
    code: "COMMAND_FAILED",
    exit_code: 3,
    data: { failure_code: code, remediation: "Inspect the recorded outcome." },
    human_review: "required",
    merge_authorized: false,
    revert_authorized: false,
  })
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}
