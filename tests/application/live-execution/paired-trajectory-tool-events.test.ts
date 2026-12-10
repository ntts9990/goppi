import { describe, expect, it } from "vitest"

import { pi130AgentRunner } from "../../../src/runner/pi-agent-runner.js"
import { piTraceContext } from "../../adapters/fixtures.js"
import { piToolLifecycleStream } from "./paired-trajectory-tool-events.js"

describe("paired trajectory Pi 1.3 tool lifecycle fixture", () => {
  it.each([
    [false, "ok"],
    [true, "error"],
  ] as const)("passes the actual capture/parser with tool status %s", (isError, status) => {
    const abortController = new AbortController()
    const controller = pi130AgentRunner.createCaptureController({
      maxSteps: 3,
      abortController,
    })
    controller.onStdoutChunk(
      new TextEncoder().encode(piToolLifecycleStream({ isError, finalText: `final-${status}` })),
      "100",
    )
    const captured = controller.finish()

    expect(captured.malformed).toBe(false)
    const parsed = pi130AgentRunner.parse({
      context: piTraceContext,
      instruction: "synthetic task",
      capture: captured,
    })
    expect(parsed).toMatchObject({ disposition: "completed", answer: `final-${status}` })
    if (parsed.disposition !== "completed") throw new Error("expected completed Pi result")
    const serialized = JSON.stringify(parsed.trace)
    expect(serialized).toContain(`"stringValue":"${status}"`)
    expect(serialized).not.toContain("PRIVATE_TOOL_ARGUMENT_CANARY")
    expect(serialized).not.toContain("PRIVATE_TOOL_RESULT_CANARY")
  })
})
