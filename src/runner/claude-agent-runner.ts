import { isAbsolute } from "node:path"
import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { PiModelIdSchema } from "../contracts/pi-provider.js"
import { EvalTraceSchema } from "../contracts/trace.js"
import {
  type AgentRunnerAdapter,
  type AgentRunnerCapture,
  type AgentRunnerCaptureController,
  type AgentRunnerResult,
  AgentRunnerTraceContextSchema,
  type AgentRunnerUsage,
} from "./agent-runner.js"

/** Pinned preview-protocol target. Provider authentication, billing, and quality remain unverified. */
export const CLAUDE_CODE_ADAPTER_VERSION = "2.1.283" as const
export const CLAUDE_CODE_NATIVE_VERSION = "2.1.341" as const
export const CLAUDE_CODE_NATIVE_PROFILE = "claude_code_2_1_341_native" as const
export const CLAUDE_CODE_ADAPTER_PROFILE = "claude_code_2_1_283_development" as const
export const CLAUDE_CODE_ADAPTER_SUPPORT = "offline_protocol_only" as const
export const CLAUDE_CODE_FORMATTER_NAME = "StructuredOutput" as const
export const CLAUDE_CODE_CAPTURE_LIMIT_BYTES = 8 * 1_024 * 1_024

export const CLAUDE_CODE_OUTPUT_SCHEMA = Object.freeze({
  type: "object",
  properties: Object.freeze({ answer: Object.freeze({ type: "string" }) }),
  required: Object.freeze(["answer"]),
  additionalProperties: false,
})
export const CLAUDE_CODE_OUTPUT_SCHEMA_DIGEST = calculateLengthPrefixedSha256([
  "goppi:claude-code-output-schema:v1",
  canonicalJson(CLAUDE_CODE_OUTPUT_SCHEMA),
])
export const CLAUDE_CODE_CAPABILITY_CONTRACT = Object.freeze({
  support: CLAUDE_CODE_ADAPTER_SUPPORT,
  formatter: Object.freeze({
    name: CLAUDE_CODE_FORMATTER_NAME,
    schema_digest: CLAUDE_CODE_OUTPUT_SCHEMA_DIGEST,
  }),
  environment_tools: Object.freeze([] as const),
})

const MAX_EVENT_COUNT = 10_000
const MAX_BUFFERED_LINE_BYTES = 2_097_152
const JsonEventSchema = z.object({ type: z.string().min(1) }).passthrough()
const UsageSchema = z
  .object({
    input_tokens: z.number().int().nonnegative(),
    output_tokens: z.number().int().nonnegative(),
    cache_read_input_tokens: z.number().int().nonnegative(),
    cache_creation_input_tokens: z.number().int().nonnegative(),
  })
  .passthrough()
  .readonly()
const ResultEventSchema = z
  .object({
    type: z.literal("result"),
    subtype: z.string().min(1),
    is_error: z.boolean(),
    num_turns: z.number().int().nonnegative(),
    session_id: z.string().min(1),
    total_cost_usd: z.number().finite().nonnegative().nullable().optional(),
    usage: UsageSchema.optional(),
    result: z.string().optional(),
    structured_output: z.unknown().optional(),
  })
  .passthrough()
  .readonly()
const CaptureEnvelopeSchema = z
  .object({
    observed_at_unix_nano: z.string().regex(/^\d+$/),
    event: JsonEventSchema,
  })
  .strict()
  .readonly()
const CaptureStateSchema = z
  .object({
    max_steps: z.number().int().positive(),
    events: z.array(CaptureEnvelopeSchema).max(MAX_EVENT_COUNT).readonly(),
  })
  .strict()
  .readonly()
const StructuredOutputSchema = z.object({ answer: z.string() }).strict().readonly()
const ClaudeAgentTraceContextSchema = AgentRunnerTraceContextSchema.unwrap()
  .extend({
    claude_session_id: z.string().uuid(),
    claude_model: PiModelIdSchema,
    claude_support_scope: z.literal("native_claude").optional(),
  })
  .strict()
  .readonly()

