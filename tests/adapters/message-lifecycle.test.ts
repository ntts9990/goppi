import { describe, expect, it } from "vitest"

import { adaptPiJson } from "../../src/adapters/pi-json.js"
import { expectAdapterFailure } from "./assertions.js"
import { capture, piJsonStream, piTraceContext } from "./fixtures.js"

describe("adaptPiJson message and tool lifecycle boundary", () => {
  it("pairs official user and tool-result message lifecycles", () => {
    // Given
    const events = [...piJsonStream()]
    events.splice(
      3,
      0,
      capture({ type: "message_start", message: { role: "user", content: "private" } }, "102"),
      capture({ type: "message_end", message: { role: "user", content: "private" } }, "102"),
    )
    events.splice(
      10,
      0,
      capture(
        {
          type: "message_start",
          message: { role: "toolResult", toolCallId: "tool-call-001", toolName: "write" },
        },
        "107",
      ),
      capture(
        {
          type: "message_end",
          message: { role: "toolResult", toolCallId: "tool-call-001", toolName: "write" },
        },
        "107",
      ),
    )

    // When
    const trace = adaptPiJson(piTraceContext, events)

    // Then
    expect(trace.resourceSpans[0]?.scopeSpans[0]?.spans).toHaveLength(2)
    expect(JSON.stringify(trace)).not.toContain("private")
  })

  it("rejects orphan non-assistant message_end events", () => {
    // Given
    const events = [...piJsonStream()]
    events.splice(
      3,
      0,
      capture({ type: "message_end", message: { role: "user", content: "private" } }, "102"),
    )

    // When
    const adapt = () => adaptPiJson(piTraceContext, events)

    // Then
    expectAdapterFailure(adapt, "message_lifecycle")
  })

  it("rejects mismatched tool-result message identities", () => {
    // Given
    const events = [...piJsonStream()]
    events.splice(
      8,
      0,
      capture(
        {
          type: "message_start",
          message: { role: "toolResult", toolCallId: "tool-call-001", toolName: "write" },
        },
        "107",
      ),
      capture(
        {
          type: "message_end",
          message: { role: "toolResult", toolCallId: "tool-call-001", toolName: "read" },
        },
        "107",
      ),
    )

    // When
    const adapt = () => adaptPiJson(piTraceContext, events)

    // Then
    expectAdapterFailure(adapt, "message_lifecycle")
  })

  it("rejects tool-result messages without a completed tool execution", () => {
    // Given
    const events = [...piJsonStream()]
    events.splice(
      3,
      0,
      capture(
        {
          type: "message_start",
          message: { role: "toolResult", toolCallId: "phantom", toolName: "read" },
        },
        "102",
      ),
      capture(
        {
          type: "message_end",
          message: { role: "toolResult", toolCallId: "phantom", toolName: "read" },
        },
        "102",
      ),
    )

    // When
    const adapt = () => adaptPiJson(piTraceContext, events)

    // Then
    expectAdapterFailure(adapt, "message_lifecycle")
  })

  it("rejects tool-result names that disagree with the completed execution", () => {
    // Given
    const events = [...piJsonStream()]
    events.splice(
      8,
      0,
      capture(
        {
          type: "message_start",
          message: { role: "toolResult", toolCallId: "tool-call-001", toolName: "read" },
        },
        "107",
      ),
    )

    // When
    const adapt = () => adaptPiJson(piTraceContext, events)

    // Then
    expectAdapterFailure(adapt, "message_lifecycle")
  })

  it("rejects duplicate tool-result messages for one execution", () => {
    // Given
    const resultStart = capture(
      {
        type: "message_start",
        message: { role: "toolResult", toolCallId: "tool-call-001", toolName: "write" },
      },
      "107",
    )
    const resultEnd = capture(
      {
        type: "message_end",
        message: { role: "toolResult", toolCallId: "tool-call-001", toolName: "write" },
      },
      "107",
    )
    const events = [...piJsonStream()]
    events.splice(8, 0, resultStart, resultEnd, resultStart, resultEnd)

    // When
    const adapt = () => adaptPiJson(piTraceContext, events)

    // Then
    expectAdapterFailure(adapt, "message_lifecycle")
  })

  it("rejects unknown message roles", () => {
    // Given
    const events = [...piJsonStream()]
    events.splice(3, 0, capture({ type: "message_start", message: { role: "futureRole" } }, "102"))

    // When
    const adapt = () => adaptPiJson(piTraceContext, events)

    // Then
    expect(adapt).toThrow()
  })
})
