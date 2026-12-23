import { describe, expect, it } from "vitest"

import { isOutputRejectionField, outputRejectionField } from "../../src/runner/agent-runner.js"
import { pi0844AgentRunner } from "../../src/runner/pi-agent-runner.js"
import { capture, piAssistantMessage, piTraceContext, piUsage } from "../adapters/fixtures.js"

describe("agent runner boundary", () => {
  it("normalizes a Pi completion without exposing Pi usage or observation shapes", () => {
    const message = {
      ...piAssistantMessage(piUsage(7), "final answer"),
      content: [
        { type: "thinking", thinking: "private reasoning" },
        { type: "text", text: "final answer" },
      ],
    }
    const result = pi0844AgentRunner.parse({
      context: piTraceContext,
      instruction: "task",
      capture: captured([
        capture(
          { type: "session", version: 3, id: "session", timestamp: "now", cwd: "/work" },
          "100",
        ),
        capture({ type: "agent_start" }, "101"),
        capture({ type: "turn_start" }, "102"),
        capture({ type: "message_start", message: { role: "assistant" } }, "103"),
        capture({ type: "message_end", message }, "104"),
        capture({ type: "turn_end", message, toolResults: [] }, "105"),
        capture({ type: "agent_end", messages: [], willRetry: false }, "106"),
        capture({ type: "agent_settled" }, "107"),
      ]),
    })

    expect(result).toMatchObject({
      disposition: "completed",
      answer: "final answer",
      usage: {
        inputTokens: 11,
        outputTokens: 7,
        totalTokens: 23,
        reportedCostUsd: 0.33,
        cacheTokens: { read: 2, write: 3 },
      },
    })
    expect(result).not.toHaveProperty("observation")
    expect(result).not.toHaveProperty("usage.input")
    expect(JSON.stringify(result)).not.toContain("private reasoning")
  })

  it("normalizes transport failure and failed-attempt usage independently", () => {
    const completed = piAssistantMessage(piUsage(2), "working")
    const failed = {
      ...piAssistantMessage(zeroUsage(), ""),
      content: [],
      stopReason: "error",
      errorMessage: "Connection error.",
    }
    const captureWithUsage = captured([
      capture({ type: "session", version: 3, id: "session", timestamp: "now", cwd: "/work" }, "1"),
      capture({ type: "agent_start" }, "2"),
      ...turn(completed, 3n),
      ...turn(failed, 7n),
      capture({ type: "agent_end", messages: [], willRetry: false }, "11"),
      capture({ type: "agent_settled" }, "12"),
    ])

    expect(
      pi0844AgentRunner.parse({
        context: piTraceContext,
        instruction: "task",
        capture: captureWithUsage,
      }),
    ).toEqual({
      disposition: "infra",
      providerOutage: {
        providerError: { kind: "connection_failed", status_code: null },
        completedAssistantMessages: 1,
      },
    })
    expect(pi0844AgentRunner.estimateCompletedUsage(captureWithUsage)).toMatchObject({
      inputTokens: 11,
      outputTokens: 2,
      totalTokens: 18,
      reportedCostUsd: 0.33,
    })
  })

  it("keeps lifecycle parsing inside the adapter capture controller", () => {
    const abortController = new AbortController()
    const controller = pi0844AgentRunner.createCaptureController({
      maxSteps: 1,
      abortController,
    })
    controller.onStdoutChunk(
      new TextEncoder().encode(
        `${[
          { type: "session", version: 3, id: "session", timestamp: "now", cwd: "/work" },
          { type: "agent_start" },
          { type: "turn_start" },
          { type: "message_start", message: { role: "user" } },
          { type: "message_end", message: { role: "user" } },
          { type: "turn_end", message: { role: "user" }, toolResults: [] },
          { type: "turn_start" },
        ]
          .map((event) => JSON.stringify(event))
          .join("\n")}\n`,
      ),
      "100",
    )

    expect(abortController.signal.aborted).toBe(true)
    expect(controller.finish()).toMatchObject({
      controllerCause: "agent_budget",
      malformed: false,
      turnStarts: 2,
    })
  })
})

/**
 * A refused field's path is the one piece of a refused stream's own text goppi keeps, so it keeps
 * only identifiers of at most 64 characters that do not start like a secret, and indexes; never a
 * value or any other key.
 */
describe("agent runner output rejection field", () => {
  it.each([
    [["message", "usage", "cost", "billed"], "message.usage.cost.billed"],
    [["toolResults", 0, "content", 12], "toolResults[0].content[12]"],
    [[3, "role"], "[3].role"],
    [["$schema", "_id9"], "$schema._id9"],
    [["a".repeat(64)], "a".repeat(64)],
    [["sections", "a".repeat(65)], "sections.*"],
    [["sections", "bad key", "x.y", "ключ", "1"], "sections.*.*.*.*"],
    [["0"], "*"],
    [["value", Symbol("secret")], "value.*"],
    [["items", -1, 1.5, 2 ** 53], "items.*.*.*"],
    // A key shaped like a secret's value is masked; one that only names a token-like thing stays.
    [["message", "sections", "ghp_A1b2C3d4"], "message.sections.*"],
    [["sk_live_A1b2"], "*"],
    [["NPM_A1b2"], "*"],
    [["message", "usage", "totalTokens"], "message.usage.totalTokens"],
    [
      Array.from({ length: 20 }, (_, index) => `k${index}`),
      Array.from({ length: 16 }, (_, index) => `k${index}`).join("."),
    ],
  ] as const)("keeps the path %j as %s", (path, field) => {
    expect(outputRejectionField(path)).toBe(field)
    expect(isOutputRejectionField(field)).toBe(true)
  })

  it("has no path for an issue at the root", () => {
    expect(outputRejectionField([])).toBeUndefined()
  })

  it.each([
    "",
    "a..b",
    ".a",
    "a.",
    "a b",
    "[01]",
    "a[-1]",
    "a.[0]",
    "message.sections.ghp_A1b2C3d4",
    "github_pat_A1b2[0]",
    "a".repeat(65),
    "ключ",
    Array.from({ length: 17 }, (_, index) => `k${index}`).join("."),
  ])("refuses the recorded path %j, which it never produces", (field) => {
    expect(isOutputRejectionField(field)).toBe(false)
  })
})

function captured(captures: readonly unknown[]) {
  return { captures, malformed: false, turnStarts: 1 } as const
}

function turn(message: unknown, start: bigint): readonly unknown[] {
  return [
    capture({ type: "turn_start" }, String(start)),
    capture({ type: "message_start", message: { role: "assistant" } }, String(start + 1n)),
    capture({ type: "message_end", message }, String(start + 2n)),
    capture({ type: "turn_end", message, toolResults: [] }, String(start + 3n)),
  ]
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
