import { describe, expect, it } from "vitest"

import { adaptPiJson } from "../../src/adapters/pi-json.js"
import { expectAdapterFailure } from "./assertions.js"
import { capture, piJsonStream, piTraceContext } from "./fixtures.js"

describe("adaptPiJson coordinator and turn lifecycle boundary", () => {
  it("accepts a documented no-session stream and binds IDs to run identity", () => {
    // Given
    const withHeader = piJsonStream()
    const headerless = withHeader.slice(1)

    // When
    const withHeaderTrace = adaptPiJson(piTraceContext, withHeader)
    const headerlessTrace = adaptPiJson(piTraceContext, headerless)

    // Then
    expect(headerlessTrace).toEqual(withHeaderTrace)
  })

  it("rejects a rollout without terminal agent_settled", () => {
    // Given
    const events = piJsonStream().slice(0, -1)

    // When
    const adapt = () => adaptPiJson(piTraceContext, events)

    // Then
    expectAdapterFailure(adapt, "agent_lifecycle")
  })

  it("rejects an agent end with an unfinished turn", () => {
    // Given
    const events = [...piJsonStream()]
    events.splice(8, 1)

    // When
    const adapt = () => adaptPiJson(piTraceContext, events)

    // Then
    expectAdapterFailure(adapt, "turn_lifecycle")
  })

  it("rejects duplicate or out-of-order turn lifecycle events", () => {
    // Given
    const duplicateStart = [...piJsonStream()]
    duplicateStart.splice(3, 0, capture({ type: "turn_start" }, "102"))

    // When
    const adapt = () => adaptPiJson(piTraceContext, duplicateStart)

    // Then
    expectAdapterFailure(adapt, "turn_lifecycle")
  })

  it("rejects undocumented events instead of ignoring them", () => {
    // Given
    const events = [...piJsonStream()]
    events.splice(3, 0, capture({ type: "unrecognized_event", secret: "private" }, "102"))

    // When
    const adapt = () => adaptPiJson(piTraceContext, events)

    // Then
    expectAdapterFailure(adapt, "event_shape")
  })
})
