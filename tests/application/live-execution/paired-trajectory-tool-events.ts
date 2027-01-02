import { piAssistantMessage, piUsage } from "../../adapters/fixtures.js"

export type PiToolLifecycleOptions = Readonly<{
  isError: boolean
  finalText: string
  toolName?: string
  toolCallId?: string
  /** What the two assistant messages say about the API and the model that answered. */
  answeredBy?: Readonly<{
    api: string
    responseModel?: string
    provider?: string
    model?: string
    costFromProvider?: boolean
  }>
}>

/**
 * Complete Pi 1.5 lifecycle for one assistant tool request followed by one final answer.
 * This follows the actual adapter state machine: the tool executes after the assistant tool-use
 * message ends, its result message is consumed before turn_end, and the final answer occupies a
 * second turn. Payload fields are present so privacy projection is exercised, not exported.
 */
export function piToolLifecycleEvents(options: PiToolLifecycleOptions): readonly unknown[] {
  const toolName = options.toolName ?? "read"
  const toolCallId = options.toolCallId ?? "trajectory-call-1"
  const { costFromProvider, ...answered } = options.answeredBy ?? {}
  const baseMessage = (text: string, stopReason: "stop" | "toolUse") => {
    const message = assistantMessage(text, stopReason)
    return {
      ...message,
      ...answered,
      ...(costFromProvider === true
        ? {
            usage: {
              ...message.usage,
              cost: { ...message.usage.cost, totalFromProvider: true },
            },
          }
        : {}),
    }
  }
  const toolMessage = {
    ...baseMessage("", "toolUse"),
    content: [{ type: "toolCall", id: toolCallId, name: toolName, arguments: {} }],
  }
  const toolResult = {
    role: "toolResult",
    toolCallId,
    toolName,
    content: [{ type: "text", text: "PRIVATE_TOOL_RESULT_CANARY" }],
    isError: options.isError,
  }
  const finalMessage = baseMessage(options.finalText, "stop")
  return [
    { type: "session", version: 3, id: "trajectory-session", timestamp: "now", cwd: "/fixture" },
    { type: "agent_start" },
    { type: "turn_start" },
    ...systemPair(),
    { type: "message_start", message: userMessage() },
    { type: "message_end", message: userMessage() },
    { type: "message_start", message: { role: "assistant" } },
    { type: "message_end", message: toolMessage },
    {
      type: "tool_execution_start",
      toolCallId,
      toolName,
      args: { path: "PRIVATE_TOOL_ARGUMENT_CANARY" },
    },
    {
      type: "tool_execution_end",
      toolCallId,
      toolName,
      result: { content: "PRIVATE_TOOL_RESULT_CANARY" },
      isError: options.isError,
    },
    { type: "message_start", message: toolResult },
    { type: "message_end", message: toolResult },
    { type: "turn_end", message: toolMessage, toolResults: [toolResult] },
    { type: "turn_start" },
    { type: "message_start", message: { role: "assistant" } },
    { type: "message_end", message: finalMessage },
    { type: "turn_end", message: finalMessage, toolResults: [] },
    { type: "agent_end", messages: [], willRetry: false },
    { type: "agent_settled" },
  ]
}

export function piToolLifecycleStream(options: PiToolLifecycleOptions): string {
  return `${piToolLifecycleEvents(options)
    .map((event) => JSON.stringify(event))
    .join("\n")}\n`
}

function systemPair(): readonly unknown[] {
  const message = {
    role: "system",
    content: "",
    sections: { fixture: null },
    toolsAdded: [],
    timestamp: 1,
  }
  return [
    { type: "message_start", message },
    { type: "message_end", message },
  ]
}

function userMessage() {
  return { role: "user", content: "synthetic task", timestamp: 2 }
}

function assistantMessage(text: string, stopReason: string) {
  return { ...piAssistantMessage(piUsage(7), text), stopReason }
}
