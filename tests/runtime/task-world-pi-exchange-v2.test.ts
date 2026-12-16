import { createHash } from "node:crypto"
import { createContext, Script } from "node:vm"

import { describe, expect, it } from "vitest"

import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { validateTaskWorldPiDockerRequestV5 } from "../../src/runtime/docker-contracts.js"
import {
  TASK_WORLD_PI_GATEWAY_LEDGER,
  type TaskWorldPiFixtureStep,
  taskWorldPiGatewaySource,
  taskWorldPiGatewaySourceDigest,
} from "../../src/runtime/task-world-pi-gateway-source.js"
import { taskWorldPiRequest } from "./task-world-pi-request-fixture.js"

const RAW_EXCHANGE_CAP = 512 * 1024
const RESPONSE_CANARY = "profile-v2-prepared-response"
const fixture: readonly TaskWorldPiFixtureStep[] = [{ kind: "final", text: RESPONSE_CANARY }]
const config = {
  profile: "pi_socket_v2",
  taskId: `task-${"a".repeat(32)}`,
  attemptId: `pi-${"b".repeat(32)}`,
  model: "example-model-1",
  candidateUid: 501,
  maxRequests: 1,
  maxRequestBytes: 1024 * 1024,
  maxOutputTokens: 128,
  deadlineMs: 5_000,
  fixture,
} as const

