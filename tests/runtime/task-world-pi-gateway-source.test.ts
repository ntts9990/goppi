import { createHash } from "node:crypto"
import { createContext, Script } from "node:vm"

import { expect, it } from "vitest"

import {
  isTaskWorldPiFixture,
  summarizeTaskWorldPiGatewayLedger,
  TASK_WORLD_PI_GATEWAY_LEDGER,
  TASK_WORLD_PI_GATEWAY_READY,
  TASK_WORLD_PI_GATEWAY_SOCKET,
  TASK_WORLD_PI_LEDGER_EXIT,
  type TaskWorldPiFixtureStep,
  taskWorldPiFixtureDigest,
  taskWorldPiGatewaySource,
  taskWorldPiGatewaySourceDigest,
  taskWorldPiLedgerCollectorSource,
  taskWorldPiRelaySource,
} from "../../src/runtime/task-world-pi-gateway-source.js"

const config = {
  taskId: `task-${"a".repeat(32)}`,
  attemptId: `pi-${"b".repeat(32)}`,
  model: "example-model-1",
  candidateUid: 501,
  maxRequests: 6,
  maxRequestBytes: 64 * 1024,
  maxOutputTokens: 128,
} as const
const fixture: readonly TaskWorldPiFixtureStep[] = [
  {
    kind: "tool_call",
    tool: "write",
    arguments: { path: "src/state.js", content: "export const state = 'fixed'\n" },
  },
  { kind: "final", text: "done" },
]
const externalHost = "api.example-provider.test"
it("builds deterministic, parseable gateway bytes without a credential value", () => {
  const source = taskWorldPiGatewaySource(config)
  expect(() => new Script(source)).not.toThrow()
  expect(taskWorldPiGatewaySource(config)).toBe(source)
  expect(taskWorldPiGatewaySourceDigest(source)).toBe(
    "sha256:7222369bb9389d902e06ab1fa5e46af208ea1d5bc5c6dd51b8e95e019571ac90",
  )
  expect(source).not.toContain("process.env.EXAMPLE_PROVIDER_API_KEY")
  expect(source).not.toContain(externalHost)
  expect(source).toContain(TASK_WORLD_PI_GATEWAY_SOCKET)
  expect(source).toContain(TASK_WORLD_PI_GATEWAY_LEDGER)
  expect(source).not.toContain("deadlineAt")
  expect(source).not.toContain("Bearer proxy-held-key")
  expect(() => new Script(taskWorldPiRelaySource())).not.toThrow()
  expect(taskWorldPiRelaySource()).toContain(TASK_WORLD_PI_GATEWAY_SOCKET)
})

it("refuses an invalid task, attempt or model identity", () => {
  for (const input of [
    { ...config, taskId: "task-other" },
    { ...config, attemptId: "pi-other" },
    { ...config, model: "bad model!" },
    { ...config, candidateUid: -1 },
  ]) {
    expect(() => taskWorldPiGatewaySource(input as typeof config)).toThrow(
      "TASK_WORLD_PI_GATEWAY_CONFIG_INVALID",
    )
  }
})

it("hands the socket to container 0 only as a rootless daemon's host user", () => {
  // A rootless daemon maps container 0 to the host user; the request owner admits it only there.
  expect(taskWorldPiGatewaySource({ ...config, candidateUid: 0 })).toContain(
    "const candidateUid = 0",
  )
})

it("refuses unbounded request counts, body bytes and output tokens", () => {
  for (const input of [
    { ...config, maxRequests: 0 },
    { ...config, maxRequests: 101 },
    { ...config, maxRequestBytes: 1024 * 1024 + 1 },
    { ...config, maxOutputTokens: 8193 },
  ]) {
    expect(() => taskWorldPiGatewaySource(input)).toThrow("TASK_WORLD_PI_GATEWAY_CONFIG_INVALID")
  }
})

it("builds a network-free fixture profile that never reads a provider key", () => {
  const source = taskWorldPiGatewaySource({ ...config, deadlineMs: 5_000, fixture })
  expect(() => new Script(source)).not.toThrow()
  expect(taskWorldPiGatewaySourceDigest(source)).toBe(
    "sha256:db3a4c7064193ffb9dfd97d9d34460ea223f05e5a347da75d291b4df66ce1c78",
  )
  expect(source).not.toContain("EXAMPLE_PROVIDER_API_KEY")
  expect(source).not.toContain(externalHost)
  expect(source).not.toContain("fetch(")
  expect(source).toContain("deadlineAt")
  expect(taskWorldPiFixtureDigest(fixture)).toBe(taskWorldPiFixtureDigest([...fixture]))
  expect(taskWorldPiFixtureDigest(fixture)).not.toBe(taskWorldPiFixtureDigest(fixture.slice(1)))
  for (const input of [
    { ...config, fixture },
    { ...config, deadlineMs: 999, fixture },
    { ...config, deadlineMs: 1_200_001 },
    { ...config, deadlineMs: 5_000, fixture: [] },
    {
      ...config,
      deadlineMs: 5_000,
      fixture: [{ kind: "tool_call", tool: "mcp", arguments: {} }],
    },
  ]) {
    expect(() =>
      taskWorldPiGatewaySource(input as Parameters<typeof taskWorldPiGatewaySource>[0]),
    ).toThrow("TASK_WORLD_PI_GATEWAY_CONFIG_INVALID")
  }
  expect(() =>
    taskWorldPiGatewaySource({
      ...config,
      deadlineMs: 5_000,
      fixture: [{ kind: "tool_call", tool: "write", arguments: { content: '"'.repeat(30_000) } }],
    }),
  ).toThrow("TASK_WORLD_PI_GATEWAY_CONFIG_INVALID")
  expect(isTaskWorldPiFixture([{ kind: "final", text: "x", extra: true }])).toBe(false)
  expect(
    isTaskWorldPiFixture([
      { kind: "tool_call", tool: "bash", arguments: { command: "x".repeat(40_000) } },
    ]),
  ).toBe(false)
})

