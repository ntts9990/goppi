import { describe, expect, it, vi } from "vitest"

import { Pi18SystemMessageProjection } from "../../src/adapters/pi-events.js"
import { calculateTraceDigest } from "../../src/binding/trace-digest.js"
import { pi180AgentRunner, pi0844AgentRunner } from "../../src/runner/pi-agent-runner.js"
import { PI_EVENT_MAX_DEPTH } from "../../src/runner/pi-live.js"
import { piAssistantMessage, piTraceContext, piUsage } from "../adapters/fixtures.js"

/**
 * Pi 1.8.0 prices every usage report and marks the total's provenance in
 * `cost.totalFromProvider`: `false` for its catalog estimate, `true` for a provider-billed total.
 * The first priced report is the `message_update` after the provider's usage chunk.
 */
describe("Pi 1.8.0 agent runner usage", () => {
  // A provider-billed total need not equal the catalog components it replaces, so the true case
  // checks that the reported cost is Pi's total, not their sum.
  it.each([
    [false, 0.33],
    [true, 0.5],
  ])("reads a stream whose usage cost reports totalFromProvider %s", (flag, total) => {
    const usage = pricedUsage({ totalFromProvider: flag, total })
    const abortController = new AbortController()
    const captured = captureWithPi180(pi15Events(usage, usage), abortController)
    const reported = {
      inputTokens: 11,
      outputTokens: 7,
      totalTokens: 23,
      reportedCostUsd: total,
      cacheTokens: { read: 2, write: 3 },
      completedMessages: 1,
      tokensReported: true,
      costFromProvider: flag,
      answerEnd: { last: "answer", outputTokens: 7, cutResponses: 0 },
    }

    expect(captured.malformed).toBe(false)
    expect(abortController.signal.aborted).toBe(false)
    const parsed = pi180AgentRunner.parse(parseInput(captured))
    expect(parsed).toEqual({
      disposition: "completed",
      trace: expect.anything(),
      answer: "완료",
      usage: reported,
    })
    expect(JSON.stringify(parsed)).not.toContain("totalFromProvider")
    expect(pi180AgentRunner.estimateCompletedUsage(captured)).toEqual(reported)
  })

  it("keeps the trace digest and the amounts whatever the flag says", () => {
    const read = (cost: Readonly<Record<string, unknown>>) => {
      const usage = pricedUsage(cost)
      const parsed = pi180AgentRunner.parse(
        parseInput(captureWithPi180(pi15Events(usage, usage), new AbortController())),
      )
      if (parsed.disposition !== "completed") throw new Error("expected a completed parse")
      const { costFromProvider, ...amounts } = parsed.usage
      return { digest: calculateTraceDigest(parsed.trace), amounts, costFromProvider }
    }

    const absent = read({})
    expect(absent.costFromProvider).toBe(false)
    expect(read({ totalFromProvider: false })).toEqual(absent)
    expect(read({ totalFromProvider: true })).toEqual({ ...absent, costFromProvider: true })
  })

  it.each([
    ["a non-boolean totalFromProvider", "message_update", { totalFromProvider: "false" }, {}],
    ["a non-boolean totalFromProvider", "message_end", { totalFromProvider: "false" }, {}],
    ["a null totalFromProvider", "message_update", { totalFromProvider: null }, {}],
    ["a cost key Pi does not define", "message_update", { billed: 0.33 }, {}],
    ["a cost key Pi does not define", "message_end", { billed: 0.33 }, {}],
    ["a usage key Pi does not define", "message_update", {}, { serverToolUse: 1 }],
  ] as const)("fails closed on %s in a %s usage", (_label, position, cost, usageKeys) => {
    const valid = pricedUsage({ totalFromProvider: false })
    const invalid = pricedUsage(cost, usageKeys)
    const abortController = new AbortController()
    const captured = captureWithPi180(
      position === "message_update" ? pi15Events(invalid, valid) : pi15Events(valid, invalid),
      abortController,
    )

    expect(captured.malformed).toBe(true)
    expect(abortController.signal.aborted).toBe(true)
    expect(pi180AgentRunner.parse(parseInput(captured))).toEqual({ disposition: "malformed" })
  })
})

