import type { z } from "zod"

import { fail } from "./errors.js"
import { AssistantEndSchema, MessageSchema, MessageUpdateSchema } from "./pi-events.js"
import { type ActiveAssistant, createAssistantSpan, type OutputSpan } from "./trace-output.js"

interface ActiveMessage {
  readonly identity: string
  readonly assistant?: ActiveAssistant
  readonly toolResultId?: string
}

export class PiMessageLifecycle {
  readonly #runId: string
  readonly #consumedToolResultIds = new Set<string>()
  #active: ActiveMessage | undefined
  #assistantSequence = 0

  constructor(runId: string) {
    this.#runId = runId
  }

  get isActive(): boolean {
    return this.#active !== undefined
  }

  start(
    event: { readonly type: string },
    observedAtUnixNano: string,
    agentActive: boolean,
    turnActive: boolean,
    completedTools: ReadonlyMap<string, string>,
  ): void {
    const messageStart = MessageSchema.parse(event)
    if (!agentActive || !turnActive) {
      fail("message_lifecycle", "Pi message_start requires an active agent turn")
    }
    if (this.#active !== undefined) {
      fail("message_lifecycle", "Pi message_start requires the prior message to end")
    }
    const identity = messageIdentity(messageStart.message)
    if (messageStart.message.role === "toolResult") {
      const completedToolName = completedTools.get(messageStart.message.toolCallId)
      if (completedToolName !== messageStart.message.toolName) {
        fail("message_lifecycle", "Pi toolResult must match a completed tool execution")
      }
      if (this.#consumedToolResultIds.has(messageStart.message.toolCallId)) {
        fail("message_lifecycle", "Pi toolResult must occur once per completed tool execution")
      }
      this.#active = { identity, toolResultId: messageStart.message.toolCallId }
      return
    }
    if (messageStart.message.role !== "assistant") {
      this.#active = { identity }
      return
    }
    this.#assistantSequence += 1
    this.#active = {
      identity,
      assistant: {
        sequence: this.#assistantSequence,
        startTimeUnixNano: observedAtUnixNano,
      },
    }
  }

  update(event: { readonly type: string }): void {
    MessageUpdateSchema.parse(event)
    if (this.#active?.assistant === undefined) {
      fail("message_lifecycle", "Pi message_update requires an active assistant message")
    }
  }

  end(event: { readonly type: string }, observedAtUnixNano: string): OutputSpan | undefined {
    const messageEnd = MessageSchema.parse(event)
    if (this.#active?.identity !== messageIdentity(messageEnd.message)) {
      fail("message_lifecycle", "Pi message_end must match an active message_start")
    }
    if (messageEnd.message.role !== "assistant") {
      if (this.#active.toolResultId !== undefined) {
        this.#consumedToolResultIds.add(this.#active.toolResultId)
      }
      this.#active = undefined
      return undefined
    }
    const assistantEnd = AssistantEndSchema.parse(event)
    const assistant = this.#active.assistant
    if (assistant === undefined) {
      fail("message_lifecycle", "Pi assistant message_end requires assistant message_start")
    }
    const span = createAssistantSpan(
      this.#runId,
      assistant,
      observedAtUnixNano,
      assistantEnd.message.provider,
      assistantEnd.message.model,
      assistantEnd.message.usage,
    )
    this.#active = undefined
    return span
  }
}

function messageIdentity(message: z.infer<typeof MessageSchema>["message"]): string {
  switch (message.role) {
    case "toolResult":
      return `${message.role}:${message.toolCallId}:${message.toolName}`
    case "custom":
      return `${message.role}:${message.customType}`
    default:
      return message.role
  }
}