type CaptureEnvelope = z.infer<typeof CaptureEnvelopeSchema>
type ResultEvent = z.infer<typeof ResultEventSchema>

export type ClaudeAgentExecutionPlan = Readonly<{
  executable: string
  argv: readonly string[]
  stdinContent: string
  expectedVersion: typeof CLAUDE_CODE_ADAPTER_VERSION
  profile: typeof CLAUDE_CODE_ADAPTER_PROFILE
  capability: typeof CLAUDE_CODE_CAPABILITY_CONTRACT
}>
type ClaudePlanInput = Readonly<{
  executable: string
  expectedVersion: string
  instruction: string
  systemPromptFile: string
  model: string
  sessionId: string
  outputSchema: unknown
  maxSteps: number
  maxBudgetUsd: number
}>

/**
 * Builds a shell-free invocation with no environment tools and one internal output formatter.
 *
 * References:
 * - https://code.claude.com/docs/en/cli-usage
 * - https://platform.claude.com/cookbook/claude-agent-sdk-04-migrating-from-openai-agents-sdk
 *
 * Pinned Claude Code exposes `StructuredOutput` internally when `--json-schema` is present even
 * with `--tools ''`. The adapter admits that exact formatter contract and rejects every other
 * effective or observed tool capability.
 */
export function createClaudeAgentExecutionPlan(input: ClaudePlanInput): ClaudeAgentExecutionPlan {
  z.literal(CLAUDE_CODE_ADAPTER_VERSION).parse(input.expectedVersion)
  const invocation = claudeInvocation(input)
  return Object.freeze({
    ...invocation,
    expectedVersion: CLAUDE_CODE_ADAPTER_VERSION,
    profile: CLAUDE_CODE_ADAPTER_PROFILE,
    capability: CLAUDE_CODE_CAPABILITY_CONTRACT,
  })
}

export function createClaudeNativeExecutionPlan(input: ClaudePlanInput) {
  z.literal(CLAUDE_CODE_NATIVE_VERSION).parse(input.expectedVersion)
  return Object.freeze({
    ...claudeInvocation(input),
    expectedVersion: CLAUDE_CODE_NATIVE_VERSION,
    profile: CLAUDE_CODE_NATIVE_PROFILE,
    capability: CLAUDE_CODE_CAPABILITY_CONTRACT,
  })
}

function claudeInvocation(input: ClaudePlanInput) {
  const executable = z.string().min(1).parse(input.executable)
  const systemPromptFile = z.string().min(1).refine(isAbsolute).parse(input.systemPromptFile)
  const model = PiModelIdSchema.parse(input.model)
  const sessionId = z.string().uuid().parse(input.sessionId)
  const maxSteps = z.number().int().positive().parse(input.maxSteps)
  const maxBudgetUsd = z.number().finite().positive().parse(input.maxBudgetUsd)
  if (!isRecord(input.outputSchema)) throw new TypeError("Claude output schema must be an object")
  const outputSchema = canonicalJson(input.outputSchema)
  if (outputSchema !== canonicalJson(CLAUDE_CODE_OUTPUT_SCHEMA)) {
    throw new TypeError("Claude output schema does not match the supported formatter contract")
  }
  return Object.freeze({
    executable,
    argv: Object.freeze([
      "-p",
      "--bare",
      "--system-prompt-file",
      systemPromptFile,
      "--output-format",
      "stream-json",
      "--verbose",
      "--json-schema",
      outputSchema,
      "--model",
      model,
      "--session-id",
      sessionId,
      "--tools",
      "",
      "--disallowedTools",
      "mcp__*",
      "--strict-mcp-config",
      "--mcp-config",
      '{"mcpServers":{}}',
      "--safe-mode",
      "--restricted",
      "--setting-sources",
      "",
      "--permission-mode",
      "dontAsk",
      "--permission-prompts",
      "none",
      "--no-session-persistence",
      "--no-chrome",
      "--max-turns",
      String(maxSteps),
      "--max-budget-usd",
      String(maxBudgetUsd),
    ]),
    stdinContent: input.instruction,
  })
}

