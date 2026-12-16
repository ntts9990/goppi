import { createHash } from "node:crypto"
import { readdir, readFile } from "node:fs/promises"
import type { ServerResponse } from "node:http"
import type net from "node:net"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"

import { taskWorldLiveBudgetExhausted } from "../../src/contracts/task-world-live-attempt.js"
import { taskWorldPiConnectRelayTestProfileSource } from "../../src/runtime/task-world-pi-connect-relay.js"
import { parseTaskWorldPiExchangeV2Slot } from "../../src/runtime/task-world-pi-exchange-v2.js"
import { summarizeTaskWorldPiGatewayLedger } from "../../src/runtime/task-world-pi-gateway-source.js"
import {
  TASK_WORLD_PI_LIVE_LEDGER_SCHEMA,
  type TaskWorldPiLiveGatewayInput,
  taskWorldPiLiveGatewaySource,
  taskWorldPiLiveGatewayTestProfileSource,
} from "../../src/runtime/task-world-pi-live-gateway.js"
import { scanForCredentialLeak } from "../../src/security/credential-leak-scan.js"
import {
  EXAMPLE_CREDENTIAL_ENV,
  EXAMPLE_ENDPOINT,
  EXAMPLE_MODEL,
} from "../support/provider-selection.js"
import {
  authority,
  chatRequest,
  freePort,
  type GatewayEvidence,
  gatewayRoot,
  type LedgerEvent,
  leakStatus,
  type PiResponse,
  piRequest,
  readEvidence,
  removeRoot,
  SYNTHETIC_KEY,
  sseBody,
  startGateway,
  startProgram,
  startTcp,
  startUpstream,
  type UpstreamCall,
  type UpstreamHandler,
} from "./task-world-pi-live-harness.js"
import { createTestAuthority } from "./test-x509.js"

