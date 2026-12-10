import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { fail } from "./errors.js"
import { PiUsageSchema } from "./types.js"

const BENIGN_SESSION_EVENT_TYPES = [
  "queue_update",
  "compaction_start",
  "entry_appended",
  "session_info_changed",
  "thinking_level_changed",
  "compaction_end",
  "summarization_retry_scheduled",
  "summarization_retry_attempt_start",
  "summarization_retry_finished",
  "bash_execution_update",
] as const

const benignSessionEventTypes = new Set<string>(BENIGN_SESSION_EVENT_TYPES)

const Pi13SystemMessageSchema = z
  .object({
    role: z.literal("system"),
    content: z.union([
      z.string(),
      z.array(z.object({ type: z.literal("text"), text: z.string() }).passthrough()),
    ]),
    sections: z.record(z.string(), z.string().nullable()).optional(),
    toolsAdded: z.array(z.unknown()).optional(),
    toolsRemoved: z.array(z.object({ name: z.string().min(1) }).passthrough()).optional(),
    timestamp: z.number().finite(),
  })
  .passthrough()

const Pi13SystemEventSchema = z
  .object({
    type: z.enum(["message_start", "message_end"]),
    message: Pi13SystemMessageSchema,
  })
  .passthrough()

const EventTypeSchema = z.object({ type: z.string().min(1) }).passthrough()

/**
 * Pi 1.3 can emit one adjacent system message lifecycle before the first ordinary message.
 * The public trace contract has no system-message role, so the selected adapter validates and
 * removes that pair before delegating to the frozen Pi 0.84.4 lifecycle. It intentionally does
 * not admit later prompt updates, repeated pairs, or half-open pairs.
 */
export class PiSystemMessageProjection {
  constructor(private readonly digestDomain: string) {}
  #agentActive = false
  #turnActive = false
  #ordinaryMessageSeen = false
  #systemPairSeen = false
  #systemMessageDigest: string | undefined
  #systemMessageOpen = false

  consume(eventInput: unknown): boolean {
    const event = EventTypeSchema.parse(eventInput)
    const message = Reflect.get(event, "message")
    const role =
      typeof message === "object" && message !== null ? Reflect.get(message, "role") : undefined
    const isSystemMessageEvent =
      (event.type === "message_start" || event.type === "message_end") && role === "system"

    if (isSystemMessageEvent) {
      const systemEvent = Pi13SystemEventSchema.parse(event)
      if (systemEvent.type === "message_start") {
        if (
          !this.#agentActive ||
          !this.#turnActive ||
          this.#ordinaryMessageSeen ||
          this.#systemPairSeen ||
          this.#systemMessageOpen
        ) {
          fail("message_lifecycle", "Pi system message_start must be bounded in its turn")
        }
        this.#systemMessageDigest = systemMessageDigest(systemEvent.message, this.digestDomain)
        this.#systemMessageOpen = true
        return true
      }
      if (!this.#systemMessageOpen) {
        fail("message_lifecycle", "Pi system message_end requires system message_start")
      }
      if (
        this.#systemMessageDigest !== systemMessageDigest(systemEvent.message, this.digestDomain)
      ) {
        fail("message_lifecycle", "Pi system message_end must match its message_start")
      }
      this.#systemMessageDigest = undefined
      this.#systemMessageOpen = false
      this.#systemPairSeen = true
      return true
    }

    if (this.#systemMessageOpen) {
      fail("message_lifecycle", "Pi system message_start requires an adjacent message_end")
    }
    switch (event.type) {
      case "agent_start":
        this.#agentActive = true
        break
      case "agent_end":
        this.#agentActive = false
        break
      case "turn_start":
        this.#turnActive = true
        break
      case "turn_end":
        this.#turnActive = false
        break
      case "message_start":
      case "message_end":
        this.#ordinaryMessageSeen = true
        break
    }
    return false
  }

  finish(): void {
    if (this.#systemMessageOpen) {
      fail("message_lifecycle", "Pi system message_start requires an adjacent message_end")
    }
  }
}

export class Pi13SystemMessageProjection extends PiSystemMessageProjection {
  constructor() {
    super("goppi.pi_1_3_0.system_message.v1")
  }
}

