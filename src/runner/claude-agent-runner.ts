import { isAbsolute } from "node:path"
import { z } from "zod"

import { normalizeSafeIdentifier } from "../binding/safe-identifier.js"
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
  type RunnerProcessEnd,
} from "./agent-runner.js"
import {
  ClaudeCodeNativeVersionSchema,
  ClaudeCodeVersionSchema,
} from "./claude-code-native-versions.js"
import {
  HttpErrorStatusSchema,
  type RunnerErrorKind,
  type RunnerReport,
  RunnerReportSchema,
  type RunnerStop,
  runnerErrorKind,
} from "./runner-report.js"

/** Pinned preview-protocol target. Provider authentication, billing, and quality remain unverified. */
export const CLAUDE_CODE_ADAPTER_VERSION = "2.1.283" as const
/**
 * Names Goppi's native Claude run protocol, not the installed CLI version. The number is the first
 * version it ran with. Stored records, exchanges and released Eosa readers match this exact name,
 * so it stays when `CLAUDE_CODE_NATIVE_VERSIONS` grows; `cli_version` names the version.
 */
export const CLAUDE_CODE_NATIVE_PROFILE = "claude_code_2_1_341_native" as const
/** The only variable that gives `--bare` a key, and the value `init.apiKeySource` has with it. */
export const CLAUDE_API_KEY_VARIABLE = "ANTHROPIC_API_KEY" as const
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
/** The model name of a message that Claude Code wrote itself, for example when it ends a run. */
const CLI_MESSAGE_MODEL = "<synthetic>"
/** The answer was cut at the output limit of the model, also after Claude Code asked it again. */
const OUTPUT_LIMIT_ERROR = "max_output_tokens"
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
    events: z.array(CaptureEnvelopeSchema).max(MAX_EVENT_COUNT).readonly(),
    /** A whole line was not a JSON event. A line cut short by a kill does not count. */
    unreadable_line: z.literal(true).optional(),
  })
  .strict()
  .readonly()
