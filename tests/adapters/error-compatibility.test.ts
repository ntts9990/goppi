import { describe, expect, it } from "vitest"
import { ZodError } from "zod"

import { adaptPiJson, PiTraceAdapterError } from "../../src/adapters/pi-json.js"
import { expectAdapterFailure } from "./assertions.js"
import { capture, piJsonStream, piTraceContext } from "./fixtures.js"

type AdapterErrorCode = PiTraceAdapterError["code"]

const v1AdapterErrorCodes = [
  "agent_lifecycle",
  "assistant_lifecycle",
  "empty_trace",
  "event_shape",
  "event_timestamp",
  "message_lifecycle",
  "session_header",
  "tool_lifecycle",
  "turn_lifecycle",
] as const satisfies readonly AdapterErrorCode[]

type AdapterFailureScenario = readonly [code: AdapterErrorCode, invoke: () => unknown]

const publicAdapterFailureScenarios = [
  ["agent_lifecycle", () => adaptPiJson(piTraceContext, piJsonStream().slice(0, -1))],
  ["empty_trace", () => adaptPiJson(piTraceContext, emptyTraceEvents())],
  [
    "event_shape",
    () =>
      adaptPiJson(
        piTraceContext,
        piJsonStream().toSpliced(3, 0, capture({ type: "unrecognized_event" }, "102")),
      ),
  ],
  [
    "event_timestamp",
    () =>
      adaptPiJson(
        piTraceContext,
        piJsonStream().toSpliced(3, 0, capture({ type: "queue_update" }, "99")),
      ),
  ],
  [
    "message_lifecycle",
    () =>
      adaptPiJson(
        piTraceContext,
        piJsonStream().toSpliced(
          3,
          0,
          capture({ type: "message_end", message: { role: "user" } }, "102"),
        ),
      ),
  ],
  [
    "session_header",
    () =>
      adaptPiJson(
        piTraceContext,
        piJsonStream().toSpliced(
          3,
          0,
          capture(
            { type: "session", version: 3, id: "late", timestamp: "now", cwd: "/private" },
            "102",
          ),
        ),
      ),
  ],
  [
    "tool_lifecycle",
    () =>
      adaptPiJson(
        piTraceContext,
        piJsonStream().toSpliced(
          4,
          0,
          capture(
            {
              type: "tool_execution_start",
              toolCallId: "too-early",
              toolName: "write",
              args: {},
            },
            "104",
          ),
        ),
      ),
  ],
  [
    "turn_lifecycle",
    () =>
      adaptPiJson(
        piTraceContext,
        piJsonStream().toSpliced(3, 0, capture({ type: "turn_start" }, "102")),
      ),
  ],
] as const satisfies readonly AdapterFailureScenario[]

describe("v1 Pi trace adapter errors", () => {
  it("keeps the complete declared error-code vocabulary", () => {
    // Given
    const expectedCodes = [
      "agent_lifecycle",
      "assistant_lifecycle",
      "empty_trace",
      "event_shape",
      "event_timestamp",
      "message_lifecycle",
      "session_header",
      "tool_lifecycle",
      "turn_lifecycle",
    ]

    // When
    const actualCodes = [...v1AdapterErrorCodes]

    // Then
    expect(actualCodes).toEqual(expectedCodes)
  })

  it.each(v1AdapterErrorCodes)("preserves %s on the typed error boundary", (code) => {
    // Given
    const message = "compatibility failure"

    // When
    const error = new PiTraceAdapterError(code, message)

    // Then
    expect(error).toBeInstanceOf(PiTraceAdapterError)
    expect(error.code).toBe(code)
    expect(error.cause).toBeUndefined()
  })

  it.each(publicAdapterFailureScenarios)("returns %s without a wrapped cause", (code, invoke) => {
    // Given
    const expectedCode = code

    // When
    const error = expectAdapterFailure(invoke, expectedCode)

    // Then
    expect(error.code).toBe(expectedCode)
  })

  it("preserves raw Zod parse errors for malformed adapter input", () => {
    // Given
    const malformedSession = [
      capture({ type: "session", version: 2, id: "bad", timestamp: "now", cwd: "/private" }, "100"),
    ]

    // When
    const captureError = () => adaptPiJson(piTraceContext, malformedSession)

    // Then
    expect(captureError).toThrow(ZodError)
  })
})

function emptyTraceEvents(): readonly unknown[] {
  return [
    capture({ type: "agent_start" }, "100"),
    capture({ type: "turn_start" }, "101"),
    capture({ type: "message_start", message: { role: "user" } }, "102"),
    capture({ type: "message_end", message: { role: "user" } }, "103"),
    capture({ type: "turn_end", message: { role: "user" }, toolResults: [] }, "104"),
    capture({ type: "agent_end", messages: [], willRetry: false }, "105"),
    capture({ type: "agent_settled" }, "106"),
  ]
}