describe("dormant provider-neutral Pi exchange v2", () => {
  it("accepts the dormant profile through the current v5 validation boundary", () => {
    const historical = taskWorldPiRequest()
    const requestWithoutDigest = {
      ...historical,
      profile: "pi_socket_v2",
    }
    const source = taskWorldPiGatewaySource({
      profile: "pi_socket_v2",
      taskId: historical.task_id,
      attemptId: historical.attempt_id,
      model: historical.model,
      candidateUid: historical.candidate.user.uid,
      maxRequests: historical.gateway.max_requests,
      maxRequestBytes: historical.gateway.max_request_bytes,
      maxOutputTokens: historical.gateway.max_output_tokens,
      deadlineMs: historical.gateway.deadline_ms,
      fixture: historical.gateway.fixture,
    } as unknown as Parameters<typeof taskWorldPiGatewaySource>[0])
    const request = {
      ...requestWithoutDigest,
      gateway: {
        ...historical.gateway,
        source_digest: taskWorldPiGatewaySourceDigest(source),
      },
    }

    const validated = validateTaskWorldPiDockerRequestV5(request)

    expect(validated).toMatchObject({
      ok: true,
      request: { schema: "goppi.docker_process_request.v5", profile: "pi_socket_v2" },
    })
  })

  it("keeps the exact gateway source bytes after sharing its policy and slot program lines", () => {
    const source = taskWorldPiGatewaySource({
      profile: "pi_socket_v2",
      taskId: `task-${"a".repeat(32)}`,
      attemptId: `pi-${"b".repeat(32)}`,
      model: "example-model-2",
      candidateUid: 61_000,
      maxRequests: 2,
      maxRequestBytes: 65_536,
      maxOutputTokens: 512,
      deadlineMs: 60_000,
      fixture: [{ kind: "final", text: "canary-text" }],
    } as unknown as Parameters<typeof taskWorldPiGatewaySource>[0])
    expect(createHash("sha256").update(source).digest("hex")).toBe(
      "613440fd145d41ebd976f1195dae9775539e14036804f645e599257b8a6784df",
    )
  })

  it("records one refusal however many requests arrive after the deadline", async () => {
    const gateway = loadV2Gateway()
    // The deadline is 5,000 ms after start; every request from then on is refused.
    gateway.clock = 5_000
    const late = []
    for (const content of ["one", "two", "three"])
      late.push(await gateway.request(validBody(content)))
    expect(late.map((response) => response.status)).toEqual([403, 403, 403])
    const states = ledgerEvents(gateway).map(({ state }) => state)
    expect(states.filter((state) => state === "rejected_after_deadline")).toHaveLength(1)
    expect(states).not.toContain("admitted")
    expect(gateway.events).not.toContain("provider")
  })

  it("commits request and prepared-response slots before their side effects", async () => {
    const gateway = loadV2Gateway()

    const response = await gateway.request(validBody("ordered"))

    expect(response.status).toBe(200)
    expect(response.body).toContain(RESPONSE_CANARY)
    const links = eventIndexes(gateway.events, "link:")
    expect(links).toHaveLength(2)
    const provider = gateway.events.indexOf("provider")
    const delivery = gateway.events.findIndex((event) => event.startsWith("deliver:"))
    expectDurableCommitBefore(gateway.events, links[0] ?? -1, provider)
    expectDurableCommitBefore(gateway.events, links[1] ?? -1, delivery)
    expect(provider).toBeLessThan(links[1] ?? -1)
  })

  it("uses no-replace slots: identical finals are idempotent and different finals conflict", async () => {
    const identical = loadV2Gateway({ existing: "identical" })
    const repeated = await identical.request(validBody("same"))
    expect(repeated.status).toBe(200)
    expect(repeated.body).toContain(RESPONSE_CANARY)
    expect(identical.events.filter((event) => event === "provider")).toHaveLength(1)
    expect(identical.events.some((event) => event.startsWith("rename:"))).toBe(false)

    const different = loadV2Gateway({ existing: "different" })
    const rejected = await different.request(validBody("different"))
    expect(rejected.body).not.toContain(RESPONSE_CANARY)
    expect(different.events.filter((event) => event === "provider")).toHaveLength(0)
    expect(lastLedgerEvent(different)).toMatchObject({
      state: "rejected_before_forward",
      reason: "exchange_conflict",
    })
  })

  it("fails closed with the exact request and response commit reasons", async () => {
    const requestFailure = loadV2Gateway({ failLink: 1 })
    const beforeForward = await requestFailure.request(validBody("request-failure"))
    expect(beforeForward.body).not.toContain(RESPONSE_CANARY)
    expect(requestFailure.events.filter((event) => event === "provider")).toHaveLength(0)
    expect(lastLedgerEvent(requestFailure)).toMatchObject({
      state: "rejected_before_forward",
      reason: "request_commit_failed",
    })

    const responseFailure = loadV2Gateway({ failLink: 2 })
    const beforeDelivery = await responseFailure.request(validBody("response-failure"))
    expect(responseFailure.events.filter((event) => event === "provider")).toHaveLength(1)
    expect(beforeDelivery.body).not.toContain(RESPONSE_CANARY)
    expect(lastLedgerEvent(responseFailure)).toMatchObject({
      state: "unknown_after_forward",
      reason: "response_commit_failed",
    })
  })

  it("accepts exactly 512 KiB raw exchange bytes and seals one byte over before delivery", async () => {
    const probe = loadV2Gateway()
    const probeResponse = await probe.request(validBody(""))
    expect(probeResponse.status).toBe(200)
    const preparedBytes = Buffer.byteLength(probeResponse.body)
    const emptyRequestBytes = Buffer.byteLength(JSON.stringify(validBody("")))
    const paddingBytes = RAW_EXCHANGE_CAP - preparedBytes - emptyRequestBytes
    expect(paddingBytes).toBeGreaterThan(0)

    const exact = loadV2Gateway()
    const accepted = await exact.request(validBody("x".repeat(paddingBytes)))
    expect(accepted.status).toBe(200)
    expect(accepted.body).toContain(RESPONSE_CANARY)
    expect(exact.events.filter((event) => event.startsWith("link:"))).toHaveLength(2)

    const over = loadV2Gateway()
    const rejected = await over.request(validBody("x".repeat(paddingBytes + 1)))
    expect(over.events.filter((event) => event === "provider")).toHaveLength(1)
    expect(rejected.body).not.toContain(RESPONSE_CANARY)
    expect(lastLedgerEvent(over)).toMatchObject({
      state: "unknown_after_forward",
      reason: "exchange_budget_exceeded",
    })
  })

  it("rejects a first request one byte over 512 KiB before buffering or decoding", async () => {
    const exact = loadV2Gateway()
    const exactResponse = await exact.request(validBodyBytes(RAW_EXCHANGE_CAP))
    expect(exact.events.filter((event) => event === "provider")).toHaveLength(1)
    expect(exact.events.filter((event) => event.startsWith("link:"))).toHaveLength(1)
    expect(exactResponse.body).not.toContain(RESPONSE_CANARY)
    expect(lastLedgerEvent(exact)).toMatchObject({
      state: "unknown_after_forward",
      reason: "exchange_budget_exceeded",
    })

    const over = loadV2Gateway()
    const overResponse = await over.request(validBodyBytes(RAW_EXCHANGE_CAP + 1))
    expect(overResponse.body).not.toContain(RESPONSE_CANARY)
    expect(over.events.filter((event) => event === "provider")).toHaveLength(0)
    expect(over.events.filter((event) => event === "buffer-concat")).toHaveLength(0)
    expect(over.events.filter((event) => event === "utf8-decode")).toHaveLength(0)
    expect(over.events.filter((event) => event.startsWith("link:"))).toHaveLength(0)
    expect(lastLedgerEvent(over)).toMatchObject({
      state: "rejected_before_forward",
      reason: "exchange_budget_exceeded",
    })
  })

  it("stores canonical self-verifying recorded envelopes and bounds existing final serialization", async () => {
    const requestBytes = validBodyBytes(Buffer.byteLength(JSON.stringify(validBody("envelope"))))
    const gateway = loadV2Gateway()
    const response = await gateway.request(requestBytes)
    const slots = [...gateway.files.entries()]
      .filter(([path]) => path.endsWith(".slot"))
      .sort(([left], [right]) => left.localeCompare(right))
    expect(slots).toHaveLength(2)

    const expectedBytes = [requestBytes, Buffer.from(response.body, "utf8")]
    for (const [index, [, serialized]] of slots.entries()) {
      const bytes = expectedBytes[index]
      expect(bytes).toBeDefined()
      const expected = recordedEnvelope(bytes ?? Buffer.alloc(0))
      const text = serialized.toString("utf8")
      expect(JSON.parse(text)).toEqual(expected)
      expect(text).toBe(canonicalJson(expected))
      expect(Buffer.from(expected.base64, "base64")).toEqual(bytes)
      expect(serialized.byteLength).toBeLessThanOrEqual(1024 * 1024)
    }

    for (const preexistingFinal of ["malformed", "oversized"] as const) {
      const refused = loadV2Gateway({ preexistingFinal })
      const result = await refused.request(validBody("preexisting-final"))
      expect(result.body).not.toContain(RESPONSE_CANARY)
      expect(refused.events.filter((event) => event === "provider")).toHaveLength(0)
      expect(lastLedgerEvent(refused)).toMatchObject({
        state: "rejected_before_forward",
        reason: "exchange_conflict",
      })
      if (preexistingFinal === "oversized") {
        expect(
          refused.events.filter((event) => event === "read:/goppi/gateway/000001-request.slot"),
        ).toHaveLength(0)
      }
    }
  })

  it("refuses invalid request UTF-8 before the provider and invalid response UTF-8 before delivery", async () => {
    const invalidRequest = loadV2Gateway()
    const requestBytes = Buffer.from(JSON.stringify(validBody("invalid-request-canary")), "utf8")
    const invalidByte = requestBytes.indexOf("invalid-request-canary")
    expect(invalidByte).toBeGreaterThanOrEqual(0)
    requestBytes[invalidByte] = 0x80

    const requestRejection = await invalidRequest.request(requestBytes)
    expect(requestRejection.body).not.toContain(RESPONSE_CANARY)
    expect(invalidRequest.events.filter((event) => event === "provider")).toHaveLength(0)
    expect(invalidRequest.events.filter((event) => event.startsWith("link:"))).toHaveLength(0)

    const invalidResponse = loadV2Gateway({ invalidUpstreamUtf8: true })
    const responseRejection = await invalidResponse.request(validBody("invalid-response"))
    expect(invalidResponse.events.filter((event) => event === "provider")).toHaveLength(1)
    expect(invalidResponse.events.filter((event) => event.startsWith("link:"))).toHaveLength(1)
    expect(responseRejection.body).toBe("")
    expect(lastLedgerEvent(invalidResponse)).toMatchObject({ state: "unknown_after_forward" })
  })

  it("recovers an identical link-before-directory-fsync residue and rejects a conflicting one", async () => {
    const identical = loadV2Gateway({ crashResidue: "identical" })
    const recovered = await identical.request(validBody("crash-retry"))
    expect(recovered.body).toContain(RESPONSE_CANARY)
    expect(identical.events.filter((event) => event === "provider")).toHaveLength(1)
    const residue = identical.events.indexOf("residue:identical")
    const provider = identical.events.indexOf("provider")
    expect(directorySyncAfter(identical.events, residue)).toBeLessThan(provider)

    const different = loadV2Gateway({ crashResidue: "different" })
    const rejected = await different.request(validBody("crash-retry"))
    expect(rejected.body).not.toContain(RESPONSE_CANARY)
    expect(different.events.filter((event) => event === "provider")).toHaveLength(0)
    expect(lastLedgerEvent(different)).toMatchObject({
      state: "rejected_before_forward",
      reason: "exchange_conflict",
    })
  })
})

