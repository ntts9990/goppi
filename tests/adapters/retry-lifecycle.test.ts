import { describe, expect, it } from "vitest"

import { adaptPiJson } from "../../src/adapters/pi-json.js"
import { expectAdapterFailure } from "./assertions.js"
import { capture, piAgentCycle, piTraceContext } from "./fixtures.js"

describe("adaptPiJson retry lifecycle boundary", () => {
  it("collects spans across low-level retries until agent_settled", () => {
    // Given
    const successfulRetry = [...piAgentCycle(111n, "second")]
    successfulRetry.splice(
      4,
      0,
      capture({ type: "auto_retry_end", success: true, attempt: 1 }, "115"),
    )
    const events = [
      capture(
        { type: "session", version: 3, id: "private-session", timestamp: "now", cwd: "/cwd" },
        "100",
      ),
      ...piAgentCycle(101n, "first", true),
      capture({ type: "queue_update", steering: ["private"], followUp: [] }, "107"),
      capture({ type: "compaction_start", reason: "overflow" }, "108"),
      capture(
        {
          type: "compaction_end",
          reason: "overflow",
          result: null,
          aborted: false,
          willRetry: true,
        },
        "109",
      ),
      capture(
        {
          type: "auto_retry_start",
          attempt: 1,
          maxAttempts: 3,
          delayMs: 1,
          errorMessage: "private",
        },
        "110",
      ),
      ...successfulRetry,
      capture({ type: "agent_settled" }, "118"),
    ]

    // When
    const trace = adaptPiJson(piTraceContext, events)

    // Then
    expect(trace.resourceSpans[0]?.scopeSpans[0]?.spans).toHaveLength(2)
  })

  it("accepts completed continuation cycles after agent_end willRetry false", () => {
    // Given
    const events = [
      ...piAgentCycle(100n, "first"),
      ...piAgentCycle(106n, "continuation"),
      capture({ type: "agent_settled" }, "112"),
    ]

    // When
    const trace = adaptPiJson(piTraceContext, events)

    // Then
    expect(trace.resourceSpans[0]?.scopeSpans[0]?.spans).toHaveLength(2)
  })

  it("rejects a retry cycle when auto_retry_start is missing", () => {
    // Given
    const events = [
      ...piAgentCycle(100n, "initial", true),
      ...piAgentCycle(106n, "truncated-retry"),
      capture({ type: "agent_settled" }, "112"),
    ]

    // When
    const adapt = () => adaptPiJson(piTraceContext, events)

    // Then
    expectAdapterFailure(adapt, "agent_lifecycle")
  })

  it("rejects settlement when a declared auto retry never starts", () => {
    // Given
    const events = [
      ...piAgentCycle(100n, "initial", true),
      capture({ type: "agent_settled" }, "106"),
    ]

    // When
    const adapt = () => adaptPiJson(piTraceContext, events)

    // Then
    expectAdapterFailure(adapt, "agent_lifecycle")
  })

  it("accepts settlement after a pending retry is cancelled during backoff", () => {
    // Given
    const events = [
      ...piAgentCycle(100n, "retrying", true),
      capture(
        { type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 100, errorMessage: "x" },
        "106",
      ),
      capture(
        { type: "auto_retry_end", success: false, attempt: 1, finalError: "Retry cancelled" },
        "107",
      ),
      capture({ type: "agent_settled" }, "108"),
    ]

    // When
    const trace = adaptPiJson(piTraceContext, events)

    // Then
    expect(trace.resourceSpans[0]?.scopeSpans[0]?.spans).toHaveLength(1)
  })

  it("rejects a cancelled retry without a pending retry", () => {
    // Given
    const events = [
      ...piAgentCycle(100n, "complete"),
      capture({ type: "auto_retry_end", success: false, attempt: 1 }, "106"),
      capture({ type: "agent_settled" }, "107"),
    ]

    // When
    const adapt = () => adaptPiJson(piTraceContext, events)

    // Then
    expectAdapterFailure(adapt, "agent_lifecycle")
  })

  it("accepts a failed terminal retry after retry exhaustion", () => {
    // Given
    const events = [
      ...piAgentCycle(100n, "initial", true),
      capture(
        { type: "auto_retry_start", attempt: 1, maxAttempts: 1, delayMs: 100, errorMessage: "x" },
        "106",
      ),
      ...piAgentCycle(107n, "exhausted"),
      capture({ type: "auto_retry_end", success: false, attempt: 1, finalError: "failed" }, "113"),
      capture({ type: "agent_settled" }, "114"),
    ]

    // When
    const trace = adaptPiJson(piTraceContext, events)

    // Then
    expect(trace.resourceSpans[0]?.scopeSpans[0]?.spans).toHaveLength(2)
  })

  it("rejects successful retry completion without a retry agent turn", () => {
    // Given
    const events = [
      ...piAgentCycle(100n, "initial", true),
      capture(
        { type: "auto_retry_start", attempt: 1, maxAttempts: 2, delayMs: 10, errorMessage: "x" },
        "106",
      ),
      capture({ type: "auto_retry_end", success: true, attempt: 1 }, "107"),
      capture({ type: "agent_settled" }, "108"),
    ]

    // When
    const adapt = () => adaptPiJson(piTraceContext, events)

    // Then
    expectAdapterFailure(adapt, "agent_lifecycle")
  })

  it("rejects nested retry starts without an intervening agent end", () => {
    // Given
    const events = [
      ...piAgentCycle(100n, "initial", true),
      capture(
        { type: "auto_retry_start", attempt: 1, maxAttempts: 2, delayMs: 10, errorMessage: "x" },
        "106",
      ),
      capture(
        { type: "auto_retry_start", attempt: 2, maxAttempts: 2, delayMs: 10, errorMessage: "x" },
        "107",
      ),
    ]

    // When
    const adapt = () => adaptPiJson(piTraceContext, events)

    // Then
    expectAdapterFailure(adapt, "agent_lifecycle")
  })

  it("rejects a retry end whose attempt does not match its start", () => {
    // Given
    const events = [
      ...piAgentCycle(100n, "initial", true),
      capture(
        { type: "auto_retry_start", attempt: 1, maxAttempts: 2, delayMs: 10, errorMessage: "x" },
        "106",
      ),
      capture({ type: "auto_retry_end", success: false, attempt: 2 }, "107"),
    ]

    // When
    const adapt = () => adaptPiJson(piTraceContext, events)

    // Then
    expectAdapterFailure(adapt, "agent_lifecycle")
  })

  it("accepts sequential retry attempts separated by failed agent cycles", () => {
    // Given
    const events = [
      ...piAgentCycle(100n, "initial", true),
      capture(
        { type: "auto_retry_start", attempt: 1, maxAttempts: 2, delayMs: 10, errorMessage: "x" },
        "106",
      ),
      ...piAgentCycle(107n, "retry-one", true),
      capture(
        { type: "auto_retry_start", attempt: 2, maxAttempts: 2, delayMs: 10, errorMessage: "x" },
        "113",
      ),
      ...piAgentCycle(114n, "retry-two"),
      capture({ type: "auto_retry_end", success: false, attempt: 2 }, "120"),
      capture({ type: "agent_settled" }, "121"),
    ]

    // When
    const trace = adaptPiJson(piTraceContext, events)

    // Then
    expect(trace.resourceSpans[0]?.scopeSpans[0]?.spans).toHaveLength(3)
  })
})
