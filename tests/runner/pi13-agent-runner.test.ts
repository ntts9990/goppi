import { describe, expect, it } from "vitest"

import { pi130AgentRunner, pi0844AgentRunner } from "../../src/runner/pi-agent-runner.js"
import { capture, piAssistantMessage, piTraceContext, piUsage } from "../adapters/fixtures.js"

describe("Pi 1.3.0 agent runner", () => {
  it("projects one bounded system pair without retaining its contents", () => {
    const events = pi13TerminalEvents(assistantMessage("완료\n", "stop"))
    const captured = captureWithPi130(events, true)

    expect(captured).toMatchObject({ malformed: false, turnStarts: 1 })
    expect(JSON.stringify(captured)).not.toContain('"role":"system"')
    expect(pi130AgentRunner.parse(parseInput(captured))).toMatchObject({
      disposition: "completed",
      answer: "완료\n",
    })
  })

  it("accepts the Pi 1.3 path when a static tool loadout emits no system update", () => {
    const events = pi13TerminalEvents(assistantMessage("answer", "stop"))
    events.splice(3, 2)

    const captured = captureWithPi130(events)
    expect(captured.malformed).toBe(false)
    expect(pi130AgentRunner.parse(parseInput(captured))).toMatchObject({
      disposition: "completed",
      answer: "answer",
    })
  })

  it("keeps the Pi 0.84.4 runner fail-closed on the new system role", () => {
    const events = pi13TerminalEvents(assistantMessage("answer", "stop"))
    const abortController = new AbortController()
    const controller = pi0844AgentRunner.createCaptureController({
      maxSteps: 3,
      abortController,
    })
    controller.onStdoutChunk(encodedEvents(events), "100")

    expect(pi0844AgentRunner.parse(parseInput(captured(events)))).toEqual({
      disposition: "malformed",
    })
    expect(controller.finish().malformed).toBe(true)
    expect(abortController.signal.aborted).toBe(true)
  })

  it("rejects a mismatched system start/end pair before forwarding user data", () => {
    const events = pi13TerminalEvents(assistantMessage("answer", "stop"))
    events[4] = { type: "message_end", message: userMessage() }
    const abortController = new AbortController()
    const captured = captureWithPi130(events, false, abortController)

    expect(abortController.signal.aborted).toBe(true)
    expect(captured.malformed).toBe(true)
    expect(pi130AgentRunner.parse(parseInput(captured))).toEqual({ disposition: "malformed" })
  })

  it("rejects a system pair whose start and end payloads differ", () => {
    const events = pi13TerminalEvents(assistantMessage("answer", "stop"))
    events[4] = {
      type: "message_end",
      message: { ...systemMessage(), timestamp: 2 },
    }

    const captured = captureWithPi130(events)
    expect(captured.malformed).toBe(true)
    expect(JSON.stringify(captured)).not.toContain('"role":"system"')
    expect(pi130AgentRunner.parse(parseInput(captured))).toEqual({ disposition: "malformed" })
  })

  it("rejects a repeated or late system lifecycle", () => {
    const base = pi13TerminalEvents(assistantMessage("answer", "stop"))
    const repeated = [...base]
    repeated.splice(5, 0, ...systemPair())
    const late = [...base]
    late.splice(7, 0, ...systemPair())

    for (const events of [repeated, late]) {
      const captured = captureWithPi130(events)
      expect(captured.malformed).toBe(true)
      expect(pi130AgentRunner.parse(parseInput(captured))).toEqual({ disposition: "malformed" })
    }
  })

  it("preserves provider failure, cancellation, and length dispositions", () => {
    const providerFailure = {
      ...assistantMessage("", "error"),
      content: [],
      usage: zeroUsage(),
      errorMessage: "Connection error.",
    }
    const cancelled = assistantMessage("partial", "aborted")
    const length = assistantMessage("bounded answer", "length")

    expect(
      pi130AgentRunner.parse(parseInput(captureWithPi130(pi13TerminalEvents(providerFailure)))),
    ).toEqual({
      disposition: "agent_transport",
      transport: {
        providerError: { kind: "connection_failed", status_code: null },
        completedAssistantMessages: 0,
      },
    })
    expect(
      pi130AgentRunner.parse(parseInput(captureWithPi130(pi13TerminalEvents(cancelled)))),
    ).toEqual({ disposition: "infra" })
    expect(
      pi130AgentRunner.parse(parseInput(captureWithPi130(pi13TerminalEvents(length)))),
    ).toMatchObject({ disposition: "completed", answer: "bounded answer" })
  })

  it("keeps tool lifecycle validation and final answer selection after projection", () => {
    const toolMessage = {
      ...assistantMessage("", "toolUse"),
      content: [{ type: "toolCall", id: "call-1", name: "read", arguments: {} }],
    }
    const finalMessage = assistantMessage("tool-complete", "stop")
    const events = [
      sessionEvent(),
      { type: "agent_start" },
      { type: "turn_start" },
      ...systemPair(),
      { type: "message_start", message: userMessage() },
      { type: "message_end", message: userMessage() },
      { type: "message_start", message: { role: "assistant" } },
      { type: "message_end", message: toolMessage },
      {
        type: "tool_execution_start",
        toolCallId: "call-1",
        toolName: "read",
        args: { path: "fixture.txt" },
      },
      {
        type: "tool_execution_end",
        toolCallId: "call-1",
        toolName: "read",
        result: { content: "synthetic" },
        isError: false,
      },
      {
        type: "message_start",
        message: { role: "toolResult", toolCallId: "call-1", toolName: "read" },
      },
      {
        type: "message_end",
        message: { role: "toolResult", toolCallId: "call-1", toolName: "read" },
      },
      { type: "turn_end", message: toolMessage, toolResults: [] },
      { type: "turn_start" },
      { type: "message_start", message: { role: "assistant" } },
      { type: "message_end", message: finalMessage },
      { type: "turn_end", message: finalMessage, toolResults: [] },
      { type: "agent_end", messages: [], willRetry: false },
      { type: "agent_settled" },
    ]

    const captured = captureWithPi130(events)
    expect(captured.malformed).toBe(false)
    expect(pi130AgentRunner.parse(parseInput(captured))).toMatchObject({
      disposition: "completed",
      answer: "tool-complete",
      usage: { outputTokens: 14 },
    })
  })
})