/**
 * A refused stream ends as `infra`, so the reader names what it refused: the rule, the 1-based line
 * of stdout, and for a refused field its path. Lines are counted over the whole stream, including
 * the system-message lines the projection consumes before the event reader sees the rest.
 */
describe("Pi 1.8.0 agent runner reader rejections", () => {
  const valid = pricedUsage({ totalFromProvider: false })
  const lines = (events: readonly unknown[]) => events.map((event) => JSON.stringify(event))
  const read = (text: string | Uint8Array) => {
    const abortController = new AbortController()
    const controller = pi180AgentRunner.createCaptureController({ maxSteps: 3, abortController })
    controller.onStdoutChunk(
      typeof text === "string" ? new TextEncoder().encode(text) : text,
      "100",
    )
    return { captured: controller.finish(), aborted: abortController.signal.aborted }
  }
  const stream = pi15Events(valid, valid)
  const lineOf = (predicate: (event: { type?: string }) => boolean) =>
    stream.findIndex((event) => predicate(event as { type?: string })) + 1

  it.each([
    ["message_update", "usage.cost.billed"],
    ["message_end", "message.usage.cost.billed"],
  ] as const)("names the line and field a %s usage refused", (position, field) => {
    const invalid = pricedUsage({ billed: 0.33 })
    const events =
      position === "message_update" ? pi15Events(invalid, valid) : pi15Events(valid, invalid)
    const line =
      position === "message_update"
        ? events.findIndex((event) => (event as { usage?: unknown }).usage === invalid) + 1
        : lineOf(
            (event) => event.type === "message_end" && event !== stream[4] && event !== stream[6],
          )
    const { captured, aborted } = read(`${lines(events).join("\n")}\n`)

    expect(line).toBeGreaterThan(5)
    expect(captured).toMatchObject({
      malformed: true,
      rejection: { reason: "event_schema", line, field },
    })
    expect(aborted).toBe(true)
  })

  it("keeps the first refusal when the stream then breaks off", () => {
    const events = pi15Events(pricedUsage({ billed: 0.33 }), valid)
    const first = read(`${lines(events).join("\n")}\n`).captured.rejection
    // The aborted Pi leaves a partial last line, refused later as not JSON.
    expect(read(`${lines(events).join("\n")}\n{"type":"mess`).captured.rejection).toEqual(first)
  })

  it("names bytes that are not UTF-8, a line that is not JSON, an event out of order and an unfinished stream", () => {
    const text = lines(stream)
    const at = (index: number, line: string) => text.map((item, i) => (i === index ? line : item))
    const bytes = new TextEncoder().encode(`${text.join("\n")}\n`)
    const sixth = new TextEncoder().encode(`${text.slice(0, 5).join("\n")}\n`).byteLength
    const notUtf8 = Uint8Array.from(bytes)
    notUtf8[sixth + 1] = 0xff

    expect(read(notUtf8).captured.rejection).toEqual({ reason: "not_utf8", line: 6 })
    expect(read(`${at(5, "{").join("\n")}\n`).captured.rejection).toEqual({
      reason: "not_json",
      line: 6,
    })
    expect(read(`${at(1, text[0] ?? "").join("\n")}\n`).captured.rejection).toEqual({
      reason: "event_sequence",
      line: 2,
    })
    expect(read(`${text.slice(0, 8).join("\n")}\n`).captured.rejection).toEqual({
      reason: "stream_unfinished",
      line: 8,
    })
    expect(read(`${text.join("\n")}\n`).captured).not.toHaveProperty("rejection")
  })

  it("names the field an event lacks or a type no reader knows, and a system message's own key only as *", () => {
    const text = lines(stream)
    const at = (index: number, event: unknown) =>
      `${text.map((item, i) => (i === index ? JSON.stringify(event) : item)).join("\n")}\n`
    const system = stream[3] as { message: Record<string, unknown> }

    expect(read(at(2, { type: "unrecognized_event" })).captured.rejection).toEqual({
      reason: "event_schema",
      line: 3,
      field: "type",
    })
    expect(
      read(at(2, { type: "tool_execution_start", toolCallId: "t1", toolName: "write" })).captured
        .rejection,
    ).toEqual({ reason: "event_schema", line: 3, field: "args" })
    expect(
      read(
        at(3, {
          type: "message_start",
          message: { ...system.message, sections: { "token sk-1": 7 } },
        }),
      ).captured.rejection,
    ).toEqual({ reason: "event_schema", line: 4, field: "message.sections.*" })
  })

  it("names a system message out of its order as a sequence, and one left open as unfinished at the lines read", () => {
    const text = lines(stream)
    // The system message_end arrives with no message_start before it.
    expect(read(`${[...text.slice(0, 3), text[4]].join("\n")}\n`).captured.rejection).toEqual({
      reason: "event_sequence",
      line: 4,
    })
    // The stream ends inside the open system message, after two empty lines.
    expect(read(`${text.slice(0, 4).join("\n")}\n\n\n`).captured.rejection).toEqual({
      reason: "stream_unfinished",
      line: 6,
    })
  })

  it("names a settled stream with no assistant or tool lifecycle as an empty trace", () => {
    const events = [
      stream[0],
      { type: "agent_start" },
      { type: "agent_end", messages: [], willRetry: false },
      { type: "agent_settled" },
    ]
    expect(read(`${lines(events).join("\n")}\n\n`).captured).toMatchObject({
      malformed: true,
      rejection: { reason: "empty_trace", line: 5 },
    })
  })

  it("refuses on its line a value goppi's canonical JSON cannot hold, after the schema's own refusal", () => {
    const text = lines(stream)
    const nest = (depth: number) => `${"[".repeat(depth)}${"]".repeat(depth)}`
    const field = (index: number, value: string) =>
      (text[index] ?? "").replace('{"type":"message_start",', `{"type":"message_start",${value},`)
    const at = (index: number, line: string) =>
      `${text.map((item, i) => (i === index ? line : item)).join("\n")}\n`
    // JSON.stringify cannot write a number past a double's range, so it is spliced in as text.
    const system = (text[3] ?? "").replace('"timestamp":1', '"scale":1e400,"timestamp":1')
    const usage = (text[8] ?? "").replace('"input":0', '"input":1e400')

    for (const [stdout, rejection] of [
      // In the system message the projection digests, and beside it on the line it consumes.
      [at(3, system), { reason: "event_schema", line: 4 }],
      [at(3, field(3, '"scale":1e400')), { reason: "event_schema", line: 4 }],
      [at(5, field(5, '"scale":-1e400')), { reason: "event_schema", line: 6 }],
      [at(5, field(5, `"deep":${nest(PI_EVENT_MAX_DEPTH)}`)), { reason: "event_schema", line: 6 }],
      // The event schema refuses a usage number first, and names its field as before.
      [at(8, usage), { reason: "event_schema", line: 9, field: "usage.input" }],
    ] as const) {
      const { captured, aborted } = read(stdout)
      expect(captured.malformed).toBe(true)
      expect(captured.rejection).toEqual(rejection)
      expect(aborted).toBe(true)
    }
    // One level less deep is read on.
    const shallow = read(at(5, field(5, `"deep":${nest(PI_EVENT_MAX_DEPTH - 1)}`))).captured
    expect(shallow.malformed).toBe(false)
    expect(shallow).not.toHaveProperty("rejection")
  })

  it("names no reason for a refusal no reader rule names, nor an unfinished stream after it", () => {
    // A goppi defect while projecting the first line: the event reader then sees no line, which
    // leaves its stream unfinished, and that is no refusal of its own.
    const defect = vi
      .spyOn(Pi18SystemMessageProjection.prototype, "consume")
      .mockImplementationOnce(() => {
        throw new Error("goppi defect")
      })
    try {
      const { captured, aborted } = read(`${lines(stream).join("\n")}\n`)

      expect(captured.malformed).toBe(true)
      expect(captured).not.toHaveProperty("rejection")
      expect(aborted).toBe(true)
    } finally {
      defect.mockRestore()
    }
  })

  it.each(["the same chunk", "a later chunk"])(
    "keeps a step-budget stop beside the cut last line in %s",
    (where) => {
      // The reader that splits stdout keeps reading after the event reader stops at the budget, so
      // the cut line the abort leaves still marks the stream malformed, as it did before.
      const abortController = new AbortController()
      const controller = pi180AgentRunner.createCaptureController({ maxSteps: 1, abortController })
      const encoder = new TextEncoder()
      const throughStop = `${lines([...stream.slice(0, 12), { type: "turn_start" }]).join("\n")}\n`
      const cut = '{"type":"mess'
      controller.onStdoutChunk(
        encoder.encode(where === "the same chunk" ? throughStop + cut : throughStop),
        "100",
      )

      expect(abortController.signal.aborted).toBe(true)
      if (where === "a later chunk") controller.onStdoutChunk(encoder.encode(cut), "101")
      expect(controller.finish()).toMatchObject({
        controllerCause: "agent_budget",
        malformed: true,
        rejection: { reason: "not_json", line: 14 },
      })
    },
  )

  it("stops reading on an out-of-plan model and keeps the selected model evidence", () => {
    const abortController = new AbortController()
    const plan = { provider: "openai_compatible", model: "example-model" }
    const controller = pi180AgentRunner.createCaptureController({
      maxSteps: 1,
      abortController,
      stopOnOtherModel: plan,
    })
    const message = {
      ...piAssistantMessage(piUsage(7), "완료"),
      provider: plan.provider,
      model: "other-model",
    }
    const throughStop = lines([...stream.slice(0, 10), { type: "message_end", message }]).join("\n")
    controller.onStdoutChunk(new TextEncoder().encode(`${throughStop}\n{"type":"mess`), "100")

    expect(abortController.signal.aborted).toBe(true)
    const capture = controller.finish()
    expect(capture.malformed).toBe(false)
    expect(capture.controllerCause).toBeUndefined()
    expect(capture.rejection).toBeUndefined()
    expect(pi180AgentRunner.selectedModel?.(capture, plan)).toMatchObject({ other_than_plan: true })
  })

  it("counts the lines read the same way as the Pi 0.84.4 reader", () => {
    const text = `${lines(stream.slice(0, 3)).join("\n")}\n\n\n`
    const abortController = new AbortController()
    const pi0844 = pi0844AgentRunner.createCaptureController({ maxSteps: 3, abortController })
    pi0844.onStdoutChunk(new TextEncoder().encode(text), "100")
    const expected = { reason: "stream_unfinished", line: 5 }

    expect(pi0844.finish().rejection).toEqual(expected)
    expect(read(text).captured.rejection).toEqual(expected)
  })
})