export function assertClaudeCodeAdapterVersion(observed: string): void {
  if (observed.trim() !== `${CLAUDE_CODE_ADAPTER_VERSION} (Claude Code)`) {
    throw new TypeError(`Claude Code ${CLAUDE_CODE_ADAPTER_VERSION} is required`)
  }
}

export function createClaudeAgentCaptureController(
  input: Readonly<{
    maxSteps: number
    abortController: AbortController
  }>,
): AgentRunnerCaptureController {
  const maxSteps = z.number().int().positive().parse(input.maxSteps)
  const decoder = new TextDecoder("utf-8", { fatal: true })
  const events: CaptureEnvelope[] = []
  let buffered = ""
  let bufferedObservedAtUnixNano = "0"
  let malformed = false
  let controllerCause: "agent_budget" | undefined
  let turnStarts = 0
  let capturedBytes = 0

  const fail = (): void => {
    malformed = true
    input.abortController.abort()
  }
  const consumeLine = (line: string, observedAtUnixNano: string): void => {
    if (line.length === 0 || malformed || controllerCause !== undefined) return
    try {
      if (events.length >= MAX_EVENT_COUNT) throw new Error("event limit")
      const event = JsonEventSchema.parse(JSON.parse(line))
      const capture = CaptureEnvelopeSchema.parse({
        observed_at_unix_nano: observedAtUnixNano,
        event,
      })
      events.push(capture)
      if (event.type === "assistant") {
        turnStarts += 1
        if (turnStarts > maxSteps) {
          controllerCause = "agent_budget"
          input.abortController.abort()
        }
      }
    } catch {
      fail()
    }
  }

  return Object.freeze({
    onStdoutChunk: (chunk, observedAtUnixNano) => {
      if (malformed || controllerCause !== undefined) return
      capturedBytes += chunk.byteLength
      if (capturedBytes > CLAUDE_CODE_CAPTURE_LIMIT_BYTES) {
        fail()
        return
      }
      try {
        buffered += decoder.decode(chunk, { stream: true })
        bufferedObservedAtUnixNano = observedAtUnixNano
        if (Buffer.byteLength(buffered, "utf8") > MAX_BUFFERED_LINE_BYTES) {
          fail()
          return
        }
      } catch {
        fail()
        return
      }
      const lines = buffered.split("\n")
      buffered = lines.pop() ?? ""
      for (const rawLine of lines)
        consumeLine(rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine, observedAtUnixNano)
    },
    finish: () => {
      if (!malformed && controllerCause === undefined) {
        try {
          buffered += decoder.decode()
          consumeLine(
            buffered.endsWith("\r") ? buffered.slice(0, -1) : buffered,
            bufferedObservedAtUnixNano,
          )
        } catch {
          malformed = true
        }
      }
      return Object.freeze({
        captures: CaptureStateSchema.parse({ max_steps: maxSteps, events }),
        ...(controllerCause === undefined ? {} : { controllerCause }),
        malformed,
        turnStarts,
      })
    },
  })
}

