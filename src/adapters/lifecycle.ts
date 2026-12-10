import { fail } from "./errors.js"
import { PiMessageLifecycle } from "./message-lifecycle.js"
import {
  AgentEndSchema,
  AgentSettledSchema,
  isBenignSessionEventType,
  requireProperty,
  ToolEndSchema,
  ToolStartSchema,
  ToolUpdateSchema,
  TurnEndSchema,
} from "./pi-events.js"
import { PiRetryLifecycle, type RetryLifecycleState } from "./retry-lifecycle.js"
import { type ActiveTool, createToolSpan, type OutputSpan } from "./trace-output.js"

export class PiLifecycle {
  readonly #runId: string
  readonly #spans: OutputSpan[] = []
  readonly #activeTools = new Map<string, ActiveTool>()
  readonly #completedTools = new Map<string, string>()
  readonly #messages: PiMessageLifecycle
  readonly #retry = new PiRetryLifecycle()
  #agentActive = false
  #settled = false
  #turnActive = false
  #attempts = 0
  #toolSequence = 0

  constructor(runId: string) {
    this.#runId = runId
    this.#messages = new PiMessageLifecycle(runId)
  }

  consume(event: { readonly type: string }, observedAtUnixNano: string): void {
    if (this.#settled) {
      fail("agent_lifecycle", "Pi event occurs after terminal agent_settled")
    }
    switch (event.type) {
      case "agent_start":
        this.#startAgent()
        return
      case "agent_end":
        this.#endAgent(event)
        return
      case "agent_settled":
        this.#settle(event)
        return
      case "auto_retry_end":
        this.#retry.end(event, this.#retryState())
        return
      case "auto_retry_start":
        this.#retry.start(event, this.#retryState())
        return
      case "turn_start":
        this.#startTurn()
        return
      case "turn_end":
        this.#endTurn(event)
        return
      case "message_start":
        this.#messages.start(
          event,
          observedAtUnixNano,
          this.#agentActive,
          this.#turnActive,
          this.#completedTools,
        )
        return
      case "message_update":
        this.#messages.update(event)
        return
      case "message_end":
        this.#endMessage(event, observedAtUnixNano)
        return
      case "tool_execution_start":
        this.#startTool(event, observedAtUnixNano)
        return
      case "tool_execution_update":
        this.#updateTool(event)
        return
      case "tool_execution_end":
        this.#endTool(event, observedAtUnixNano)
        return
      default:
        if (isBenignSessionEventType(event.type)) {
          return
        }
        fail("event_shape", "unsupported Pi session event", "type")
    }
  }

  finish(): readonly OutputSpan[] {
    if (!this.#settled) {
      fail("agent_lifecycle", "Pi rollout must end with terminal agent_settled")
    }
    if (this.#spans.length === 0) {
      fail("empty_trace", "Pi session did not contain an authoritative assistant or tool lifecycle")
    }
    return this.#spans
  }

  #startAgent(): void {
    if (
      this.#agentActive ||
      this.#turnActive ||
      this.#messages.isActive ||
      this.#activeTools.size > 0
    ) {
      fail("agent_lifecycle", "Pi agent_start requires a completed prior agent lifecycle")
    }
    this.#retry.assertAgentStart()
    this.#agentActive = true
    this.#attempts += 1
  }

  #endAgent(event: { readonly type: string }): void {
    const agentEnd = AgentEndSchema.parse(event)
    this.#requireAgent()
    if (this.#turnActive) {
      fail("turn_lifecycle", "Pi agent_end requires a completed turn_end")
    }
    if (this.#messages.isActive || this.#activeTools.size > 0) {
      fail("agent_lifecycle", "Pi agent_end requires completed assistant and tool lifecycles")
    }
    this.#agentActive = false
    this.#retry.recordAgentEnd(agentEnd.willRetry)
  }

  #settle(event: { readonly type: string }): void {
    AgentSettledSchema.parse(event)
    if (
      this.#agentActive ||
      this.#turnActive ||
      this.#messages.isActive ||
      this.#activeTools.size > 0
    ) {
      fail("agent_lifecycle", "Pi agent_settled requires all low-level lifecycles to be complete")
    }
    if (this.#attempts === 0) {
      fail("agent_lifecycle", "Pi agent_settled requires at least one agent lifecycle")
    }
    this.#retry.assertSettled()
    this.#settled = true
  }

  #retryState(): RetryLifecycleState {
    const lowLevelIdle =
      !this.#agentActive &&
      !this.#turnActive &&
      !this.#messages.isActive &&
      this.#activeTools.size === 0
    return { agentActive: this.#agentActive, turnActive: this.#turnActive, lowLevelIdle }
  }

  #startTurn(): void {
    this.#requireAgent()
    if (this.#turnActive) {
      fail("turn_lifecycle", "Pi turn_start must not occur while a turn is active")
    }
    this.#turnActive = true
  }

  #endTurn(event: { readonly type: string }): void {
    TurnEndSchema.parse(event)
    this.#requireAgent()
    if (!this.#turnActive) {
      fail("turn_lifecycle", "Pi turn_end requires turn_start")
    }
    if (this.#messages.isActive || this.#activeTools.size > 0) {
      fail("turn_lifecycle", "Pi turn_end requires completed assistant and tool lifecycles")
    }
    this.#turnActive = false
  }

  #endMessage(event: { readonly type: string }, observedAtUnixNano: string): void {
    this.#requireAgent()
    const span = this.#messages.end(event, observedAtUnixNano)
    if (span !== undefined) this.#spans.push(span)
  }

  #startTool(event: { readonly type: string }, observedAtUnixNano: string): void {
    const toolStart = ToolStartSchema.parse(event)
    requireProperty(event, "args")
    this.#requireAgent()
    if (!this.#turnActive || this.#messages.isActive) {
      fail(
        "tool_lifecycle",
        "Pi tool execution requires an active turn after the assistant message ends",
      )
    }
    if (
      this.#activeTools.has(toolStart.toolCallId) ||
      this.#completedTools.has(toolStart.toolCallId)
    ) {
      fail("tool_lifecycle", "Pi tool call IDs must be unique")
    }
    this.#toolSequence += 1
    this.#activeTools.set(toolStart.toolCallId, {
      sequence: this.#toolSequence,
      startTimeUnixNano: observedAtUnixNano,
      toolName: toolStart.toolName,
    })
  }

  #updateTool(event: { readonly type: string }): void {
    const toolUpdate = ToolUpdateSchema.parse(event)
    requireProperty(event, "args")
    requireProperty(event, "partialResult")
    this.#requireAgent()
    if (this.#activeTools.get(toolUpdate.toolCallId)?.toolName !== toolUpdate.toolName) {
      fail("tool_lifecycle", "Pi tool update must match an active tool call")
    }
  }

  #endTool(event: { readonly type: string }, observedAtUnixNano: string): void {
    const toolEnd = ToolEndSchema.parse(event)
    requireProperty(event, "result")
    this.#requireAgent()
    const tool = this.#activeTools.get(toolEnd.toolCallId)
    if (tool?.toolName !== toolEnd.toolName) {
      fail("tool_lifecycle", "Pi tool end must match an active tool call")
    }
    this.#spans.push(createToolSpan(this.#runId, tool, observedAtUnixNano, toolEnd.isError))
    this.#activeTools.delete(toolEnd.toolCallId)
    this.#completedTools.set(toolEnd.toolCallId, toolEnd.toolName)
  }

  #requireAgent(): void {
    if (!this.#agentActive) {
      fail("agent_lifecycle", "Pi session event occurs outside an active agent lifecycle")
    }
  }
}