function captureWithPi180(events: readonly unknown[], abortController: AbortController) {
  const controller = pi180AgentRunner.createCaptureController({ maxSteps: 3, abortController })
  controller.onStdoutChunk(
    new TextEncoder().encode(`${events.map((event) => JSON.stringify(event)).join("\n")}\n`),
    "100",
  )
  return controller.finish()
}

function parseInput(captureInput: ReturnType<typeof captureWithPi180>) {
  return { context: piTraceContext, instruction: "synthetic task", capture: captureInput }
}

/** Pi's report before the usage chunk arrives: zero, unpriced, without the flag. */
function unpricedUsage() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
}

function pricedUsage(
  cost: Readonly<Record<string, unknown>>,
  usageKeys: Readonly<Record<string, unknown>> = {},
) {
  const usage = piUsage(7)
  return { ...usage, ...usageKeys, cost: { ...usage.cost, ...cost } }
}

function pi15Events(updateUsage: unknown, endUsage: unknown): unknown[] {
  const message = { ...piAssistantMessage(piUsage(7), "완료"), usage: endUsage }
  const system = {
    role: "system",
    content: "",
    sections: { fixture: null },
    toolsAdded: [],
    timestamp: 1,
  }
  const user = { role: "user", content: "한글 task\n\n", timestamp: 2 }
  return [
    { type: "session", version: 3, id: "session", timestamp: "now", cwd: "/fixture" },
    { type: "agent_start" },
    { type: "turn_start" },
    { type: "message_start", message: system },
    { type: "message_end", message: system },
    { type: "message_start", message: user },
    { type: "message_end", message: user },
    { type: "message_start", message: { role: "assistant" } },
    {
      type: "message_update",
      usage: unpricedUsage(),
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "완료" },
    },
    {
      type: "message_update",
      usage: updateUsage,
      assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "완료" },
    },
    { type: "message_end", message },
    { type: "turn_end", message, toolResults: [] },
    { type: "agent_end", messages: [], willRetry: false },
    { type: "agent_settled" },
  ]
}