export function parseClaudeAgentExecution(
  input: Readonly<{
    context: unknown
    instruction: string
    capture: AgentRunnerCapture
    answerLimitBytes?: number
  }>,
): AgentRunnerResult {
  if (input.capture.controllerCause !== undefined) {
    return { disposition: input.capture.controllerCause }
  }
  if (input.capture.malformed) return { disposition: "malformed" }
  try {
    const context = ClaudeAgentTraceContextSchema.parse(input.context)
    const state = CaptureStateSchema.parse(input.capture.captures)
    const answerLimitBytes = z
      .number()
      .int()
      .nonnegative()
      .parse(input.answerLimitBytes ?? 1_048_576)
    assertMonotonicTimestamps(state.events)
    const init = systemInit(state.events)
    if (init.kind === "malformed") return { disposition: "malformed" }
    if (init.kind !== "supported") {
      return { disposition: "infra", diagnostic: { kind: "unsupported", reason: init.reason } }
    }
    if (init.sessionId !== context.claude_session_id) return { disposition: "malformed" }
    const terminalEvents = state.events.filter((capture) => capture.event.type === "result")
    if (terminalEvents.length === 0) {
      return {
        disposition: "infra",
        diagnostic: { kind: "unknown", reason: "terminal_result_missing" },
      }
    }
    if (terminalEvents.length !== 1) return { disposition: "malformed" }
    const terminalCapture = terminalEvents[0]
    if (terminalCapture === undefined) return { disposition: "malformed" }
    const terminal = ResultEventSchema.parse(terminalCapture.event)
    if (terminal.session_id !== init.sessionId) return { disposition: "malformed" }
    const formatter = formatterEvidence(state.events, context.claude_model)
    if (formatter.kind === "environment_tool") {
      return {
        disposition: "infra",
        diagnostic: { kind: "unsupported", reason: "tool_use_observed" },
      }
    }
    if (formatter.kind === "malformed") return { disposition: "malformed" }
    const assistantTurns = state.events.filter(
      (capture) => capture.event.type === "assistant",
    ).length
    if (assistantTurns > state.max_steps) return { disposition: "agent_budget" }
    const formatterTurns = formatter.kind === "supported" ? formatter.toolResultCount : 0
    if (terminal.num_turns !== assistantTurns + formatterTurns) return { disposition: "malformed" }
    if (terminal.subtype === "success" && terminal.num_turns === 0) {
      return { disposition: "malformed" }
    }
    const usage = resultUsage(terminal)
    if (usage === undefined) {
      return { disposition: "infra", diagnostic: { kind: "unknown", reason: "usage_missing" } }
    }
    if (terminal.subtype !== "success" || terminal.is_error) {
      return {
        disposition: "infra",
        diagnostic: { kind: "runner_error", reason: terminal.subtype },
      }
    }
    if (formatter.kind !== "supported") return { disposition: "malformed" }
    if (terminal.structured_output === undefined) return { disposition: "malformed" }
    const structuredOutput = StructuredOutputSchema.parse(terminal.structured_output)
    if (canonicalJson(structuredOutput) !== canonicalJson(formatter.output)) {
      return { disposition: "malformed" }
    }
    const answer = structuredOutput.answer
    if (Buffer.byteLength(answer, "utf8") > answerLimitBytes) {
      return { disposition: "answer_byte_limit" }
    }
    return {
      disposition: "completed",
      answer,
      usage,
      trace: createClaudeTrace(context, state.events, terminalCapture, usage, formatter),
    }
  } catch {
    return { disposition: "malformed" }
  }
}

export const claudeCodeAgentRunner: AgentRunnerAdapter = Object.freeze({
  profile: CLAUDE_CODE_ADAPTER_PROFILE,
  createCaptureController: createClaudeAgentCaptureController,
  parse: parseClaudeAgentExecution,
  estimateCompletedUsage: (capture) => {
    if (capture.malformed) return undefined
    const parsed = CaptureStateSchema.safeParse(capture.captures)
    if (!parsed.success) return undefined
    const terminals = parsed.data.events.filter((item) => item.event.type === "result")
    if (terminals.length !== 1 || terminals[0] === undefined) return undefined
    const terminal = ResultEventSchema.safeParse(terminals[0].event)
    return terminal.success ? resultUsage(terminal.data) : undefined
  },
})
export const claudeCodeNativeAgentRunner: AgentRunnerAdapter = Object.freeze({
  ...claudeCodeAgentRunner,
  profile: CLAUDE_CODE_NATIVE_PROFILE,
})