const config: TaskWorldPiLiveGatewayInput = {
  profile: "pi_live_openai_compatible_v1",
  taskId: `task-${"a".repeat(32)}`,
  attemptId: `pi-${"b".repeat(32)}`,
  endpoint: EXAMPLE_ENDPOINT,
  credentialEnvName: EXAMPLE_CREDENTIAL_ENV,
  model: EXAMPLE_MODEL,
  candidateUid: 61_000,
  relay: { host: "127.0.0.1", port: 18_080 },
  maxRequests: 4,
  maxRequestBytes: 256 * 1024,
  maxOutputTokens: 512,
  requestTimeoutMs: 5_000,
  deadlineMs: 60_000,
}
const RAW_CAP = 512 * 1024
const sha256 = (bytes: Uint8Array | string) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`
const measurements: Record<string, Record<string, number>>[] = []

type Target =
  | Readonly<{
      kind: "upstream"
      handler: UpstreamHandler
      certificate?: ReturnType<typeof authority.issue>
    }>
  | Readonly<{ kind: "tcp"; onSocket: (socket: net.Socket) => void }>
  | Readonly<{ kind: "unresolvable" }>

type Relay = "real" | Readonly<{ fake: (socket: net.Socket) => void }> | "closed"

type Outcome = Readonly<{
  pi: readonly PiResponse[]
  ledgerAtFirstDelivery: readonly LedgerEvent[]
  evidence: GatewayEvidence
  calls: readonly UpstreamCall[]
  channels: readonly Uint8Array[]
}>

async function scenario(
  target: Target,
  options: Readonly<{
    relay?: Relay
    requests?: readonly unknown[]
    input?: Partial<TaskWorldPiLiveGatewayInput>
    label?: string
    key?: string
    /** Sends the requests together, each 50 ms after the previous one. */
    concurrent?: boolean
  }> = {},
): Promise<Outcome> {
  const cleanups: (() => Promise<void>)[] = []
  const root = await gatewayRoot()
  cleanups.push(() => removeRoot(root))
  try {
    let dial = { host: "127.0.0.1", port: 1 }
    let calls: readonly UpstreamCall[] = []
    if (target.kind === "upstream") {
      const upstream = await startUpstream(target.handler, target.certificate)
      cleanups.push(() => upstream.close())
      dial = { host: "127.0.0.1", port: upstream.port }
      calls = upstream.calls
    } else if (target.kind === "tcp") {
      const tcp = await startTcp(target.onSocket)
      cleanups.push(() => tcp.close())
      dial = { host: "127.0.0.1", port: tcp.port }
    } else dial = { host: "goppi-tr3f1.invalid", port: 443 }

    const relay = options.relay ?? "real"
    const relayChannels: (() => Buffer)[] = []
    let relayPort: number
    if (relay === "real") {
      relayPort = await freePort()
      const program = await startProgram(
        taskWorldPiConnectRelayTestProfileSource(
          {
            endpoint: options.input?.endpoint ?? config.endpoint,
            listenPort: relayPort,
            headerTimeoutMs: 10_000,
            idleTimeoutMs: 10_000,
          },
          dial,
        ),
        { env: {}, ready: "goppi-relay-ready\n" },
      )
      cleanups.push(() => program.stop())
      relayChannels.push(program.stdout, program.stderr)
    } else if (relay === "closed") relayPort = await freePort()
    else {
      const fake = await startTcp(relay.fake)
      cleanups.push(() => fake.close())
      relayPort = fake.port
    }

    const source = taskWorldPiLiveGatewayTestProfileSource(
      { ...config, relay: { host: "127.0.0.1", port: relayPort }, ...options.input },
      authority.certPem,
    )
    const gateway = await startGateway(source, root, {
      EXAMPLE_PROVIDER_API_KEY: options.key ?? SYNTHETIC_KEY,
    })
    cleanups.push(() => gateway.stop())
    const pi: PiResponse[] = []
    let ledgerAtFirstDelivery: LedgerEvent[] = []
    const requests = options.requests ?? [chatRequest()]
    if (options.concurrent === true) {
      pi.push(
        ...(await Promise.all(
          requests.map(async (request, index) => {
            await new Promise((resolve) => setTimeout(resolve, index * 50))
            return piRequest(root, request)
          }),
        )),
      )
    } else
      for (const [index, request] of requests.entries()) {
        const response = await piRequest(root, request)
        if (index === 0) {
          const text = (await readFile(join(root, "requests.ndjson"))).toString("utf8")
          ledgerAtFirstDelivery = text
            .trimEnd()
            .split("\n")
            .map((line) => JSON.parse(line) as LedgerEvent)
        }
        pi.push(response)
      }
    await gateway.stop()
    const evidence = await readEvidence(root)
    if (options.label !== undefined) {
      const first = calls[0]
      measurements.push({
        [options.label]: {
          pi_request_bytes: Buffer.byteLength(
            JSON.stringify(options.requests?.[0] ?? chatRequest()),
          ),
          forwarded_body_bytes: first?.body.byteLength ?? 0,
          upstream_request_header_bytes:
            first === undefined ? 0 : Buffer.byteLength(first.rawHeaders.join("\r\n")),
          upstream_response_body_bytes: Number(
            evidence.ledger.find((event) => event["state"] === "response_settled")?.[
              "body_bytes"
            ] ?? 0,
          ),
          pi_visible_bytes: pi[0]?.visible.byteLength ?? 0,
          ledger_bytes: evidence.ledgerBytes.byteLength,
          slot_bytes: [...evidence.slots.values()].reduce((sum, slot) => sum + slot.byteLength, 0),
        },
      })
    }
    return {
      pi,
      ledgerAtFirstDelivery,
      evidence,
      calls,
      channels: [
        ...evidence.files,
        gateway.stdout(),
        gateway.stderr(),
        ...relayChannels.map((read) => read()),
        ...pi.map((response) => response.visible),
      ],
    }
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup()
  }
}

function sse(
  response: ServerResponse,
  body: string | Buffer,
  status = 200,
  headers: Record<string, string> = {},
) {
  response.writeHead(status, { "content-type": "text/event-stream", ...headers }).end(body)
}

function states(evidence: GatewayEvidence): unknown[] {
  return evidence.ledger.map((event) => event["state"])
}

function settled(evidence: GatewayEvidence): LedgerEvent {
  return evidence.ledger.find((event) => event["state"] === "response_settled") ?? {}
}

/** Every case: the key is absent from every persisted and visible channel, and Pi never saw it. */
function expectNoLeak(outcome: Outcome, key = SYNTHETIC_KEY): void {
  expect(leakStatus(outcome.channels, key)).toBe("clean")
  for (const event of outcome.evidence.ledger) {
    expect(event["schema"]).toBe(TASK_WORLD_PI_LIVE_LEDGER_SCHEMA)
    expect(event["task_id"]).toBe(config.taskId)
  }
}

function expectFixedRefusal(response: PiResponse | undefined): void {
  expect(response?.status).toBe(502)
  expect(JSON.parse(response?.body.toString("utf8") ?? "{}")).toEqual({
    error: {
      type: "goppi_gateway",
      message: "provider exchange incomplete; see the attempt ledger",
    },
  })
}

const PROVIDER_HEADER = "provider-header-marker"

describe("live OpenAI-compatible gateway program", () => {
  afterAll(() => {
    if (process.env["GOPPI_TR3F1_MEASURE"] === "1")
      process.stdout.write(`${JSON.stringify(measurements, null, 1)}\n`)
  })

  it("delivers a clean, committed, terminal 2xx stream with fixed headers only after sealing it", async () => {
    const body = sseBody("live-ok")
    const outcome = await scenario(
      {
        kind: "upstream",
        handler: (_request, response) =>
          sse(response, body, 200, { "x-provider": PROVIDER_HEADER }),
      },
      { label: "clean_2xx" },
    )

    expect(outcome.pi[0]?.status).toBe(200)
    expect(outcome.pi[0]?.body.toString("utf8")).toBe(body)
    const headerNames = (outcome.pi[0]?.rawHeaders ?? []).filter((_value, index) => index % 2 === 0)
    expect(headerNames.map((name) => name.toLowerCase()).sort()).toEqual([
      "cache-control",
      "connection",
      "content-length",
      "content-type",
      "keep-alive",
    ])
    expect(outcome.pi[0]?.visible.toString("latin1")).not.toContain(PROVIDER_HEADER)
    expect(states(outcome.evidence)).toEqual([
      "started",
      "admitted",
      "forward_intent",
      "http_response_received",
      "response_settled",
    ])
    expect(outcome.ledgerAtFirstDelivery.map((event) => event["state"])).toContain(
      "response_settled",
    )
    expect(settled(outcome.evidence)).toMatchObject({
      status: 200,
      body_state: "complete",
      body_bytes: Buffer.byteLength(body),
      body_sha256: sha256(body),
      scan: "clean",
      slot: "recorded",
      model_completion: "complete",
      completion_reason: null,
      finish_reason: "stop",
      delivery: "provider_body",
    })

    const call = outcome.calls[0]
    expect(outcome.calls).toHaveLength(1)
    expect(call?.servername).toBe("api.example-provider.test")
    expect(call?.method).toBe("POST")
    expect(call?.url).toBe("/v1/chat/completions")
    expect(call?.headers.host).toBe("api.example-provider.test")
    expect(call?.headers.authorization).toBe(`Bearer ${SYNTHETIC_KEY}`)
    expect(call?.headers["accept-encoding"]).toBe("identity")
    // The Authorization header is the only place the key reaches.
    const keyed = (call?.rawHeaders ?? []).filter((value) => value.includes(SYNTHETIC_KEY))
    expect(keyed).toEqual([`Bearer ${SYNTHETIC_KEY}`])
    expect(scanForCredentialLeak([SYNTHETIC_KEY], [call?.body ?? Buffer.alloc(0)]).status).toBe(
      "clean",
    )
    expect(call?.body.toString("utf8")).toBe(JSON.stringify(chatRequest()))

    const request = parseTaskWorldPiExchangeV2Slot(
      outcome.evidence.slots.get("000001-request.slot") ?? Buffer.alloc(0),
    )
    const response = parseTaskWorldPiExchangeV2Slot(
      outcome.evidence.slots.get("000001-response.slot") ?? Buffer.alloc(0),
    )
    expect(request?.state).toBe("recorded")
    expect(response).toMatchObject({ state: "recorded", sha256: sha256(body) })
    expect(
      outcome.evidence.ledger.find((event) => event["state"] === "forward_intent"),
    ).toMatchObject({
      received_sha256: request?.sha256,
      request_sha256: sha256(JSON.stringify(chatRequest())),
    })
    expect(
      summarizeTaskWorldPiGatewayLedger(outcome.evidence.ledgerBytes.toString("utf8"), config),
    ).toBeNull()
    expectNoLeak(outcome)
  })

  it("continues across turns and stops dispatching at the request limit", async () => {
    const outcome = await scenario(
      { kind: "upstream", handler: (_request, response) => sse(response, sseBody("turn")) },
      {
        requests: [
          chatRequest("one"),
          chatRequest("two"),
          chatRequest("three"),
          chatRequest("four"),
        ],
        input: { maxRequests: 2 },
      },
    )
    expect(outcome.pi.map((response) => response.status)).toEqual([200, 200, 403, 403])
    expect(outcome.calls).toHaveLength(2)
    // Every request past the limit is refused; the ledger records the refusal once.
    expect(states(outcome.evidence).at(-1)).toBe("rejected_request_limit")
    expect(
      states(outcome.evidence).filter((state) => state === "rejected_request_limit"),
    ).toHaveLength(1)
    expect(states(outcome.evidence).filter((state) => state === "forward_intent")).toHaveLength(2)
    expectNoLeak(outcome)
  })

  const incompleteStreams: readonly (readonly [string, string, string])[] = [
    ["malformed JSON chunk", "data: {not json\n\ndata: [DONE]\n\n", "malformed_stream"],
    ["missing [DONE]", sseBody("partial", "stop", false), "missing_terminal_event"],
    ["unterminated last event", sseBody("x").slice(0, -1), "missing_terminal_event"],
    [
      "no finish_reason",
      'data: {"choices":[{"index":0,"delta":{"content":"x"}}]}\n\ndata: [DONE]\n\n',
      "missing_finish_reason",
    ],
    [
      "a second finish_reason in the same choice",
      `${sseBody("x")}`.replace(
        "data: [DONE]",
        'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]',
      ),
      "malformed_stream",
    ],
    [
      "a choice other than index 0",
      'data: {"choices":[{"index":1,"delta":{"content":"x"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      "malformed_stream",
    ],
    [
      "content after finish_reason",
      `${sseBody("x")}`.replace(
        "data: [DONE]",
        'data: {"choices":[{"index":0,"delta":{"content":"late"},"finish_reason":null}]}\n\ndata: [DONE]',
      ),
      "malformed_stream",
    ],
    ["leading byte-order mark", `\ufeff${sseBody("x")}`, "malformed_stream"],
    [
      "stream error object",
      'data: {"error":{"message":"overloaded"}}\n\ndata: [DONE]\n\n',
      "malformed_stream",
    ],
    ["data after [DONE]", `${sseBody("x")}data: {"choices":[]}\n\n`, "malformed_stream"],
  ]
  it.each(incompleteStreams)(
    "records a 2xx %s as received but model-incomplete and halts",
    async (_name, body, reason) => {
      const outcome = await scenario(
        { kind: "upstream", handler: (_request, response) => sse(response, body) },
        { requests: [chatRequest(), chatRequest("retry")] },
      )
      expectFixedRefusal(outcome.pi[0])
      expect(outcome.pi[1]?.status).toBe(403)
      expect(outcome.calls).toHaveLength(1)
      expect(settled(outcome.evidence)).toMatchObject({
        status: 200,
        body_state: "complete",
        scan: "clean",
        slot: "recorded",
        model_completion: "incomplete",
        completion_reason: reason,
        delivery: "gateway_refusal",
      })
      expect(states(outcome.evidence).at(-1)).toBe("rejected_after_halt")
      expectNoLeak(outcome)
    },
  )

  it("keeps exact truncated bytes as evidence without delivering them", async () => {
    const partial = sseBody("cut").slice(0, 40)
    const outcome = await scenario({
      kind: "upstream",
      handler: (_request, response) => {
        response.writeHead(200, { "content-type": "text/event-stream", "content-length": "4096" })
        response.write(partial, () => setTimeout(() => response.socket?.destroy(), 50))
      },
    })
    expectFixedRefusal(outcome.pi[0])
    expect(settled(outcome.evidence)).toMatchObject({
      status: 200,
      body_state: "truncated",
      body_sha256: sha256(partial),
      slot: "recorded",
      model_completion: "incomplete",
      completion_reason: "truncated",
    })
    expectNoLeak(outcome)
  })

  it("refuses an oversized 2xx body without persisting or delivering it", async () => {
    const outcome = await scenario(
      {
        kind: "upstream",
        handler: (_request, response) => sse(response, Buffer.alloc(RAW_CAP + 1, 0x61)),
      },
      { label: "oversize_2xx" },
    )
    expectFixedRefusal(outcome.pi[0])
    expect(settled(outcome.evidence)).toMatchObject({
      status: 200,
      body_state: "oversize",
      body_bytes: null,
      slot: "none",
      scan: "not_run",
      completion_reason: "oversize",
    })
    expect(outcome.evidence.slots.has("000001-response.slot")).toBe(false)
    expectNoLeak(outcome)
  })

  it("times out a stalled 2xx body as received and incomplete", async () => {
    const outcome = await scenario(
      {
        kind: "upstream",
        handler: (_request, response) => {
          response.writeHead(200, { "content-type": "text/event-stream" })
          response.write(sseBody("slow", "stop", false).slice(0, 30))
        },
      },
      { input: { requestTimeoutMs: 1_000 } },
    )
    expectFixedRefusal(outcome.pi[0])
    expect(settled(outcome.evidence)).toMatchObject({
      status: 200,
      body_state: "timeout",
      completion_reason: "timeout",
    })
    expectNoLeak(outcome)
  })

  it.each([
    [302, { location: "https://api.example-provider.test/v1/chat/completions?again=1" }],
    [401, {}],
    [429, {}],
    [503, {}],
  ] as const)(
    "records HTTP %i as received non-completion and never follows it",
    async (status, headers) => {
      const outcome = await scenario({
        kind: "upstream",
        handler: (_request, response) =>
          response
            .writeHead(status, { "content-type": "application/json", ...headers })
            .end('{"error":{"code":"x"}}'),
      })
      expectFixedRefusal(outcome.pi[0])
      expect(outcome.calls).toHaveLength(1)
      expect(
        outcome.evidence.ledger.find((event) => event["state"] === "http_response_received"),
      ).toMatchObject({ status })
      expect(settled(outcome.evidence)).toMatchObject({
        status,
        slot: "recorded",
        model_completion: "incomplete",
        completion_reason: "http_status",
      })
      expect(outcome.pi[0]?.visible.toString("latin1")).not.toContain("location")
      expectNoLeak(outcome)
    },
  )

  const unknownContact: readonly (readonly [
    string,
    Target,
    Relay,
    string,
    Partial<TaskWorldPiLiveGatewayInput>,
  ])[] = [
    ["relay not listening", { kind: "unresolvable" }, "closed", "relay_connect_failed", {}],
    [
      "relay refuses CONNECT",
      { kind: "unresolvable" },
      { fake: (socket) => socket.end("HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n") },
      "tunnel_refused",
      {},
    ],
    [
      "relay accepts then drops before answering",
      { kind: "unresolvable" },
      { fake: (socket) => socket.once("data", () => socket.destroy()) },
      "relay_connect_failed",
      {},
    ],
    ["DNS failure in the relay", { kind: "unresolvable" }, "real", "tunnel_refused", {}],
    [
      "upstream certificate from another CA",
      {
        kind: "upstream",
        handler: () => undefined,
        certificate: createTestAuthority("other").issue("api.example-provider.test"),
      },
      "real",
      "tls_failed",
      {},
    ],
    [
      "upstream certificate for another host",
      { kind: "upstream", handler: () => undefined, certificate: authority.issue("evil.example") },
      "real",
      "tls_failed",
      {},
    ],
    [
      "upstream socket accepted then dropped",
      { kind: "tcp", onSocket: (socket) => socket.destroy() },
      "real",
      "tls_failed",
      {},
    ],
    [
      "upstream closes after reading the request",
      { kind: "upstream", handler: (request) => request.socket.destroy() },
      "real",
      "closed_before_headers",
      {},
    ],
    [
      "no response headers before the timeout",
      { kind: "upstream", handler: () => undefined },
      "real",
      "timeout",
      { requestTimeoutMs: 1_000 },
    ],
  ]
  it.each(unknownContact)(
    "records %s after forward intent as contact unknown",
    async (_name, target, relay, reason, input) => {
      const outcome = await scenario(target, {
        relay,
        input,
        requests: [chatRequest(), chatRequest("retry")],
      })
      expectFixedRefusal(outcome.pi[0])
      expect(outcome.pi[1]?.status).toBe(403)
      expect(states(outcome.evidence)).toEqual([
        "started",
        "admitted",
        "forward_intent",
        "contact_unknown_after_forward",
        "rejected_after_halt",
      ])
      expect(outcome.evidence.ledger[3]).toMatchObject({ request: 1, reason })
      expect(outcome.calls.length).toBeLessThanOrEqual(1)
      expect(outcome.evidence.slots.has("000001-request.slot")).toBe(true)
      expect(outcome.evidence.slots.has("000001-response.slot")).toBe(false)
      expectNoLeak(outcome)
    },
  )

  const base64Key = Buffer.from(SYNTHETIC_KEY).toString("base64")
  const leakingBodies: readonly (readonly [string, string])[] = [
    ["raw", sseBody(`echo ${SYNTHETIC_KEY}`)],
    ["base64", sseBody(`encoded ${base64Key}`)],
    ["split by spaces", sseBody(SYNTHETIC_KEY.split("").join(" "))],
    ["split by zero-width characters", sseBody(SYNTHETIC_KEY.split("").join("​"))],
    [
      "JSON-escaped",
      `data: {"choices":[{"index":0,"delta":{"content":"${[...SYNTHETIC_KEY].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("")}"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n`,
    ],
  ]
  it.each(leakingBodies)(
    "withholds a body carrying the key (%s) as digest only",
    async (_name, body) => {
      const outcome = await scenario(
        { kind: "upstream", handler: (_request, response) => sse(response, body) },
        _name === "raw" ? { label: "withheld_raw" } : {},
      )
      expectFixedRefusal(outcome.pi[0])
      expect(settled(outcome.evidence)).toMatchObject({
        status: 200,
        scan: "credential_detected",
        slot: "withheld",
        body_sha256: sha256(body),
        model_completion: "incomplete",
        completion_reason: "credential_withheld",
        delivery: "gateway_refusal",
      })
      expect(
        parseTaskWorldPiExchangeV2Slot(
          outcome.evidence.slots.get("000001-response.slot") ?? Buffer.alloc(0),
        ),
      ).toEqual({
        schema: "goppi.task_world_pi_exchange_slot.v2",
        state: "withheld",
        reason: "credential_detected",
        sha256: sha256(body),
      })
      expectNoLeak(outcome)
    },
  )

  it("withholds a response whose upstream header carries the key; no header reaches Pi", async () => {
    const outcome = await scenario({
      kind: "upstream",
      handler: (_request, response) =>
        sse(response, sseBody("ok"), 200, { "x-echo": `Bearer ${SYNTHETIC_KEY}` }),
    })
    expectFixedRefusal(outcome.pi[0])
    expect(settled(outcome.evidence)).toMatchObject({
      scan: "credential_detected",
      slot: "withheld",
    })
    expectNoLeak(outcome)
  })

  it("fails closed without persisting or delivering when the scan cannot finish", async () => {
    // A terminal sequence left open across the body/header boundary hides whether the key spans it.
    // The key has no dot, so neither side holds a whole scannable part of it.
    const key = "goppiTr3f1SyntheticDotlessKey0123456789"
    const body = `${key.slice(0, 15)}\u001b[${"0".repeat(5_000)}`
    const outcome = await scenario(
      {
        kind: "upstream",
        handler: (_request, response) => {
          response.statusMessage = `m${key.slice(15)}`
          response.writeHead(200, { "content-type": "text/event-stream" }).end(body)
        },
      },
      { key },
    )
    expectFixedRefusal(outcome.pi[0])
    expect(settled(outcome.evidence)).toMatchObject({
      scan: "scan_failed",
      slot: "none",
      completion_reason: "scan_failed",
      delivery: "gateway_refusal",
    })
    expect(outcome.evidence.slots.has("000001-response.slot")).toBe(false)
    expectNoLeak(outcome, key)
  })

  it.each(["stop", "tool_calls", "length"])(
    "delivers a stream finishing with %s",
    async (reason) => {
      const body = sseBody("finished", reason)
      const outcome = await scenario({
        kind: "upstream",
        handler: (_request, response) => sse(response, body),
      })
      expect(outcome.pi[0]?.status).toBe(200)
      expect(settled(outcome.evidence)).toMatchObject({
        model_completion: "complete",
        completion_reason: null,
        finish_reason: reason,
        delivery: "provider_body",
      })
      expectNoLeak(outcome)
    },
  )

  it.each([
    [
      "an earlier event",
      'data: {"choices":[{"index":0,"delta":{"content":"a"},"finish_reason":"network_error"}]}\n\ndata: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    ],
    [
      "another choice of the same chunk",
      'data: {"choices":[{"index":0,"delta":{},"finish_reason":"network_error"},{"index":1,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    ],
  ])("refuses a network_error finish in %s even when stop follows", async (_name, body) => {
    const outcome = await scenario(
      { kind: "upstream", handler: (_request, response) => sse(response, body) },
      { requests: [chatRequest(), chatRequest("retry")] },
    )
    expectFixedRefusal(outcome.pi[0])
    expect(outcome.pi[1]?.status).toBe(403)
    expect(settled(outcome.evidence)).toMatchObject({
      model_completion: "incomplete",
      completion_reason: "provider_finish_reason",
      finish_reason: "network_error",
      delivery: "gateway_refusal",
    })
    expectNoLeak(outcome)
  })

  it("accepts a usage-only chunk with empty choices after the finish", async () => {
    const body = sseBody("x").replace(
      "data: [DONE]",
      'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":1}}\n\ndata: [DONE]',
    )
    const outcome = await scenario({
      kind: "upstream",
      handler: (_request, response) => sse(response, body),
    })
    expect(outcome.pi[0]?.status).toBe(200)
    expect(settled(outcome.evidence)).toMatchObject({
      model_completion: "complete",
      finish_reason: "stop",
    })
    expectNoLeak(outcome)
  })

  it.each([
    ["sensitive", "sensitive"],
    ["model_context_window_exceeded", "model_context_window_exceeded"],
    ["network_error", "network_error"],
    ["an unknown value", "Weird Value!\u0007"],
    ["an overlong value", "x".repeat(200)],
  ])("refuses a stream finishing with %s and keeps the bounded value", async (_name, reason) => {
    const outcome = await scenario(
      {
        kind: "upstream",
        handler: (_request, response) => sse(response, sseBody("stopped", reason)),
      },
      { requests: [chatRequest(), chatRequest("retry")] },
    )
    expectFixedRefusal(outcome.pi[0])
    expect(outcome.pi[1]?.status).toBe(403)
    expect(outcome.calls).toHaveLength(1)
    expect(settled(outcome.evidence)).toMatchObject({
      slot: "recorded",
      model_completion: "incomplete",
      completion_reason: "provider_finish_reason",
      finish_reason: reason.replace(/[^A-Za-z0-9_.:-]/gu, "_").slice(0, 64),
      delivery: "gateway_refusal",
    })
    expect(states(outcome.evidence).at(-1)).toBe("rejected_after_halt")
    expectNoLeak(outcome)
  })

  it("refuses a transfer coding other than chunked without persisting the body", async () => {
    const outcome = await scenario({
      kind: "upstream",
      handler: (_request, response) => {
        response.writeHead(200, {
          "content-type": "text/event-stream",
          "transfer-encoding": "gzip, chunked",
        })
        response.end(sseBody("x"))
      },
    })
    expectFixedRefusal(outcome.pi[0])
    expect(settled(outcome.evidence)).toMatchObject({
      slot: "none",
      scan: "not_run",
      completion_reason: "unsupported_content_encoding",
    })
    expectNoLeak(outcome)
  })

  it("settles an exchange still awaiting headers at the deadline as contact unknown", async () => {
    const outcome = await scenario(
      { kind: "upstream", handler: () => undefined },
      { input: { deadlineMs: 1_500, requestTimeoutMs: 60_000 } },
    )
    expect(outcome.pi[0]?.status).toBe(0)
    expect(states(outcome.evidence)).toEqual([
      "started",
      "admitted",
      "forward_intent",
      "contact_unknown_after_forward",
      "deadline_reached",
    ])
    expect(outcome.evidence.ledger[3]).toMatchObject({ request: 1, reason: "deadline" })
    expect(outcome.evidence.ledger[4]).toMatchObject({ active_request: 1 })
    expectNoLeak(outcome)
  })

  it("settles a body still streaming at the deadline as received and incomplete", async () => {
    const outcome = await scenario(
      {
        kind: "upstream",
        handler: (_request, response) => {
          response.writeHead(200, { "content-type": "text/event-stream" })
          response.write(sseBody("slow", "stop", false).slice(0, 30))
        },
      },
      { input: { deadlineMs: 1_500, requestTimeoutMs: 60_000 } },
    )
    expect(outcome.pi[0]?.status).toBe(0)
    expect(states(outcome.evidence).slice(3)).toEqual([
      "http_response_received",
      "response_settled",
      "deadline_reached",
    ])
    expect(settled(outcome.evidence)).toMatchObject({
      status: 200,
      body_state: "deadline",
      slot: "none",
      model_completion: "incomplete",
      completion_reason: "deadline",
      delivery: "gateway_refusal",
    })
    expect(outcome.evidence.slots.has("000001-response.slot")).toBe(false)
    expectNoLeak(outcome)
  })

  it("records a concurrent request refusal without dispatching it", async () => {
    const outcome = await scenario(
      {
        kind: "upstream",
        handler: (_request, response) => setTimeout(() => sse(response, sseBody("one")), 300),
      },
      {
        requests: [chatRequest("one"), chatRequest("two"), chatRequest("three")],
        concurrent: true,
      },
    )
    // Both requests that arrive while the first is in flight are refused; the ledger records it once.
    expect(outcome.pi.map((response) => response.status)).toEqual([200, 403, 403])
    expect(outcome.calls).toHaveLength(1)
    expect(
      states(outcome.evidence).filter((state) => state === "rejected_concurrent_request"),
    ).toHaveLength(1)
    expectNoLeak(outcome)
  })

  it("refuses compressed bodies the scan cannot read", async () => {
    const outcome = await scenario({
      kind: "upstream",
      handler: (_request, response) =>
        sse(response, sseBody("x"), 200, { "content-encoding": "gzip" }),
    })
    expectFixedRefusal(outcome.pi[0])
    expect(settled(outcome.evidence)).toMatchObject({
      slot: "none",
      scan: "not_run",
      completion_reason: "unsupported_content_encoding",
    })
    expectNoLeak(outcome)
  })

  it.each([
    ["names another model", { model: "example-model-2" }],
    [
      "asks for more output tokens than the policy allows",
      { max_tokens: config.maxOutputTokens + 1 },
    ],
  ] as const)("rejects a request that %s before any tunnel and halts", async (_name, violation) => {
    let connections = 0
    const outcome = await scenario(
      { kind: "unresolvable" },
      {
        relay: {
          fake: () => {
            connections += 1
          },
        },
        requests: [chatRequest("x", violation), chatRequest(), chatRequest()],
      },
    )
    // Every request after the halt is refused; the ledger records the refusal once.
    expect(outcome.pi.map((response) => response.status)).toEqual([422, 403, 403])
    expect(connections).toBe(0)
    expect(states(outcome.evidence)).toEqual([
      "started",
      "admitted",
      "rejected_before_forward",
      "rejected_after_halt",
    ])
    expect(outcome.evidence.ledger[2]).toMatchObject({ reason: "request_policy" })
    expectNoLeak(outcome)
  })

  it.each([
    ["absent", {}],
    ["shorter than the scan minimum", { EXAMPLE_PROVIDER_API_KEY: "k".repeat(15) }],
    ["containing whitespace", { EXAMPLE_PROVIDER_API_KEY: `${SYNTHETIC_KEY} x` }],
  ] as const)(
    "refuses to start with a credential %s, before creating a ledger",
    async (_name, env) => {
      const root = await gatewayRoot()
      try {
        const source = taskWorldPiLiveGatewayTestProfileSource(config, authority.certPem)
        await expect(startGateway(source, root, env)).rejects.toThrow(
          "program exited before ready: 2",
        )
        await expect(readFile(join(root, "requests.ndjson"))).rejects.toMatchObject({
          code: "ENOENT",
        })
      } finally {
        await removeRoot(root)
      }
    },
  )
})

describe("live gateway source", () => {
  it("names each spent budget by a reason the patch eligibility reads as that budget", () => {
    const production = taskWorldPiLiveGatewaySource(config)
    for (const [statement, reason] of [
      ["reject(413, 'request_bytes')", "request_bytes"],
      ["reject(413, 'normalized_request_bytes')", "normalized_request_bytes"],
      ["reject(507, 'exchange_budget_exceeded')", "exchange_budget_exceeded"],
      ["settled.completion_reason = 'exchange_budget_exceeded'", "exchange_budget_exceeded"],
      ["settled.completion_reason = 'oversize'", "oversize"],
    ] as const) {
      expect(production).toContain(statement)
      expect(taskWorldLiveBudgetExhausted({ state: "incomplete", reason }), reason).toBe(
        reason.endsWith("request_bytes") ? "request_bytes_exceeded" : "exchange_budget_exceeded",
      )
    }
  })

  it("is deterministic, embeds the shared leak scan and binds only default CA trust", () => {
    const production = taskWorldPiLiveGatewaySource(config)
    expect(taskWorldPiLiveGatewaySource({ ...config })).toBe(production)
    expect(production).toContain("const trustedCa = null")
    expect(production).toContain('const upstreamAuthority = "api.example-provider.test:443"')
    expect(production).toContain("rejectUnauthorized: true")
    expect(production).not.toMatch(
      /rejectUnauthorized:\s*false|NODE_TLS_REJECT_UNAUTHORIZED|redirect/u,
    )
    expect(production).not.toContain(SYNTHETIC_KEY)
    expect(Buffer.byteLength(production)).toBeLessThanOrEqual(96 * 1024)
  })

  it("differs from the test profile only in the bound CA constant", () => {
    const production = taskWorldPiLiveGatewaySource(config).split("\n")
    const test = taskWorldPiLiveGatewayTestProfileSource(config, authority.certPem).split("\n")
    expect(test).toHaveLength(production.length)
    const differing = production.flatMap((line, index) =>
      line === test[index] ? [] : [[line, test[index]]],
    )
    expect(differing).toEqual([
      ["const trustedCa = null", `const trustedCa = ${JSON.stringify(authority.certPem)}`],
    ])
  })

  it("keeps the test-profile generators out of every production module", async () => {
    const files = (await readdir("src", { recursive: true })).filter((name) => name.endsWith(".ts"))
    const users: string[] = []
    for (const file of files) {
      const text = await readFile(join("src", file), "utf8")
      const uses = text.match(/\w+TestProfileSource\(/gu) ?? []
      const definitions = text.match(/function \w+TestProfileSource\(/gu) ?? []
      if (uses.length > definitions.length) users.push(file)
    }
    expect(users).toEqual([])
  })

  it.each([
    ["model", { model: "bad model!" }],
    ["endpoint", { endpoint: "http://api.example-provider.test/v1" }],
    ["credential environment name", { credentialEnvName: "PATH" }],
    ["relay host", { relay: { host: "Relay_Host", port: 8080 } }],
    ["relay port", { relay: { host: "goppi-relay", port: 0 } }],
    ["request limit", { maxRequests: 0 }],
    ["request size above the exchange budget", { maxRequestBytes: 512 * 1024 + 1 }],
    ["request timeout", { requestTimeoutMs: 999 }],
    ["deadline", { deadlineMs: 1_200_001 }],
  ] as const)("refuses an invalid %s", (_name, override) => {
    expect(() =>
      taskWorldPiLiveGatewaySource({
        ...config,
        ...override,
      } as unknown as TaskWorldPiLiveGatewayInput),
    ).toThrow("TASK_WORLD_PI_GATEWAY_CONFIG_INVALID")
  })
})