function captureWithPi130(
  events: readonly unknown[],
  splitUnicode = false,
  abortController = new AbortController(),
) {
  const controller = pi130AgentRunner.createCaptureController({ maxSteps: 3, abortController })
  const encoded = encodedEvents(events)
  if (splitUnicode) {
    const splitAt = Math.max(1, encoded.indexOf(0xed) + 1)
    controller.onStdoutChunk(encoded.slice(0, splitAt), "100")
    controller.onStdoutChunk(encoded.slice(splitAt), "101")
  } else {
    controller.onStdoutChunk(encoded, "100")
  }
  return controller.finish()
}

function encodedEvents(events: readonly unknown[]): Uint8Array {
  return new TextEncoder().encode(`${events.map((event) => JSON.stringify(event)).join("\n")}\n`)
}

function parseInput(captureInput: ReturnType<typeof captureWithPi130>) {
  return { context: piTraceContext, instruction: "synthetic task", capture: captureInput }
}

function captured(events: readonly unknown[]) {
  return {
    captures: events.map((event, index) => capture(event, String(100 + index))),
    malformed: false,
    turnStarts: 1,
  } as const
}

function pi13TerminalEvents(message: ReturnType<typeof assistantMessage>): unknown[] {
  return [
    sessionEvent(),
    { type: "agent_start" },
    { type: "turn_start" },
    ...systemPair(),
    { type: "message_start", message: userMessage() },
    { type: "message_end", message: userMessage() },
    { type: "message_start", message: { role: "assistant" } },
    { type: "message_end", message },
    { type: "turn_end", message, toolResults: [] },
    { type: "agent_end", messages: [], willRetry: false },
    { type: "agent_settled" },
  ]
}

function sessionEvent() {
  return { type: "session", version: 3, id: "session", timestamp: "now", cwd: "/fixture" }
}

function systemPair() {
  const message = systemMessage()
  return [
    { type: "message_start", message },
    { type: "message_end", message },
  ]
}

function systemMessage() {
  return {
    role: "system",
    content: "",
    sections: { fixture: null },
    toolsAdded: [],
    timestamp: 1,
  }
}

function userMessage() {
  return { role: "user", content: "한글 task\n\n", timestamp: 2 }
}

function assistantMessage(text: string, stopReason: string) {
  return { ...piAssistantMessage(piUsage(7), text), stopReason }
}

function zeroUsage() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWrite1h: 0,
    reasoning: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
}