type SystemInitResult =
  | Readonly<{ kind: "supported"; sessionId: string }>
  | Readonly<{ kind: "malformed" }>
  | Readonly<{
      kind: "unsupported"
      reason: "effective_tools_missing" | "effective_tools_nonempty"
    }>

function systemInit(events: readonly CaptureEnvelope[]): SystemInitResult {
  const initEvents = events.filter(
    (capture) =>
      capture.event.type === "system" && Reflect.get(capture.event, "subtype") === "init",
  )
  if (initEvents.length !== 1) return { kind: "unsupported", reason: "effective_tools_missing" }
  const event = initEvents[0]?.event
  const tools = event === undefined ? undefined : Reflect.get(event, "tools")
  if (!Array.isArray(tools)) {
    return { kind: "unsupported", reason: "effective_tools_missing" }
  }
  if (tools.length !== 1 || tools[0] !== CLAUDE_CODE_FORMATTER_NAME)
    return {
      kind: "unsupported",
      reason: tools.length === 0 ? "effective_tools_missing" : "effective_tools_nonempty",
    }
  const sessionId = event === undefined ? undefined : Reflect.get(event, "session_id")
  const parsedSessionId = z.string().uuid().safeParse(sessionId)
  return parsedSessionId.success
    ? { kind: "supported", sessionId: parsedSessionId.data }
    : { kind: "malformed" }
}

type FormatterEvidence = Readonly<{
  kind: "supported"
  output: z.infer<typeof StructuredOutputSchema>
  toolUseId: string
  toolUseCount: 1
  toolResultCount: 1
}>

type FormatterEvidenceResult =
  | FormatterEvidence
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "environment_tool" }>
  | Readonly<{ kind: "malformed" }>

function formatterEvidence(
  events: readonly CaptureEnvelope[],
  expectedModel: string,
): FormatterEvidenceResult {
  const toolUses: unknown[] = []
  const toolResults: unknown[] = []
  for (const capture of events) {
    if (capture.event.type !== "assistant" && capture.event.type !== "user") continue
    const message = Reflect.get(capture.event, "message")
    if (!isRecord(message)) continue
    if (capture.event.type === "assistant" && Reflect.get(message, "model") !== expectedModel)
      return { kind: "malformed" }
    const content = Reflect.get(message, "content")
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (!isRecord(block)) continue
      if (Reflect.get(block, "type") === "tool_use") toolUses.push(block)
      if (Reflect.get(block, "type") === "tool_result") toolResults.push(block)
    }
  }
  if (
    toolUses.some(
      (block) => !isRecord(block) || Reflect.get(block, "name") !== CLAUDE_CODE_FORMATTER_NAME,
    )
  )
    return { kind: "environment_tool" }
  if (toolUses.length === 0 && toolResults.length === 0) return { kind: "absent" }
  if (toolUses.length !== 1 || toolResults.length !== 1) return { kind: "malformed" }
  const toolUse = toolUses[0]
  const toolResult = toolResults[0]
  if (!isRecord(toolUse) || !isRecord(toolResult)) return { kind: "malformed" }
  const toolUseId = Reflect.get(toolUse, "id")
  if (
    typeof toolUseId !== "string" ||
    toolUseId.length === 0 ||
    Reflect.get(toolResult, "tool_use_id") !== toolUseId
  )
    return { kind: "malformed" }
  const output = StructuredOutputSchema.safeParse(Reflect.get(toolUse, "input"))
  if (!output.success) return { kind: "malformed" }
  return {
    kind: "supported",
    output: output.data,
    toolUseId,
    toolUseCount: 1,
    toolResultCount: 1,
  }
}

function resultUsage(result: ResultEvent): AgentRunnerUsage | undefined {
  if (result.usage === undefined || result.total_cost_usd == null) return undefined
  const cacheRead = result.usage.cache_read_input_tokens
  const cacheWrite = result.usage.cache_creation_input_tokens
  return {
    inputTokens: result.usage.input_tokens,
    outputTokens: result.usage.output_tokens,
    totalTokens: result.usage.input_tokens + result.usage.output_tokens + cacheRead + cacheWrite,
    reportedCostUsd: result.total_cost_usd,
    cacheTokens: { read: cacheRead, write: cacheWrite },
  }
}