const StructuredOutputSchema = z.object({ answer: z.string() }).strict().readonly()
const ClaudeAgentTraceContextSchema = AgentRunnerTraceContextSchema.unwrap()
  .extend({
    claude_session_id: z.string().uuid(),
    claude_model: PiModelIdSchema,
    claude_support_scope: z.literal("native_claude").optional(),
    /** The version the plan binds. Only the native run checks it against the stream. */
    claude_cli_version: ClaudeCodeVersionSchema.optional(),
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
  const expectedVersion = ClaudeCodeNativeVersionSchema.parse(input.expectedVersion)
  return Object.freeze({
    ...claudeInvocation(input),
    expectedVersion,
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

/**
 * Reads the stream. It does not count the turns against `maxSteps`: Claude Code keeps `--max-turns`
 * itself and says so in its result. Its events cannot show the count, because it also asks again
 * after a refused, empty or paused answer.
 */
export function createClaudeAgentCaptureController(
  input: Readonly<{
    maxSteps: number
    abortController: AbortController
    hasOutcome?: boolean
  }>,
): AgentRunnerCaptureController {
  const decoder = new TextDecoder("utf-8", { fatal: true })
  const events: CaptureEnvelope[] = []
  let buffered = ""
  let bufferedObservedAtUnixNano = "0"
  let malformed = false
  let unreadableLine = false
  let turnStarts = 0
  let capturedBytes = 0

  const fail = (): void => {
    malformed = true
    input.abortController.abort()
  }
  const consumeLine = (line: string, observedAtUnixNano: string, whole = true): void => {
    if (line.length === 0 || malformed) return
    try {
      if (events.length >= MAX_EVENT_COUNT) throw new Error("event limit")
      const event = readEvent(line)
      if (event === undefined) {
        unreadableLine = whole
        fail()
        return
      }
      const capture = CaptureEnvelopeSchema.parse({
        observed_at_unix_nano: observedAtUnixNano,
        event,
      })
      events.push(capture)
      // Claude Code can retry a refused request up to ten times. The key, the account and the model
      // do not change, so the first refusal ends the attempt.
      if (
        isRetryEvent(event) &&
        providerStop(claudeError([capture]), input.hasOutcome) !== undefined
      )
        input.abortController.abort()
      if (event.type === "assistant") turnStarts += 1
    } catch {
      fail()
    }
  }

  return Object.freeze({
    onStdoutChunk: (chunk, observedAtUnixNano) => {
      if (malformed) return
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
      if (!malformed) {
        try {
          buffered += decoder.decode()
          consumeLine(
            buffered.endsWith("\r") ? buffered.slice(0, -1) : buffered,
            bufferedObservedAtUnixNano,
            false,
          )
        } catch {
          malformed = true
        }
      }
      return Object.freeze({
        captures: CaptureStateSchema.parse({
          events,
          ...(unreadableLine ? { unreadable_line: true } : {}),
        }),
        malformed,
        turnStarts,
      })
    },
  })
}

/**
 * Claude Code prints such a line for each piece of a long thinking, up to thousands in one answer.
 * It shows progress and is no output of the agent.
 */
export function isClaudeProgressLine(line: string): boolean {
  if (!line.includes('"thinking_tokens"')) return false
  const event = readEvent(line)
  return event?.type === "system" && Reflect.get(event, "subtype") === "thinking_tokens"
}

function readEvent(line: string): z.infer<typeof JsonEventSchema> | undefined {
  try {
    return JsonEventSchema.parse(JSON.parse(line))
  } catch {
    return undefined
  }
}

export function parseClaudeAgentExecution(
  input: Readonly<{
    context: unknown
    instruction: string
    capture: AgentRunnerCapture
    answerLimitBytes?: number
  }>,
): AgentRunnerResult {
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
    const failure = agentFailure(terminal, formatter)
    if (failure !== undefined)
      return unlessProviderFailed(failure, terminal, state.events, context.claude_model)
    if (formatter.kind === "malformed") return { disposition: "malformed" }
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

type AgentFailure = NonNullable<RunnerReport["agent_failure"]>

/**
 * What the CLI says when the model used up a limit of the case, or gave no answer that the output
 * tool accepts.
 */
const AGENT_LIMITS: ReadonlyMap<string, AgentFailure> = new Map([
  ["error_max_turns", "agent_budget"],
  ["error_max_budget_usd", "agent_budget"],
  ["error_max_structured_output_retries", "no_answer"],
])

/** The failure of the agent that the result itself names. */
function namedFailure(terminal: ResultEvent): AgentFailure | undefined {
  if (terminal.subtype !== "success") return AGENT_LIMITS.get(terminal.subtype)
  return terminal.is_error && field(terminal, "api_error") === OUTPUT_LIMIT_ERROR
    ? "no_answer"
    : undefined
}

function agentFailure(
  terminal: ResultEvent,
  formatter: FormatterEvidenceResult,
): AgentFailure | undefined {
  if (formatter.kind === "malformed") return undefined
  const named = namedFailure(terminal)
  if (named !== undefined || terminal.subtype !== "success" || terminal.is_error) return named
  return formatter.kind === "absent" && terminal.structured_output === undefined
    ? "no_answer"
    : undefined
}

/**
 * A failure of the agent needs an answer of the model in the plan and its usage, and no error of the
 * provider in the same run. Without output tokens no model answered: a broken provider can send
 * empty answers until the turns are used up.
 */
function unlessProviderFailed(
  failure: AgentFailure,
  terminal: ResultEvent,
  events: readonly CaptureEnvelope[],
  expectedModel: string,
): AgentRunnerResult {
  const reason =
    terminal.subtype === "success" && terminal.is_error ? OUTPUT_LIMIT_ERROR : terminal.subtype
  if (providerFailed(events))
    return { disposition: "infra", diagnostic: { kind: "runner_error", reason } }
  if (otherModelAnswer(events, expectedModel) !== undefined) return { disposition: "malformed" }
  const messages = events.filter(({ event }) => event.type === "assistant")
  const answered = messages.some(({ event }) => !isCliMessage(event))
  // Only the messages of a model show that it failed.
  if (messages.length > 0 && !answered) return { disposition: "malformed" }
  const usage = resultUsage(terminal)
  if (usage === undefined)
    return { disposition: "infra", diagnostic: { kind: "unknown", reason: "usage_missing" } }
  // A request that the cost limit cut off reports the answer that it got, but not its tokens.
  const cutOff = terminal.subtype === "error_max_budget_usd" && answered
  if (usage.outputTokens === 0 && !cutOff)
    return {
      disposition: "infra",
      diagnostic: { kind: "unknown", reason: "output_tokens_missing" },
    }
  return { disposition: failure, diagnostic: { kind: "agent_end", reason } }
}

/** Whether the stream names an error of the provider, also one that a later request got past. */
function providerFailed(events: readonly CaptureEnvelope[]): boolean {
  return events.some(
    ({ event }) =>
      isRetryEvent(event) ||
      (event.type === "assistant" && isProviderError(field(event, "error"))) ||
      (event.type === "result" &&
        (isProviderError(field(event, "api_error")) ||
          isProviderError(field(event, "api_error_status")))),
  )
}

function isProviderError(value: unknown): boolean {
  return value !== undefined && value !== null && value !== OUTPUT_LIMIT_ERROR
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
  report: reportClaudeNativeRun,
})

/**
 * Checks each run of the installed CLI, because a listed version proves only what Goppi tested:
 * the executable can start another version, and a server-side setting can change what it offers.
 * What the model did with a correct stream is not judged here; `parseClaudeAgentExecution` does.
 */
export function reportClaudeNativeRun(
  input: Readonly<{
    context: unknown
    capture: AgentRunnerCapture
    end: RunnerProcessEnd
    errorOutput: string | null
    hasOutcome?: boolean
  }>,
): RunnerReport {
  const context = ClaudeAgentTraceContextSchema.parse(input.context)
  const state = CaptureStateSchema.parse(input.capture.captures)
  const init = state.events.find((capture) => isInitEvent(capture.event))?.event
  const version = ClaudeCodeVersionSchema.safeParse(
    init === undefined ? undefined : Reflect.get(init, "claude_code_version"),
  )
  const error = claudeError(state.events)
  const stop = nativeRunStop({
    context,
    state,
    init,
    cliVersion: version.data,
    error,
    end: input.end,
    errorOutput: input.errorOutput,
    hasOutcome: input.hasOutcome,
    capture: input.capture,
  })
  // A killed process is Goppi's doing, so its events do not say how the agent ended.
  const ended =
    stop === undefined && (input.end.kind === "succeeded" || "exitCode" in input.end)
      ? parseClaudeAgentExecution({ context, instruction: "", capture: input.capture })
      : undefined
  const silent =
    ended !== undefined &&
    "diagnostic" in ended &&
    ended.diagnostic?.reason === "output_tokens_missing"
  const failure = ended?.disposition
  return RunnerReportSchema.parse({
    ...(version.success ? { cli_version: version.data } : {}),
    ...(usesApiKey(init) ? { authentication: "api_key" } : {}),
    ...(silent
      ? { error: "output_tokens_missing" }
      : error?.kind === undefined
        ? {}
        : { error: error.kind }),
    ...(error?.status === undefined ? {} : { http_status: error.status }),
    ...(error === undefined ? processError(input.end) : {}),
    ...(failure === "agent_budget" || failure === "no_answer" ? { agent_failure: failure } : {}),
    ...(stop === undefined ? {} : { stop }),
    ...(stop === "model_changed" ? answerModel(state.events, context.claude_model) : {}),
  })
}

function processError(end: RunnerProcessEnd): Pick<RunnerReport, "exit_code" | "exit_signal"> {
  if (end.kind !== "failed") return {}
  return "signal" in end ? { exit_signal: end.signal } : { exit_code: end.exitCode }
}

function nativeRunStop(
  input: Readonly<{
    context: z.infer<typeof ClaudeAgentTraceContextSchema>
    state: z.infer<typeof CaptureStateSchema>
    init: z.infer<typeof JsonEventSchema> | undefined
    cliVersion: string | undefined
    error: ClaudeError | undefined
    end: RunnerProcessEnd
    errorOutput: string | null
    hasOutcome: boolean | undefined
    capture: AgentRunnerCapture
  }>,
): RunnerStop | undefined {
  const { context, state, init } = input
  if (init !== undefined) {
    if (input.cliVersion === undefined) return "output_changed"
    if (input.cliVersion !== context.claude_cli_version) return "cli_version_changed"
    if (!usesApiKey(init)) return "authentication_changed"
    if (state.events.filter((capture) => isInitEvent(capture.event)).length !== 1)
      return "output_changed"
    const effective = systemInit(state.events)
    if (effective.kind === "unsupported" && Array.isArray(Reflect.get(init, "tools")))
      return "tools_changed"
    if (effective.kind !== "supported" || effective.sessionId !== context.claude_session_id)
      return "output_changed"
    const refused = providerStop(input.error, input.hasOutcome)
    if (refused !== undefined) return refused
  }
  const terminals = state.events.filter((capture) => capture.event.type === "result")
  if (
    state.events.length === 0 &&
    input.end.kind === "failed" &&
    needsBubblewrap(input.errorOutput)
  )
    return "bubblewrap_required"
  // A CLI that crashed or refused its options left out the result for that reason.
  if (input.end.kind === "failed" && terminals.length === 0) return "cli_failed"
  if (state.unreadable_line === true) return "output_changed"
  if (input.end.kind === "stopped") return undefined
  if (input.capture.malformed || init === undefined) return "output_changed"
  const terminal = ResultEventSchema.safeParse(terminals[0]?.event)
  if (terminals.length !== 1 || !terminal.success) return "output_changed"
  const agentEnd = namedFailure(terminal.data) !== undefined && !providerFailed(state.events)
  if (!agentEnd && (terminal.data.subtype !== "success" || terminal.data.is_error)) return undefined
  // Goppi cannot use an answer without usage or of another model, and the next case would be the
  // same: a provider can name the dated model for a shorter name in the plan.
  if (resultUsage(terminal.data) === undefined) return "output_changed"
  if (otherModelAnswer(state.events, context.claude_model) !== undefined) return "model_changed"
  // The CLI ended as it should. If Goppi cannot read the run, the next case would be the same.
  const { disposition } = parseClaudeAgentExecution({
    context,
    instruction: "",
    capture: input.capture,
  })
  return disposition === "malformed" ? "output_changed" : undefined
}

/** Claude Code wrote this message itself, so it is no answer of a model. */
function isCliMessage(event: z.infer<typeof JsonEventSchema>): boolean {
  const message = Reflect.get(event, "message")
  return isRecord(message) && Reflect.get(message, "model") === CLI_MESSAGE_MODEL
}

/** The first message of an answer that does not name the model of the plan. */
function otherModelAnswer(
  events: readonly CaptureEnvelope[],
  expectedModel: string,
): Readonly<{ model: unknown }> | undefined {
  for (const { event } of events) {
    const message = event.type === "assistant" ? Reflect.get(event, "message") : undefined
    if (!isRecord(message) || isCliMessage(event)) continue
    const model: unknown = Reflect.get(message, "model")
    if (model !== expectedModel) return { model }
  }
  return undefined
}

/** The provider wrote the name, so only a safe identifier is kept. */
function answerModel(
  events: readonly CaptureEnvelope[],
  expectedModel: string,
): Pick<RunnerReport, "answer_model"> {
  const model = otherModelAnswer(events, expectedModel)?.model
  return typeof model === "string" && model !== ""
    ? { answer_model: normalizeSafeIdentifier(model) }
    : {}
}

type ClaudeError = Readonly<{
  kind: RunnerErrorKind | undefined
  status: number | undefined
  /** Read to recognize one known refusal. Never kept. */
  text: string
}>

/**
 * The error that ended a run, from the first event that names one: the result, the message Claude
 * Code wrote in place of an answer, or the last retry when neither came. A run that ended well has
 * none, whatever it retried.
 *
 * References:
 * - https://code.claude.com/docs/en/headless#handle-api-retries
 * - https://code.claude.com/docs/en/agent-sdk/typescript#sdkassistantmessage
 */
function claudeError(events: readonly CaptureEnvelope[]): ClaudeError | undefined {
  const result = events.findLast(({ event }) => event.type === "result")?.event
  if (result !== undefined && Reflect.get(result, "is_error") !== true) return undefined
  const message = events.findLast(
    ({ event }) => event.type === "assistant" && Reflect.get(event, "error") !== undefined,
  )?.event
  const retry = events.findLast(({ event }) => isRetryEvent(event))?.event
  const subtype = result === undefined ? undefined : Reflect.get(result, "subtype")
  const kinds = [
    field(result, "api_error"),
    field(message, "api_error"),
    field(message, "error"),
    ...(result === undefined && message === undefined ? [field(retry, "error")] : []),
    subtype === "success" ? undefined : subtype,
  ].map(runnerErrorKind)
  const statuses = [
    field(result, "api_error_status"),
    field(message, "api_error_status"),
    ...(result === undefined && message === undefined ? [field(retry, "error_status")] : []),
  ]
  const kind =
    kinds.find((value) => value !== undefined && value !== "unknown") ??
    kinds.find((value) => value !== undefined)
  const status = statuses
    .map((value) => HttpErrorStatusSchema.safeParse(value).data)
    .find((value) => value !== undefined)
  if (kind === undefined && status === undefined) return undefined
  const text = field(result, "result")
  return {
    kind:
      kind === "unknown" && status === undefined && endedStartedAnswer(events, message)
        ? "error_after_answer_start"
        : kind,
    status,
    text: typeof text === "string" ? text : "",
  }
}

/**
 * Whether the CLI wrote this error message directly after a part of an answer. The provider can end
 * an answer that it started with an error. The CLI then names no kind and no HTTP status.
 */
function endedStartedAnswer(
  events: readonly CaptureEnvelope[],
  message: z.infer<typeof JsonEventSchema> | undefined,
): boolean {
  if (message === undefined || field(message, "api_error") != null) return false
  const before = events
    .slice(
      0,
      events.findIndex(({ event }) => event === message),
    )
    .findLast(({ event }) => event.type === "assistant" || event.type === "user")?.event
  return before?.type === "assistant" && !isCliMessage(before)
}

function field(event: z.infer<typeof JsonEventSchema> | undefined, name: string): unknown {
  return event === undefined ? undefined : Reflect.get(event, name)
}

const REFUSED_KINDS: ReadonlySet<RunnerErrorKind> = new Set([
  "no_credential",
  "authentication_failed",
  "oauth_org_not_allowed",
  "account_on_hold",
])

/**
 * The refusal of the provider that every later case of the run would get too. A balance can also end
 * in the middle of a run. A stop would then leave out every later case, and those cases cost only the
 * time of a request, so a refused payment or model stops only a run without an outcome.
 */
function providerStop(error: ClaudeError | undefined, hasOutcome = false): RunnerStop | undefined {
  if (needsWorkspace(error)) return "workspace_required"
  if (isRefusal(error)) return "api_key_refused"
  if (hasOutcome) return undefined
  // A provider can also refuse an account without credit with HTTP 400. The CLI names the kind from
  // the text of the error. With another status, that text can be a part of the case.
  if (error?.status === 402 || (error?.status === 400 && error.kind === "billing_error"))
    return "billing_refused"
  // The CLI calls each HTTP 404 `model_not_found`, also that of a wrong address.
  if (error?.status === 404) return "model_not_found"
  return undefined
}

function isRefusal(error: ClaudeError | undefined): boolean {
  return (
    error !== undefined &&
    (error.status === 401 ||
      error.status === 403 ||
      (error.kind !== undefined && REFUSED_KINDS.has(error.kind)))
  )
}

/**
 * An organization-wide key needs a workspace header that Claude Code cannot send. The refusal is an
 * ordinary 400, so only the header it asks for tells it apart.
 *
 * Reference: https://platform.claude.com/docs/en/manage-claude/api-keys#select-a-workspace
 */
function needsWorkspace(error: ClaudeError | undefined): boolean {
  return error?.status === 400 && error.text.includes("anthropic-workspace-id")
}

/**
 * Claude Code on Linux does not start with `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` when it finds no
 * bubblewrap. It then prints this line and no event.
 */
const NO_BUBBLEWRAP = "Claude Code could not start: bubblewrap is required "

function needsBubblewrap(errorOutput: string | null): boolean {
  return errorOutput?.split("\n").some((line) => line.startsWith(NO_BUBBLEWRAP)) ?? false
}

function isRetryEvent(event: z.infer<typeof JsonEventSchema>): boolean {
  return event.type === "system" && Reflect.get(event, "subtype") === "api_retry"
}

function usesApiKey(init: z.infer<typeof JsonEventSchema> | undefined): boolean {
  return init !== undefined && Reflect.get(init, "apiKeySource") === CLAUDE_API_KEY_VARIABLE
}

function isInitEvent(event: z.infer<typeof JsonEventSchema>): boolean {
  return event.type === "system" && Reflect.get(event, "subtype") === "init"
}

type SystemInitResult =
  | Readonly<{ kind: "supported"; sessionId: string }>
  | Readonly<{ kind: "malformed" }>
  | Readonly<{
      kind: "unsupported"
      reason: "effective_tools_missing" | "effective_tools_nonempty"
    }>

function systemInit(events: readonly CaptureEnvelope[]): SystemInitResult {
  const initEvents = events.filter((capture) => isInitEvent(capture.event))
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

type ToolBlock = Readonly<Record<string, unknown>>

type FormatterEvidence = Readonly<{
  kind: "supported"
  output: z.infer<typeof StructuredOutputSchema>
  /** All uses and results, also those of an input that Claude Code refused. */
  toolUseCount: number
  toolResultCount: number
}>

type FormatterEvidenceResult =
  | FormatterEvidence
  /** The output tool got no input, or only inputs that it refused. */
  | Readonly<{ kind: "absent" }>
  /** A tool that Goppi did not offer gave a result, or its result is not known. */
  | Readonly<{ kind: "environment_tool" }>
  /** An input without its result: a limit can cut a run there. */
  | Readonly<{ kind: "unfinished" }>
  | Readonly<{ kind: "malformed" }>

/**
 * Finds the input that Claude Code gives as the answer: the last one that the output tool accepted.
 * The model can give a wrong input first, which gets an error result, or use the tool twice. It can
 * also name a tool that does not exist, which Claude Code refuses in the same way.
 */
function formatterEvidence(
  events: readonly CaptureEnvelope[],
  expectedModel: string,
): FormatterEvidenceResult {
  const toolUses: ToolBlock[] = []
  const toolResults: ToolBlock[] = []
  for (const capture of events) {
    if (capture.event.type !== "assistant" && capture.event.type !== "user") continue
    const message = Reflect.get(capture.event, "message")
    if (!isRecord(message) || isCliMessage(capture.event)) continue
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
  const isFormatter = (use: ToolBlock) => Reflect.get(use, "name") === CLAUDE_CODE_FORMATTER_NAME
  const isRefused = (result: ToolBlock) => Reflect.get(result, "is_error") === true
  const resultsOf = (use: ToolBlock) =>
    toolResults.filter((result) => Reflect.get(result, "tool_use_id") === Reflect.get(use, "id"))
  const usesOf = (result: ToolBlock) =>
    toolUses.filter((use) => Reflect.get(use, "id") === Reflect.get(result, "tool_use_id"))
  for (const use of toolUses) {
    const results = isFormatter(use) ? [] : resultsOf(use)
    if (!isFormatter(use) && (results.length === 0 || !results.every(isRefused)))
      return { kind: "environment_tool" }
  }
  const named = [
    ...toolUses.map((use) => Reflect.get(use, "id")),
    ...toolResults.map((result) => Reflect.get(result, "tool_use_id")),
  ]
  if (!named.every((id) => typeof id === "string" && id !== "")) return { kind: "malformed" }
  if (toolResults.some((result) => usesOf(result).length === 0)) return { kind: "malformed" }
  const accepted = toolResults.findLast((result) => !isRefused(result))
  if (accepted === undefined)
    return { kind: toolUses.every((use) => resultsOf(use).length > 0) ? "absent" : "unfinished" }
  const output = StructuredOutputSchema.safeParse(
    Reflect.get(usesOf(accepted).at(-1) ?? {}, "input"),
  )
  if (!output.success) return { kind: "malformed" }
  const formatterUses = toolUses.filter(isFormatter)
  return {
    kind: "supported",
    output: output.data,
    toolUseCount: formatterUses.length,
    toolResultCount: toolResults.filter((result) => usesOf(result).some(isFormatter)).length,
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
