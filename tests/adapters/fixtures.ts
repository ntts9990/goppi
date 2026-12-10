import { DIGEST_A, DIGEST_B, harnessManifest } from "../contracts/fixtures.js"

export const piTraceContext = {
  case_id: "case-pi-001",
  variant_id: "candidate",
  split: "held_out",
  run_id: "run-pi-001",
  config_digest: DIGEST_A,
  agent_digest: DIGEST_B,
  harness_manifest: harnessManifest,
}

export function capture(event: unknown, observedAtUnixNano: string): unknown {
  return { observed_at_unix_nano: observedAtUnixNano, event }
}

export function piUsage(output: number) {
  return {
    input: 11,
    output,
    cacheRead: 2,
    cacheWrite: 3,
    cacheWrite1h: 1,
    reasoning: 4,
    totalTokens: 16 + output,
    cost: { input: 0.1, output: 0.2, cacheRead: 0.01, cacheWrite: 0.02, total: 0.33 },
  }
}

export function piAssistantMessage(messageUsage: ReturnType<typeof piUsage>, text: string) {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-responses",
    provider: "openai",
    model: "model-id",
    usage: messageUsage,
    stopReason: "stop",
    timestamp: 0,
  }
}

export function piJsonStream(): readonly unknown[] {
  return [
    capture(
      {
        type: "session",
        version: 3,
        id: "session-001",
        timestamp: "2026-08-26T10:00:00.000Z",
        cwd: "/private/repository",
      },
      "100",
    ),
    capture({ type: "agent_start" }, "101"),
    capture({ type: "turn_start" }, "102"),
    capture(
      {
        type: "message_start",
        message: { role: "assistant", content: [{ type: "text", text: "raw-assistant-secret" }] },
      },
      "103",
    ),
    capture(
      {
        type: "message_update",
        usage: piUsage(1),
        assistantMessageEvent: { type: "text_delta", delta: "streaming-secret" },
      },
      "104",
    ),
    capture(
      { type: "message_end", message: piAssistantMessage(piUsage(7), "raw-final-secret") },
      "105",
    ),
    capture(
      {
        type: "tool_execution_start",
        toolCallId: "tool-call-001",
        toolName: "write",
        args: { path: "/private/file", content: "tool-argument-secret" },
      },
      "106",
    ),
    capture(
      {
        type: "tool_execution_end",
        toolCallId: "tool-call-001",
        toolName: "write",
        result: { content: "tool-result-secret" },
        isError: false,
      },
      "107",
    ),
    capture(
      {
        type: "turn_end",
        message: { role: "user", content: "ignored" },
        toolResults: [],
      },
      "108",
    ),
    capture(
      {
        type: "agent_end",
        messages: [{ role: "user", content: "raw-agent-end-secret" }],
        willRetry: false,
      },
      "109",
    ),
    capture({ type: "agent_settled" }, "110"),
  ]
}

export function piAgentCycle(start: bigint, suffix: string, willRetry = false): readonly unknown[] {
  return [
    capture({ type: "agent_start" }, String(start)),
    capture({ type: "turn_start" }, String(start + 1n)),
    capture(
      {
        type: "message_start",
        message: { role: "assistant", content: [{ type: "text", text: `secret-start-${suffix}` }] },
      },
      String(start + 2n),
    ),
    capture(
      { type: "message_end", message: piAssistantMessage(piUsage(5), `secret-end-${suffix}`) },
      String(start + 3n),
    ),
    capture(
      { type: "turn_end", message: { role: "assistant" }, toolResults: [] },
      String(start + 4n),
    ),
    capture({ type: "agent_end", messages: [], willRetry }, String(start + 5n)),
  ]
}