function assertMonotonicTimestamps(events: readonly CaptureEnvelope[]): void {
  let previous: bigint | undefined
  for (const capture of events) {
    const current = BigInt(capture.observed_at_unix_nano)
    if (previous !== undefined && current < previous) throw new Error("timestamps out of order")
    previous = current
  }
}

function createClaudeTrace(
  context: z.infer<typeof ClaudeAgentTraceContextSchema>,
  events: readonly CaptureEnvelope[],
  terminal: CaptureEnvelope,
  usage: AgentRunnerUsage,
  formatter: FormatterEvidence,
) {
  const first = events[0]
  if (first === undefined) throw new Error("empty stream")
  const spanId = calculateLengthPrefixedSha256([
    "goppi:claude-agent-runner-span:v1",
    context.run_id,
    context.case_id,
    context.variant_id,
  ]).slice(7, 39)
  return EvalTraceSchema.parse({
    schema: "goppi.eval_trace.v1",
    resourceSpans: [
      {
        resource: {
          attributes: [
            stringAttribute("eval.case_id", context.case_id),
            stringAttribute("eval.run_id", context.run_id),
            stringAttribute("eval.agent.version", context.agent_digest),
            stringAttribute("eval.agent.manifest", JSON.stringify(context.harness_manifest)),
            stringAttribute("eval.config_hash", context.config_digest),
            stringAttribute("eval.split", context.split),
            stringAttribute("eval.variant_id", context.variant_id),
            stringAttribute(
              "goppi.claude.requested_session_digest",
              calculateLengthPrefixedSha256([
                "goppi:claude-requested-session:v1",
                context.claude_session_id,
              ]),
            ),
          ],
        },
        scopeSpans: [
          {
            spans: [
              {
                spanId,
                startTimeUnixNano: first.observed_at_unix_nano,
                endTimeUnixNano: terminal.observed_at_unix_nano,
                attributes: [
                  stringAttribute("openinference.span.kind", "LLM"),
                  stringAttribute("eval.step.id", "claude.agent.1"),
                  intAttribute("gen_ai.usage.input_tokens", usage.inputTokens),
                  intAttribute("gen_ai.usage.output_tokens", usage.outputTokens),
                  intAttribute("gen_ai.usage.cache_read_tokens", usage.cacheTokens.read),
                  intAttribute("gen_ai.usage.cache_write_tokens", usage.cacheTokens.write),
                  intAttribute("gen_ai.usage.total_tokens", usage.totalTokens),
                  doubleAttribute("gen_ai.usage.cost.total", usage.reportedCostUsd),
                  stringAttribute(
                    "goppi.claude.support",
                    context.claude_support_scope ?? CLAUDE_CODE_ADAPTER_SUPPORT,
                  ),
                  stringAttribute("goppi.claude.formatter.name", CLAUDE_CODE_FORMATTER_NAME),
                  stringAttribute(
                    "goppi.claude.formatter.schema_digest",
                    CLAUDE_CODE_OUTPUT_SCHEMA_DIGEST,
                  ),
                  intAttribute("goppi.claude.formatter.tool_use_count", formatter.toolUseCount),
                  intAttribute(
                    "goppi.claude.formatter.tool_result_count",
                    formatter.toolResultCount,
                  ),
                  intAttribute("goppi.claude.environment_tool_count", 0),
                ],
              },
            ],
          },
        ],
      },
    ],
  })
}

function stringAttribute(key: string, stringValue: string) {
  return { key, value: { stringValue } }
}

function intAttribute(key: string, value: number) {
  return { key, value: { intValue: String(value) } }
}

function doubleAttribute(key: string, doubleValue: number) {
  return { key, value: { doubleValue } }
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