it("serves fixture responses, rejects after the deadline and exits at the deadline", async () => {
  const gateway = loadGateway(taskWorldPiGatewaySource({ ...config, deadlineMs: 1_000, fixture }))
  expect(gateway.listenPath).toBe(TASK_WORLD_PI_GATEWAY_SOCKET)
  expect(gateway.calls).toEqual([
    ["open", TASK_WORLD_PI_GATEWAY_LEDGER, "wx"],
    ["chmod", TASK_WORLD_PI_GATEWAY_SOCKET, 0o600],
    ["chown", TASK_WORLD_PI_GATEWAY_SOCKET, 501, 0],
  ])
  expect(gateway.stdout).toEqual([`${TASK_WORLD_PI_GATEWAY_READY}\n`])

  gateway.clock = 100
  const first = await gateway.request(validBody())
  expect(first.status).toBe(200)
  expect(first.body).toContain('"name":"write"')
  const wrongModel = await gateway.request({ ...validBody(), model: "example-model-2" })
  expect(wrongModel.status).toBe(422)
  const final = await gateway.request(validBody())
  expect(final.status).toBe(200)
  expect(final.body).toContain('"content":"done"')
  const exhausted = await gateway.request(validBody())
  expect(exhausted.status).toBe(404)

  gateway.clock = 1_000
  const late = await gateway.request(validBody())
  expect(late.status).toBe(403)
  expect(gateway.timers.map((timer) => timer.ms)).toEqual([1_000])
  gateway.timers[0]?.callback()
  expect(gateway.exits).toEqual([0])

  const ledger = gateway.ledger.join("")
  const events = ledger
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>)
  expect(events.map((event) => event["state"])).toEqual([
    "admitted",
    "forwarded",
    "upstream_completed",
    "admitted",
    "rejected_before_forward",
    "admitted",
    "forwarded",
    "upstream_completed",
    "admitted",
    "forwarded",
    "upstream_completed",
    "rejected_after_deadline",
    "deadline_reached",
  ])
  expect(events[10]?.["upstream_status"]).toBe(404)
  expect(events.every((event) => event["attempt_id"] === config.attemptId)).toBe(true)
  const completed = events[2] ?? {}
  expect(completed["prepared_response_sha256"]).toBe(
    `sha256:${createHash("sha256").update(first.body).digest("hex")}`,
  )
  expect(summarizeTaskWorldPiGatewayLedger(ledger, config)).toEqual({
    admitted: 4,
    forwarded: 3,
    upstream_completed: 3,
    unknown_after_forward: 0,
    rejected_before_forward: 1,
    rejected_after_deadline: 1,
    unresolved: 0,
    deadline_reached: true,
  })
})

it("summarizes only an exact, well-ordered ledger for the bound attempt", () => {
  const line = (event: Record<string, unknown>) =>
    `${JSON.stringify({ task_id: config.taskId, attempt_id: config.attemptId, ...event })}\n`
  const admitted = line({ request: 1, state: "admitted" })
  const forwarded = line({ request: 1, state: "forwarded" })
  expect(summarizeTaskWorldPiGatewayLedger("", config)).toMatchObject({ admitted: 0 })
  expect(summarizeTaskWorldPiGatewayLedger(admitted + forwarded, config)).toMatchObject({
    admitted: 1,
    unresolved: 1,
  })
  for (const text of [
    forwarded,
    admitted + admitted,
    admitted.trimEnd(),
    line({ request: 2, state: "admitted" }),
    admitted + line({ request: 1, state: "upstream_completed" }),
    `${JSON.stringify({ task_id: config.taskId, attempt_id: `pi-${"c".repeat(32)}`, request: 1, state: "admitted" })}\n`,
    "not-json\n",
  ]) {
    expect(summarizeTaskWorldPiGatewayLedger(text, config)).toBeNull()
  }
})