export class Pi15SystemMessageProjection extends PiSystemMessageProjection {
  constructor() {
    super("goppi.pi_1_5_0.system_message.v1")
  }
}

function systemMessageDigest(
  message: z.infer<typeof Pi13SystemMessageSchema>,
  domain: string,
): string {
  return calculateLengthPrefixedSha256([domain, canonicalJson(message)])
}

export const SessionHeaderSchema = z
  .object({
    type: z.literal("session"),
    version: z.literal(3),
    id: z.string().min(1),
    timestamp: z.string().min(1),
    cwd: z.string().min(1),
  })
  .passthrough()

export const AgentEndSchema = z
  .object({
    type: z.literal("agent_end"),
    messages: z.array(z.unknown()),
    willRetry: z.boolean(),
  })
  .passthrough()

export const AgentSettledSchema = z.object({ type: z.literal("agent_settled") }).passthrough()

export const AutoRetryEndSchema = z
  .object({
    type: z.literal("auto_retry_end"),
    success: z.boolean(),
    attempt: z.number().int().nonnegative(),
    finalError: z.string().optional(),
  })
  .passthrough()

export const AutoRetryStartSchema = z
  .object({
    type: z.literal("auto_retry_start"),
    attempt: z.number().int().positive(),
    maxAttempts: z.number().int().positive(),
    delayMs: z.number().nonnegative(),
    errorMessage: z.string(),
  })
  .passthrough()

const PiMessageSchema = z.discriminatedUnion("role", [
  z.object({ role: z.literal("user") }).passthrough(),
  z.object({ role: z.literal("assistant") }).passthrough(),
  z
    .object({
      role: z.literal("toolResult"),
      toolCallId: z.string().min(1),
      toolName: z.string().min(1),
    })
    .passthrough(),
  z
    .object({
      role: z.literal("custom"),
      customType: z.string().min(1),
    })
    .passthrough(),
])

export const MessageSchema = z
  .object({
    type: z.enum(["message_start", "message_end"]),
    message: PiMessageSchema,
  })
  .passthrough()

export const AssistantEndSchema = z
  .object({
    type: z.literal("message_end"),
    message: z
      .object({
        role: z.literal("assistant"),
        provider: z.string().min(1),
        model: z.string().min(1),
        usage: PiUsageSchema,
      })
      .passthrough(),
  })
  .passthrough()

export const MessageUpdateSchema = z
  .object({
    type: z.literal("message_update"),
    usage: PiUsageSchema,
    assistantMessageEvent: z.object({ type: z.string().min(1) }).passthrough(),
  })
  .passthrough()

export const ToolStartSchema = z
  .object({
    type: z.literal("tool_execution_start"),
    toolCallId: z.string().min(1),
    toolName: z.string().min(1),
  })
  .passthrough()

export const ToolUpdateSchema = z
  .object({
    type: z.literal("tool_execution_update"),
    toolCallId: z.string().min(1),
    toolName: z.string().min(1),
  })
  .passthrough()

export const ToolEndSchema = z
  .object({
    type: z.literal("tool_execution_end"),
    toolCallId: z.string().min(1),
    toolName: z.string().min(1),
    isError: z.boolean(),
  })
  .passthrough()

export const TurnEndSchema = z
  .object({
    type: z.literal("turn_end"),
    message: z.object({ role: z.string().min(1) }).passthrough(),
    toolResults: z.array(z.unknown()),
  })
  .passthrough()

export function requireProperty(event: { readonly type: string }, key: string): void {
  if (!Object.hasOwn(event, key)) {
    throw new PiEventShapeError(event.type, key)
  }
}

export class PiEventShapeError extends Error {
  readonly eventType: string
  readonly missingProperty: string

  constructor(_eventType: string, missingProperty: string) {
    super(`Pi event requires ${missingProperty}`)
    this.name = "PiEventShapeError"
    this.eventType = "redacted"
    this.missingProperty = missingProperty
  }
}

export function isBenignSessionEventType(type: string): boolean {
  return benignSessionEventTypes.has(type)
}