function validBody(content: string): Record<string, unknown> {
  return {
    model: "example-model-1",
    stream: true,
    max_tokens: 64,
    messages: [{ role: "user", content }],
    tools: ["read", "bash", "edit", "write", "grep", "find", "ls"].map((name) => ({
      type: "function",
      function: { name },
    })),
  }
}

function validBodyBytes(size: number): Buffer {
  const emptyBytes = Buffer.byteLength(JSON.stringify(validBody("")))
  if (size < emptyBytes) throw new Error("requested body size is too small")
  const bytes = Buffer.from(JSON.stringify(validBody("x".repeat(size - emptyBytes))), "utf8")
  if (bytes.byteLength !== size) throw new Error("request fixture size mismatch")
  return bytes
}

function recordedEnvelope(bytes: Buffer): Readonly<{
  schema: "goppi.task_world_pi_exchange_slot.v2"
  state: "recorded"
  base64: string
  size_bytes: number
  sha256: string
}> {
  return {
    schema: "goppi.task_world_pi_exchange_slot.v2",
    state: "recorded",
    base64: bytes.toString("base64"),
    size_bytes: bytes.byteLength,
    sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
  }
}

type ExistingSlot = "none" | "identical" | "different"

function loadV2Gateway(
  options: Readonly<{
    existing?: ExistingSlot
    failLink?: number
    invalidUpstreamUtf8?: boolean
    crashResidue?: Exclude<ExistingSlot, "none">
    preexistingFinal?: "malformed" | "oversized"
  }> = {},
) {
  const state = {
    clock: 0,
    events: [] as string[],
    files: new Map<string, Buffer>(),
    descriptors: new Map<number, { path: string; flags: string }>(),
    nextDescriptor: 10,
    linkCount: 0,
    residuePlanted: false,
    currentRequestBytes: undefined as Buffer | undefined,
    ledger: [] as string[],
    handler: undefined as
      | ((request: unknown, response: unknown) => Promise<void> | void)
      | undefined,
  }
  const error = (code: string) => Object.assign(new Error(code), { code })
  const fs = {
    openSync(path: string, flags: string) {
      if (
        flags.includes("x") &&
        path.endsWith(".tmp") &&
        options.crashResidue !== undefined &&
        !state.residuePlanted
      ) {
        const requestBytes = state.currentRequestBytes
        if (requestBytes === undefined) throw error("EINVAL")
        const final = path.replace("/.", "/").replace(/\.tmp$/u, ".slot")
        const serialized = Buffer.from(canonicalJson(recordedEnvelope(requestBytes)), "utf8")
        state.files.set(path, serialized)
        state.files.set(
          final,
          options.crashResidue === "identical"
            ? Buffer.from(serialized)
            : Buffer.from("conflicting-slot", "utf8"),
        )
        state.residuePlanted = true
        state.events.push(`residue:${options.crashResidue}`)
      }
      if (flags.includes("x") && state.files.has(path)) throw error("EEXIST")
      if (flags.includes("w")) state.files.set(path, Buffer.alloc(0))
      const descriptor = state.nextDescriptor++
      state.descriptors.set(descriptor, { path, flags })
      state.events.push(`open:${path}:${flags}`)
      return descriptor
    },
    writeSync(descriptor: number, bytes: Buffer, offset: number, length: number) {
      const opened = state.descriptors.get(descriptor)
      if (opened === undefined) throw error("EBADF")
      const chunk = Buffer.from(bytes.subarray(offset, offset + length))
      state.files.set(
        opened.path,
        Buffer.concat([state.files.get(opened.path) ?? Buffer.alloc(0), chunk]),
      )
      if (opened.path === TASK_WORLD_PI_GATEWAY_LEDGER) state.ledger.push(chunk.toString("utf8"))
      state.events.push(`write:${opened.path}`)
      return length
    },
    fsyncSync(descriptor: number) {
      const opened = state.descriptors.get(descriptor)
      if (opened === undefined) throw error("EBADF")
      state.events.push(`fsync:${opened.path}:${opened.flags}`)
    },
    closeSync(descriptor: number) {
      const opened = state.descriptors.get(descriptor)
      if (opened !== undefined) state.events.push(`close:${opened.path}`)
      state.descriptors.delete(descriptor)
    },
    linkSync(temporary: string, final: string) {
      state.linkCount += 1
      state.events.push(`link:${temporary}->${final}`)
      if (options.failLink === state.linkCount) throw error("EIO")
      const temporaryBytes = state.files.get(temporary)
      if (temporaryBytes === undefined) throw error("ENOENT")
      if ((options.existing ?? "none") === "identical") {
        state.files.set(final, Buffer.from(temporaryBytes))
        throw error("EEXIST")
      }
      if (options.existing === "different") {
        state.files.set(final, Buffer.from("conflicting-slot", "utf8"))
        throw error("EEXIST")
      }
      if (state.files.has(final)) throw error("EEXIST")
      state.files.set(final, Buffer.from(temporaryBytes))
    },
    renameSync(temporary: string, final: string) {
      state.events.push(`rename:${temporary}->${final}`)
      const bytes = state.files.get(temporary)
      if (bytes === undefined) throw error("ENOENT")
      state.files.set(final, bytes)
      state.files.delete(temporary)
    },
    readFileSync(path: string) {
      state.events.push(`read:${path}`)
      const bytes = state.files.get(path)
      if (bytes === undefined) throw error("ENOENT")
      return Buffer.from(bytes)
    },
    unlinkSync(path: string) {
      state.files.delete(path)
    },
    lstatSync(path: string) {
      state.events.push(`lstat:${path}`)
      const bytes = state.files.get(path)
      if (bytes === undefined) throw error("ENOENT")
      return { isFile: () => true, size: bytes.byteLength }
    },
    chmodSync: (path: string, mode: number) => state.events.push(`chmod:${path}:${mode}`),
    chownSync: (path: string, uid: number, gid: number) =>
      state.events.push(`chown:${path}:${uid}:${gid}`),
  }
  const http = {
    createServer(handler: typeof state.handler) {
      state.handler = handler
      return {
        listen(path: string, callback: () => void) {
          state.events.push(`listen:${path}`)
          callback()
        },
      }
    },
  }
  class ObservedResponse extends Response {
    constructor(...args: ConstructorParameters<typeof Response>) {
      state.events.push("provider")
      super(
        ...(options.invalidUpstreamUtf8
          ? ([Buffer.from([0x80]), args[1]] as ConstructorParameters<typeof Response>)
          : args),
      )
    }
  }
  class ObservedTextDecoder extends TextDecoder {
    override decode(...args: Parameters<TextDecoder["decode"]>): string {
      state.events.push("utf8-decode")
      return super.decode(...args)
    }
  }
  const ObservedBuffer = new Proxy(Buffer, {
    get(target, property) {
      if (property === "concat")
        return (...args: Parameters<typeof Buffer.concat>) => {
          state.events.push("buffer-concat")
          return Buffer.concat(...args)
        }
      const value = Reflect.get(target, property)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
  const source = taskWorldPiGatewaySource(
    config as unknown as Parameters<typeof taskWorldPiGatewaySource>[0],
  )
  new Script(source).runInContext(
    createContext({
      require: (name: string) => {
        if (name === "node:fs") return fs
        if (name === "node:http") return http
        if (name === "node:crypto") return { createHash }
        throw new Error(`unexpected module: ${name}`)
      },
      process: {
        env: { EXAMPLE_PROVIDER_API_KEY: "must-not-be-read" },
        exit: () => undefined,
        stdout: { write: () => undefined },
      },
      Buffer: ObservedBuffer,
      Response: ObservedResponse,
      TextDecoder: ObservedTextDecoder,
      Date: { now: () => state.clock },
      setTimeout: () => undefined,
    }),
  )
  return Object.assign(state, {
    async request(body: Record<string, unknown> | Buffer) {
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
          state.events.push(`deliver:${this.body}`)
          return this
        },
      }
      const bytes = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body), "utf8")
      state.currentRequestBytes = Buffer.from(bytes)
      if (options.preexistingFinal !== undefined) {
        state.files.set(
          "/goppi/gateway/000001-request.slot",
          options.preexistingFinal === "oversized"
            ? Buffer.alloc(1024 * 1024 + 1)
            : Buffer.from("{", "utf8"),
        )
      }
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

function eventIndexes(events: readonly string[], prefix: string): number[] {
  return events.flatMap((event, index) => (event.startsWith(prefix) ? [index] : []))
}

function directorySyncAfter(events: readonly string[], index: number): number {
  return events.findIndex((event, candidate) => candidate > index && event.endsWith(":r"))
}

function expectDurableCommitBefore(
  events: readonly string[],
  linkIndex: number,
  effectIndex: number,
): void {
  const link = events[linkIndex]
  const temporary = link?.slice("link:".length).split("->", 1)[0]
  expect(temporary).toBeTruthy()
  const write = events.lastIndexOf(`write:${temporary}`, linkIndex)
  const temporarySync = events.lastIndexOf(`fsync:${temporary}:wx`, linkIndex)
  const close = events.lastIndexOf(`close:${temporary}`, linkIndex)
  expect(write).toBeGreaterThanOrEqual(0)
  expect(write).toBeLessThan(temporarySync)
  expect(temporarySync).toBeLessThan(close)
  expect(close).toBeLessThan(linkIndex)
  expect(directorySyncAfter(events, linkIndex)).toBeLessThan(effectIndex)
  expect(linkIndex).toBeLessThan(effectIndex)
}

function ledgerEvents(gateway: Readonly<{ ledger: readonly string[] }>): Record<string, unknown>[] {
  return gateway.ledger
    .join("")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

function lastLedgerEvent(
  gateway: Readonly<{ ledger: readonly string[] }>,
): Record<string, unknown> {
  return ledgerEvents(gateway).at(-1) ?? {}
}