it("prints a bounded ledger collector without reading other volume entries", () => {
  const source = taskWorldPiLedgerCollectorSource(4_096)
  expect(() => new Script(source)).not.toThrow()
  expect(source).toContain(TASK_WORLD_PI_GATEWAY_LEDGER)
  expect(source).not.toContain(TASK_WORLD_PI_GATEWAY_SOCKET)
  const run = (fs: Record<string, unknown>) => {
    const out: string[] = []
    try {
      new Script(source).runInContext(
        createContext({
          require: () => fs,
          Buffer,
          process: {
            stdout: { write: (text: string) => out.push(text) },
            exit: (code: number) => {
              throw { exit: code }
            },
          },
        }),
      )
    } catch (stop) {
      return { exit: (stop as { exit: number }).exit, out: out.join("") }
    }
    return { exit: 0, out: out.join("") }
  }
  const file = (size: number) => ({ isFile: () => true, size })
  const failing = (code: string) => () => {
    throw Object.assign(new Error(code), { code })
  }
  // Every abnormal outcome the executor seals has its own defined exit status.
  expect(run({ lstatSync: failing("ENOENT") }).exit).toBe(TASK_WORLD_PI_LEDGER_EXIT.absent)
  expect(run({ lstatSync: failing("EACCES") }).exit).toBe(TASK_WORLD_PI_LEDGER_EXIT.unreadable)
  expect(run({ lstatSync: () => ({ isFile: () => false, size: 1 }) }).exit).toBe(
    TASK_WORLD_PI_LEDGER_EXIT.unsupported,
  )
  expect(run({ lstatSync: () => file(4_097) }).exit).toBe(TASK_WORLD_PI_LEDGER_EXIT.tooLarge)
  expect(run({ lstatSync: () => file(3), readFileSync: failing("EIO") }).exit).toBe(
    TASK_WORLD_PI_LEDGER_EXIT.unreadable,
  )
  expect(
    run({ lstatSync: () => file(3), readFileSync: () => Buffer.from("ab\n", "utf8") }),
  ).toEqual({ exit: 0, out: Buffer.from("ab\n", "utf8").toString("base64") })
  expect(() => taskWorldPiLedgerCollectorSource(0)).toThrow(
    "TASK_WORLD_PI_LEDGER_COLLECTOR_INVALID",
  )
})

function validBody(): Record<string, unknown> {
  return {
    model: "example-model-1",
    stream: true,
    max_tokens: 64,
    messages: [{ role: "user", content: "fix" }],
    tools: ["read", "bash", "edit", "write", "grep", "find", "ls"].map((name) => ({
      type: "function",
      function: { name },
    })),
  }
}

function loadGateway(source: string) {
  const state = {
    clock: 0,
    listenPath: undefined as string | undefined,
    calls: [] as unknown[][],
    ledger: [] as string[],
    stdout: [] as string[],
    exits: [] as number[],
    timers: [] as { callback: () => void; ms: number }[],
    handler: undefined as
      | ((request: unknown, response: unknown) => Promise<void> | void)
      | undefined,
  }
  const fs = {
    openSync: (path: string, flags: string) => {
      if (path === TASK_WORLD_PI_GATEWAY_LEDGER) state.calls.push(["open", path, flags])
      return path === TASK_WORLD_PI_GATEWAY_LEDGER ? 10 : 11
    },
    fsyncSync: () => undefined,
    closeSync: () => undefined,
    writeSync: (_fd: number, bytes: Buffer, offset: number, length: number) => {
      state.ledger.push(Buffer.from(bytes.subarray(offset, offset + length)).toString("utf8"))
      return length
    },
    chmodSync: (path: string, mode: number) => state.calls.push(["chmod", path, mode]),
    chownSync: (path: string, uid: number, gid: number) =>
      state.calls.push(["chown", path, uid, gid]),
  }
  const http = {
    createServer: (handler: typeof state.handler) => {
      state.handler = handler
      return {
        listen: (path: string, callback: () => void) => {
          state.listenPath = path
          callback()
        },
      }
    },
  }
  const modules: Record<string, unknown> = {
    "node:fs": fs,
    "node:http": http,
    "node:crypto": { createHash },
  }
  const context = createContext({
    require: (name: string) => modules[name],
    process: {
      env: { EXAMPLE_PROVIDER_API_KEY: "must-not-be-read" },
      exit: (code: number) => state.exits.push(code),
      stdout: { write: (text: string) => state.stdout.push(text) },
    },
    Buffer,
    Response,
    Date: { now: () => state.clock },
    setTimeout: (callback: () => void, ms: number) => state.timers.push({ callback, ms }),
  })
  new Script(source).runInContext(context)
  return Object.assign(state, {
    async request(body: Record<string, unknown>) {
      const response = {
        status: 0,
        body: "",
        headersSent: false,
        writeHead(status: number) {
          this.status = status
          this.headersSent = true
          return this
        },
        end(content?: Buffer | string) {
          this.body = content === undefined ? "" : content.toString()
          return this
        },
      }
      const bytes = Buffer.from(JSON.stringify(body), "utf8")
      await state.handler?.(
        {
          method: "POST",
          url: "/v1/chat/completions",
          async *[Symbol.asyncIterator]() {
            yield bytes
          },
        },
        response,
      )
      return response
    },
  })
}
