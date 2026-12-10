import { describe, expect, it } from "vitest"

import { PiTraceAdapterError } from "../../src/adapters/errors.js"
import { adaptPiJson } from "../../src/adapters/pi-json.js"
import { capture, piAssistantMessage, piJsonStream, piTraceContext, piUsage } from "./fixtures.js"

describe("adaptPiJson", () => {
  it("emits one valid trace block from an official-shaped Pi JSON session", () => {
    // Given
    const events = piJsonStream()

    // When
    const trace = adaptPiJson(piTraceContext, events)

    // Then
    expect(trace.resourceSpans).toHaveLength(1)
    expect(trace.resourceSpans[0]?.resource.attributes).toContainEqual({
      key: "eval.run_id",
      value: { stringValue: "run-pi-001" },
    })
    expect(trace.resourceSpans[0]?.scopeSpans[0]?.spans).toHaveLength(2)
    expect(
      trace.resourceSpans[0]?.scopeSpans[0]?.spans.map((span) => span.startTimeUnixNano),
    ).toEqual(["103", "106"])
    expect(
      trace.resourceSpans[0]?.scopeSpans[0]?.spans.map((span) => span.endTimeUnixNano),
    ).toEqual(["105", "107"])
  })

  it("uses final assistant metadata and usage, not streaming deltas", () => {
    // Given
    const events = piJsonStream()

    // When
    const trace = adaptPiJson(piTraceContext, events)

    // Then
    const attributes = trace.resourceSpans[0]?.scopeSpans[0]?.spans[0]?.attributes
    expect(attributes).toContainEqual({ key: "llm.provider", value: { stringValue: "openai" } })
    expect(attributes).toContainEqual({ key: "llm.model_name", value: { stringValue: "model-id" } })
    expect(attributes).toContainEqual({ key: "llm.token_count.prompt", value: { intValue: "11" } })
    expect(attributes).toContainEqual({
      key: "llm.token_count.completion",
      value: { intValue: "7" },
    })
    expect(attributes).toContainEqual({
      key: "gen_ai.usage.output_tokens",
      value: { intValue: "7" },
    })
  })

  it("rejects a session without a complete agent lifecycle", () => {
    // Given
    const events = piJsonStream().slice(0, -1)

    // When
    const adapt = () => adaptPiJson(piTraceContext, events)

    // Then
    expectAdapterError(adapt, "agent_lifecycle")
  })

  it("rejects duplicate or unbalanced tool lifecycles", () => {
    // Given
    const duplicateStart = [...piJsonStream()]
    duplicateStart.splice(7, 0, duplicateStart[6])

    // When
    const adapt = () => adaptPiJson(piTraceContext, duplicateStart)

    // Then
    expectAdapterError(adapt, "tool_lifecycle")
  })

  it("rejects a reversed capture timestamp", () => {
    // Given
    const events = [...piJsonStream()]
    events[4] = capture(
      {
        type: "message_update",
        usage: piUsage(1),
        assistantMessageEvent: { type: "text_delta", delta: "streaming-secret" },
      },
      "99",
    )

    // When
    const adapt = () => adaptPiJson(piTraceContext, events)

    // Then
    expectAdapterError(adapt, "event_timestamp")
  })

  it("rejects a later session header", () => {
    // Given
    const secondHeader = [
      ...piJsonStream(),
      capture(
        {
          type: "session",
          version: 3,
          id: "session-002",
          timestamp: "2026-08-26T10:00:01.000Z",
          cwd: "/private/second-repository",
        },
        "110",
      ),
    ]

    // When
    const adaptSecondHeader = () => adaptPiJson(piTraceContext, secondHeader)

    // Then
    expectAdapterError(adaptSecondHeader, "session_header")
  })

  it("rejects an event after terminal agent_settled", () => {
    // Given
    const postEnd = [...piJsonStream(), capture({ type: "turn_start" }, "110")]

    // When
    const adaptPostEnd = () => adaptPiJson(piTraceContext, postEnd)

    // Then
    expectAdapterError(adaptPostEnd, "agent_lifecycle")
  })

  it("rejects tool execution before the active assistant message ends", () => {
    // Given
    const events = [...piJsonStream()]
    events.splice(
      4,
      0,
      capture(
        {
          type: "tool_execution_start",
          toolCallId: "tool-call-early",
          toolName: "write",
          args: {},
        },
        "104",
      ),
    )

    // When
    const adapt = () => adaptPiJson(piTraceContext, events)

    // Then
    expectAdapterError(adapt, "tool_lifecycle")
  })

  it("does not leak raw prompts, tool arguments, results, cwd, or outcomes", () => {
    // Given
    const events = piJsonStream()

    // When
    const serialized = JSON.stringify(adaptPiJson(piTraceContext, events))

    // Then
    for (const forbidden of [
      "raw-assistant-secret",
      "raw-final-secret",
      "streaming-secret",
      "tool-argument-secret",
      "tool-result-secret",
      "/private/repository",
      "raw-agent-end-secret",
      "success-should-not-leak",
      "eval.outcome",
    ]) {
      expect(serialized).not.toContain(forbidden)
    }
  })

  it("records a tool error only as a structural status", () => {
    // Given
    const events = [...piJsonStream()]
    events[7] = capture(
      {
        type: "tool_execution_end",
        toolCallId: "tool-call-001",
        toolName: "write",
        result: { error: "do-not-export-this" },
        isError: true,
      },
      "107",
    )

    // When
    const trace = adaptPiJson(piTraceContext, events)

    // Then
    const toolAttributes = trace.resourceSpans[0]?.scopeSpans[0]?.spans[1]?.attributes
    expect(toolAttributes).toContainEqual({
      key: "goppi.tool.status",
      value: { stringValue: "error" },
    })
    expect(JSON.stringify(trace)).not.toContain("do-not-export-this")
  })

  it("is deterministic for identical captures", () => {
    // Given
    const events = piJsonStream()

    // When
    const first = adaptPiJson(piTraceContext, events)
    const second = adaptPiJson(piTraceContext, events)

    // Then
    expect(second).toEqual(first)
  })

  it("ignores supported session events without exporting their raw content", () => {
    // Given
    const events = [...piJsonStream()]
    events.splice(2, 0, {
      observed_at_unix_nano: "102",
      event: {
        type: "queue_update",
        steering: ["success-should-not-leak"],
        followUp: [],
      },
    })

    // When
    const serialized = JSON.stringify(adaptPiJson(piTraceContext, events))

    // Then
    expect(serialized).not.toContain("success-should-not-leak")
  })

  it("normalizes secret-shaped provider, model, and tool identifiers", () => {
    // Given
    const secret = "npm_PRIVATE_IDENTIFIER_MARKER_1234567890"
    const events = [...piJsonStream()]
    const assistantEnd = events[5]
    const toolStart = events[6]
    const toolEnd = events[7]
    if (
      typeof assistantEnd !== "object" ||
      assistantEnd === null ||
      typeof toolStart !== "object" ||
      toolStart === null ||
      typeof toolEnd !== "object" ||
      toolEnd === null
    ) {
      throw new Error("fixture requires captured events")
    }
    events[5] = capture(
      {
        type: "message_end",
        message: { ...piAssistantMessage(piUsage(7), "ignored"), provider: secret, model: secret },
      },
      "105",
    )
    events[6] = capture(
      { type: "tool_execution_start", toolCallId: "tool-call-001", toolName: secret, args: {} },
      "106",
    )
    events[7] = capture(
      {
        type: "tool_execution_end",
        toolCallId: "tool-call-001",
        toolName: secret,
        result: {},
        isError: false,
      },
      "107",
    )

    // When
    const serialized = JSON.stringify(adaptPiJson(piTraceContext, events))

    // Then
    expect(serialized).not.toContain(secret)
    expect(serialized).toContain("redacted")
    expect(serialized).not.toContain("id:sha256")
  })

  it("does not echo an unknown attacker-controlled event type in an error", () => {
    // Given
    const secret = "unknown-event-private-marker"
    const events = [...piJsonStream()]
    events.splice(2, 0, capture({ type: secret }, "102"))

    // When
    const adapt = () => adaptPiJson(piTraceContext, events)

    // Then
    try {
      adapt()
    } catch (error) {
      expect(error).toBeInstanceOf(PiTraceAdapterError)
      if (!(error instanceof PiTraceAdapterError)) throw error
      expect(error.message).not.toContain(secret)
      expect(JSON.stringify(error)).not.toContain(secret)
      return
    }
    throw new Error("expected PiTraceAdapterError")
  })
})

function expectAdapterError(invoke: () => unknown, code: PiTraceAdapterError["code"]): void {
  try {
    invoke()
  } catch (error) {
    expect(error).toBeInstanceOf(PiTraceAdapterError)
    if (!(error instanceof PiTraceAdapterError)) {
      throw error
    }
    expect(error.code).toBe(code)
    return
  }
  throw new Error("expected PiTraceAdapterError")
}
