import { ZodError, z } from "zod"
import { PiLifecycle } from "../adapters/lifecycle.js"
import { PiEventShapeError, SessionHeaderSchema } from "../adapters/pi-events.js"
import { adaptPiJson, PiTraceAdapterError } from "../adapters/pi-json.js"
import {
  type PiCaptureEnvelope,
  PiCaptureEnvelopeSchema,
  PiTraceContextSchema,
  type PiUsage,
  PiUsageSchema,
} from "../adapters/types.js"
import { calculateTraceDigest } from "../binding/trace-digest.js"
import { CanonicalJsonError, canonicalJson } from "../content-addressing/canonical-json.js"
import { exactUtf8 } from "../content-addressing/exact-utf8.js"
import type { ProviderError } from "../contracts/provider-error.js"
import type {
  ResponseModelRecord,
  SelectedModel,
  SelectedModelRecord,
} from "../contracts/response-model.js"
import {
  type RunnerVerificationObservationV1,
  RunnerVerificationObservationV1Schema,
} from "../contracts/runner-verification-observation.js"
import type { EvalTrace } from "../contracts/trace.js"
import {
  AGENT_RUNNER_STREAM_END_REJECTIONS,
  type AgentRunnerAnswerEnd,
  type AgentRunnerImages,
  type AgentRunnerOutputRejection,
  type AgentRunnerUsage,
  outputRejectionField,
} from "./agent-runner.js"
import { createRunnerArtifacts } from "./artifacts.js"
import { countPiImages } from "./pi-images.js"
import { classifyPiErrorText } from "./pi-provider-error.js"
import { recordPiResponseModel, recordPiSelectedModel } from "./pi-response-model.js"
import type { RedactedRunLog, RunnerReceipt } from "./types.js"

const JsonEventSchema = z.object({ type: z.string().min(1) }).passthrough()
const TerminalAssistantMessageSchema = z
  .object({
    role: z.literal("assistant"),
    content: z.array(z.unknown()),
    provider: z.string().min(1),
    model: z.string().min(1),
    usage: PiUsageSchema,
    stopReason: z.string().min(1),
  })
  .passthrough()
/** Stop reasons whose `message_end` can carry a zero usage block that is not a real total. */
const INTERRUPTED_STOP_REASONS: ReadonlySet<string> = new Set(["error", "aborted"])
/**
 * The stop reasons a model turn ends with on its own. Pi 0.84.4 maps every other provider finish
 * reason (content filter, network error, anything unknown) to `error`, and `toolUse` means the
 * turn asked for a tool rather than ending, so only these two can close a turn without an answer.
 */
const SETTLED_STOP_REASONS: ReadonlySet<string> = new Set(["stop", "length"])

const TextContentSchema = z
  .object({
    type: z.literal("text"),
    text: z.string(),
    textSignature: z.string().optional(),
  })
  .strict()
const ThinkingContentSchema = z
  .object({
    type: z.literal("thinking"),
    thinking: z.string(),
    thinkingSignature: z.string().optional(),
    redacted: z.boolean().optional(),
  })
  .strict()
const ToolCallContentSchema = z.object({ type: z.literal("toolCall") })
const FinalContentSchema = z.discriminatedUnion("type", [TextContentSchema, ThinkingContentSchema])

export const DEFAULT_PI_ASSISTANT_OUTPUT_LIMIT_BYTES = 1_048_576

export type PiLiveControllerCause = "agent_budget" | "agent_timeout"
/**
 * `no_answer` is a stream that parsed end to end -- every event read, no controller cause --
 * whose final message ended with `stop` or `length`, reports output tokens, and carries no text
 * block at all. The agent finished a model turn without answering, which is its own result.
 * `answer_byte_limit` is the same kind of stream whose final text is longer than the answer limit:
 * the agent answered, and the answer is too large, which is also its own result.
 * `malformed` is everything goppi could not read or bound: an absent, garbled or inconsistent
 * stream, a final block of a kind the answer cannot hold, or an empty final message with no sign
 * that a model turn produced it.
 */
export type PiLiveFailureDisposition =
  | "infra"
  | "agent_budget"
  | "agent_timeout"
  | "agent_transport"
  | "no_answer"
  | "answer_byte_limit"
  | "malformed"

/**
 * What a transport-level provider failure left behind. The provider request itself failed
 * before it produced anything billable that Pi could report, so the attempt's cost is
 * unknown and its only lower bound is zero. These two facts are what lets a later reader
 * tell such an attempt apart from one whose stream was absent or unreadable, which is a
 * different failure and still stops the run fail-closed.
 */
export type PiTransportFailure = Readonly<{
  /** The kind and the status code of Pi's own error. Its text stays here: it is the provider's. */
  readonly providerError: ProviderError
  /** Always zero; the attempt is a transport failure precisely because nothing completed. */
  readonly completedAssistantMessages: 0
}>

/**
 * A provider error that ended an attempt which had already produced billable output.
 *
 * This is not a transport failure: the request reached the provider, the completed messages
 * were billed, and the attempt's cost is observed rather than bounded. What it shares with a
 * transport failure is the cause -- the connection to the provider went away -- and that is
 * the part the run has to act on, because the next attempt is about to be started into the
 * same network. Carrying the kind of the error keeps the reason in the record instead of
 * leaving a bare `infra` a later reader cannot explain.
 */
export type PiProviderOutage = Readonly<{
  readonly providerError: ProviderError
  /** At least one; that is what makes this an outage mid-rollout rather than a failed request. */
  readonly completedAssistantMessages: number
}>

export type PiLiveParseResult =
  | Readonly<{
      readonly disposition: "completed"
      readonly trace: EvalTrace
      readonly observation: RunnerVerificationObservationV1
      readonly usage: PiUsage
      readonly log: RedactedRunLog
      readonly receipt: RunnerReceipt
    }>
  | Readonly<{ readonly disposition: "agent_transport"; readonly transport: PiTransportFailure }>
  | Readonly<{
      readonly disposition: Exclude<PiLiveFailureDisposition, "agent_transport">
      readonly outage?: PiProviderOutage
    }>

export function parsePiLiveExecution(
  input: Readonly<{
    readonly context: unknown
    readonly instruction: string
    readonly captures: readonly unknown[]
    readonly controllerCause?: PiLiveControllerCause
    readonly answerLimitBytes?: number
  }>,
): PiLiveParseResult {
  try {
    const context = PiTraceContextSchema.parse(input.context)
    const captures = z.array(PiCaptureEnvelopeSchema).min(1).parse(input.captures)
    const trace = adaptPiJson(context, captures)
    const terminal = extractFinalAssistant(captures, input.answerLimitBytes)
    if (terminal.stopReason === "error")
      return classifyTerminalError(terminal.message, captures, input.controllerCause)
    if (terminal.stopReason === "aborted") {
      return { disposition: input.controllerCause ?? "infra" }
    }
    if (input.controllerCause !== undefined) return { disposition: input.controllerCause }
    const finalContent = z.array(FinalContentSchema).parse(terminal.message.content)
    const textContent = finalContent.filter((block) => block.type === "text")
    if (textContent.length === 0) {
      /**
       * Silence is the agent's only when a model turn is shown to have produced it: the turn
       * ended on its own (`stop` or `length`) and the provider reports output tokens for it.
       * Pi counts reasoning inside `output` (OpenAI `completion_tokens`), so a thinking-only
       * final qualifies, while `totalTokens` would be satisfied by the prompt alone. An empty
       * message with zero output, or with any other stop reason, is not evidence of a turn --
       * a degraded provider can send one -- so it stays `malformed`, fail-closed.
       */
      if (!SETTLED_STOP_REASONS.has(terminal.stopReason) || terminal.message.usage.output === 0) {
        return { disposition: "malformed" }
      }
      // The same bar a completed answer clears, usage included, so the missing text is the
      // only thing that separates the two.
      aggregateAssistantUsage(captures)
      return { disposition: "no_answer" }
    }
    const assistantOutput = textContent.map((block) => block.text).join("")
    if (
      Buffer.byteLength(assistantOutput, "utf8") >
      (input.answerLimitBytes ?? DEFAULT_PI_ASSISTANT_OUTPUT_LIMIT_BYTES)
    ) {
      // The whole stream was read, so this is the agent's answer, not a cut goppi made. It
      // clears the same usage bar as a completed answer and is only too large.
      aggregateAssistantUsage(captures)
      return { disposition: "answer_byte_limit" }
    }
    const observation = RunnerVerificationObservationV1Schema.parse({
      schema: "goppi.runner_verification_observation.v1",
      case_id: context.case_id,
      run_id: context.run_id,
      variant_id: context.variant_id,
      instruction: input.instruction,
      assistant_output: assistantOutput,
      trace_digest: calculateTraceDigest(trace),
    })
    return {
      disposition: "completed",
      trace,
      observation,
      usage: aggregateAssistantUsage(captures),
      ...createRunnerArtifacts("agent_json", context, captures, trace),
    }
  } catch (error) {
    if (
      error instanceof SyntaxError ||
      error instanceof ZodError ||
      error instanceof PiTraceAdapterError ||
      error instanceof PiLiveParseError ||
      isStreamValueRefusal(error)
    ) {
      return { disposition: "malformed" }
    }
    throw error
  }
}

export type PiLiveCaptureController = Readonly<{
  readonly onStdoutChunk: (chunk: Uint8Array, observedAtUnixNano: string) => void
  readonly stoppedAtStepBudget: () => boolean
  /**
   * One line of stdout from a caller that splits Pi's stdout itself (`createPiStdoutLines`) and
   * numbered it, instead of `onStdoutChunk`; such a caller calls `finish` with the number of lines
   * it read, which a stream refused at its end names.
   */
  readonly consumeLine: (line: string, observedAtUnixNano: string, lineNumber: number) => void
  readonly finish: (linesRead?: number) => Readonly<{
    readonly captures: readonly PiCaptureEnvelope[]
    readonly controllerCause?: "agent_budget"
    readonly malformed: boolean
    readonly rejection?: AgentRunnerOutputRejection
    readonly turnStarts: number
  }>
}>

/** Bytes of Pi's stdout that are not UTF-8, on the 1-based line `line` of the stream. */
export class PiStdoutNotUtf8Error extends Error {
  constructor(readonly line: number) {
    super("PI_STDOUT_NOT_UTF8")
  }
}

/**
 * Splits Pi's stdout, a UTF-8 stream of JSON lines, into numbered lines: the one owner of how
 * goppi splits and decodes it. Bytes are split at LF first, which no multi-byte UTF-8 sequence
 * contains, so each line is decoded exactly on its own (`exactUtf8`) and bytes that are not UTF-8
 * throw `PiStdoutNotUtf8Error` with the line they are on. A CR before the LF is dropped, a BOM is
 * dropped only at the start of the stream (RFC 8259, 8.1 lets a parser ignore one), and an empty
 * line is still a line. A line is timed by the chunk that completes it; `end` gives the last
 * unterminated line, if any.
 */
export function createPiStdoutLines(
  onLine: (line: string, observedAtUnixNano: string, lineNumber: number) => void,
): Readonly<{
  push: (chunk: Uint8Array, observedAtUnixNano: string) => void
  end: () => void
  count: () => number
}> {
  let pending: Uint8Array[] = []
  let pendingObservedAtUnixNano = "0"
  let lines = 0
  const take = (parts: readonly Uint8Array[], observedAtUnixNano: string) => {
    lines += 1
    const decoded = exactUtf8(Buffer.concat(parts))
    if (decoded === null) throw new PiStdoutNotUtf8Error(lines)
    const text = lines === 1 && decoded.startsWith("\uFEFF") ? decoded.slice(1) : decoded
    onLine(text.endsWith("\r") ? text.slice(0, -1) : text, observedAtUnixNano, lines)
  }
  return Object.freeze({
    push: (chunk, observedAtUnixNano) => {
      pendingObservedAtUnixNano = observedAtUnixNano
      let start = 0
      for (let end = chunk.indexOf(0x0a); end !== -1; end = chunk.indexOf(0x0a, start)) {
        const parts = [...pending, chunk.subarray(start, end)]
        pending = []
        start = end + 1
        take(parts, observedAtUnixNano)
      }
      if (start < chunk.byteLength) pending.push(chunk.slice(start))
    },
    end: () => {
      const parts = pending
      pending = []
      if (parts.some((part) => part.byteLength > 0)) take(parts, pendingObservedAtUnixNano)
    },
    count: () => lines,
  })
}

/**
 * How deeply a Pi event read on may nest, its own object at depth 0. goppi digests events wrapped
 * in further containers (a replay envelope adds three levels), so the limit stays far below
 * `CANONICAL_JSON_MAX_DEPTH` and no digest of an event read on can refuse it.
 */
export const PI_EVENT_MAX_DEPTH = 256

/**
 * Whether canonical JSON refused a value a stream can carry: a number past an IEEE 754 double's
 * range, or values nested too deeply (RFC 8259, 9 lets a parser limit both). Its other refusals
 * are of values goppi itself built, so they are goppi defects and stay unnamed.
 */
function isStreamValueRefusal(cause: unknown): cause is CanonicalJsonError {
  return (
    cause instanceof CanonicalJsonError &&
    (cause.reason === "non_finite_number" || cause.reason === "too_deep")
  )
}

/** Refuses an event goppi's canonical JSON could not hold, or could not hold once wrapped. */
export function assertPiEventRepresentable(event: unknown): void {
  canonicalJson(event, { maxDepth: PI_EVENT_MAX_DEPTH })
}

/**
 * Why one line of Pi's stdout was refused, by the error that refused it: not JSON; a field the
 * event schema refused, by the schema's path or the field goppi's adapter names; an event out of
 * its lifecycle's order; or, once those pass, a value goppi's canonical JSON cannot hold
 * (`isStreamValueRefusal`), also an `event_schema` refusal but without a field. Any other error is
 * a goppi defect and names no reason: the stream is still refused, with nothing said about it
 * that the reader did not establish.
 */
export function piLineRejection(
  cause: unknown,
  line: number,
): AgentRunnerOutputRejection | undefined {
  if (cause instanceof SyntaxError) return { reason: "not_json", line }
  if (isStreamValueRefusal(cause)) return { reason: "event_schema", line }
  if (cause instanceof ZodError) {
    const issue = cause.issues[0]
    return schemaRejection(line, [
      ...(issue?.path ?? []),
      ...(issue?.code === "unrecognized_keys" ? issue.keys.slice(0, 1) : []),
    ])
  }
  if (cause instanceof PiEventShapeError) return schemaRejection(line, [cause.missingProperty])
  if (cause instanceof PiTraceAdapterError)
    return cause.code === "event_shape"
      ? schemaRejection(line, cause.field === undefined ? [] : [cause.field])
      : { reason: "event_sequence", line }
  if (cause instanceof PiLiveParseError) return { reason: "event_sequence", line }
  return undefined
}

function schemaRejection(line: number, path: readonly PropertyKey[]): AgentRunnerOutputRejection {
  const field = outputRejectionField(path)
  return field === undefined
    ? { reason: "event_schema", line }
    : { reason: "event_schema", line, field }
}

/**
 * Why a stream whose lines all read cleanly cannot end a run: its lifecycle never settled, or it
 * settled with no assistant or tool lifecycle in it. `linesRead` is the number of lines read.
 */
export function piStreamEndRejection(
  cause: unknown,
  linesRead: number,
): AgentRunnerOutputRejection | undefined {
  if (!(cause instanceof PiTraceAdapterError)) return undefined
  return {
    reason: cause.code === "empty_trace" ? "empty_trace" : "stream_unfinished",
    line: linesRead,
  }
}

/**
 * The first of two rejections in stream order, the earlier layer's when both name one line. A
 * stream refused at its end is refused after any refused line: a reader that stopped feeding the
 * next layer leaves that layer's stream unfinished at an earlier line count.
 */
export function firstRejection(
  first: AgentRunnerOutputRejection | undefined,
  second: AgentRunnerOutputRejection | undefined,
): AgentRunnerOutputRejection | undefined {
  if (first === undefined || second === undefined) return first ?? second
  const position = (rejection: AgentRunnerOutputRejection) =>
    AGENT_RUNNER_STREAM_END_REJECTIONS.has(rejection.reason)
      ? Number.POSITIVE_INFINITY
      : rejection.line
  return position(first) <= position(second) ? first : second
}

export function createPiLiveCaptureController(
  input: Readonly<{
    readonly maxSteps: number
    readonly abortController: AbortController
    readonly stopOnOtherModel?: SelectedModel
  }>,
): PiLiveCaptureController {
  if (!Number.isSafeInteger(input.maxSteps) || input.maxSteps < 1) {
    throw new TypeError("Pi maxSteps must be a positive safe integer")
  }
  const captures: PiCaptureEnvelope[] = []
  const lifecycle = new PiLifecycle("live-controller")
  let malformed = false
  let rejection: AgentRunnerOutputRejection | undefined
  let controllerCause: "agent_budget" | undefined
  let modelStop = false
  let turnStarts = 0
  const record = (value: AgentRunnerOutputRejection | undefined) => {
    rejection ??= value
    malformed = true
  }

  const consumeLine = (line: string, observedAtUnixNano: string, lineNumber: number): void => {
    if (line.length === 0 || malformed || controllerCause !== undefined || modelStop) return
    try {
      const event = JsonEventSchema.parse(JSON.parse(line))
      const capture = PiCaptureEnvelopeSchema.parse({
        observed_at_unix_nano: observedAtUnixNano,
        event,
      })
      if (event.type === "session") {
        if (captures.length !== 0) throw new PiLiveParseError()
        SessionHeaderSchema.parse(event)
      } else {
        lifecycle.consume(event, observedAtUnixNano)
      }
      // Only an event goppi can digest, wrapped as it digests events, is read on.
      assertPiEventRepresentable(event)
      captures.push(capture)
      if (event.type === "turn_start") {
        turnStarts += 1
        if (turnStarts > input.maxSteps) {
          controllerCause = "agent_budget"
          input.abortController.abort()
        }
      } else if (input.stopOnOtherModel !== undefined && event.type === "message_end") {
        const used = assistantMessageModel(Reflect.get(event, "message"))
        if (
          used !== undefined &&
          (used.provider !== input.stopOnOtherModel.provider ||
            used.model !== input.stopOnOtherModel.model)
        ) {
          modelStop = true
          input.abortController.abort()
        }
      }
    } catch (cause) {
      record(piLineRejection(cause, lineNumber))
      input.abortController.abort()
    }
  }
  const lines = createPiStdoutLines(consumeLine)

  return Object.freeze({
    stoppedAtStepBudget: () => controllerCause === "agent_budget",
    onStdoutChunk: (chunk, observedAtUnixNano) => {
      if (malformed || controllerCause !== undefined || modelStop) return
      try {
        lines.push(chunk, observedAtUnixNano)
      } catch (cause) {
        if (!(cause instanceof PiStdoutNotUtf8Error)) throw cause
        record({ reason: "not_utf8", line: cause.line })
        input.abortController.abort()
      }
    },
    consumeLine,
    finish: (linesRead) => {
      if (!malformed && controllerCause === undefined && !modelStop) {
        try {
          lines.end()
        } catch (cause) {
          if (!(cause instanceof PiStdoutNotUtf8Error)) throw cause
          record({ reason: "not_utf8", line: cause.line })
        }
        if (!malformed) {
          try {
            lifecycle.finish()
          } catch (cause) {
            record(piStreamEndRejection(cause, linesRead ?? lines.count()))
          }
        }
      }
      return Object.freeze({
        captures: Object.freeze([...captures]),
        ...(controllerCause === undefined ? {} : { controllerCause }),
        malformed,
        ...(rejection === undefined ? {} : { rejection }),
        turnStarts,
      })
    },
  })
}

function extractFinalAssistant(
  captures: readonly PiCaptureEnvelope[],
  answerLimitBytes = DEFAULT_PI_ASSISTANT_OUTPUT_LIMIT_BYTES,
): Readonly<{
  readonly message: z.infer<typeof TerminalAssistantMessageSchema>
  readonly stopReason: string
}> {
  if (!Number.isSafeInteger(answerLimitBytes) || answerLimitBytes < 0) {
    throw new PiLiveParseError()
  }
  let activeAssistant: z.infer<typeof TerminalAssistantMessageSchema> | undefined
  let finalAssistant: z.infer<typeof TerminalAssistantMessageSchema> | undefined
  let assistantEndsInTurn = 0
  for (const capture of captures) {
    const event = capture.event
    const message = Reflect.get(event, "message")
    if (event.type === "agent_start") {
      assistantEndsInTurn = 0
      activeAssistant = undefined
      finalAssistant = undefined
    } else if (event.type === "turn_start") {
      assistantEndsInTurn = 0
      activeAssistant = undefined
      finalAssistant = undefined
    } else if (
      event.type === "message_end" &&
      message &&
      typeof message === "object" &&
      (message as { role?: unknown }).role === "assistant"
    ) {
      assistantEndsInTurn += 1
      if (assistantEndsInTurn > 1) throw new PiLiveParseError()
      activeAssistant = TerminalAssistantMessageSchema.parse(message)
    } else if (event.type === "turn_end") {
      if (activeAssistant !== undefined) {
        if (canonicalJson(message) !== canonicalJson(activeAssistant)) throw new PiLiveParseError()
        finalAssistant = activeAssistant
      }
    }
  }
  if (finalAssistant === undefined) throw new PiLiveParseError()
  return { message: finalAssistant, stopReason: finalAssistant.stopReason }
}

class PiLiveParseError extends Error {}

/**
 * Splits Pi's terminal `stopReason: "error"` into the two cases that need opposite handling.
 *
 * When some assistant message already completed, the provider billed it and the attempt is
 * an ordinary mid-rollout infrastructure failure: the caller charges that observed usage as
 * a lower bound and continues. When nothing completed, the failure is transport level -- the
 * request never reached a billable answer -- and the attempt's cost is unknown with a lower
 * bound of zero. A controller cause means the run itself aborted the container, so the abort
 * is the explanation and this is not a transport failure.
 */
function classifyTerminalError(
  message: z.infer<typeof TerminalAssistantMessageSchema>,
  captures: readonly PiCaptureEnvelope[],
  controllerCause: PiLiveControllerCause | undefined,
): PiLiveParseResult {
  if (controllerCause !== undefined) return { disposition: "infra" }
  const providerError = classifyPiErrorText(Reflect.get(message, "errorMessage"))
  const completed = countCompletedAssistantMessages(captures)
  if (completed > 0)
    return {
      disposition: "infra",
      outage: { providerError, completedAssistantMessages: completed },
    }
  return {
    disposition: "agent_transport",
    transport: { providerError, completedAssistantMessages: 0 },
  }
}

function aggregateAssistantUsage(captures: readonly PiCaptureEnvelope[]): PiUsage {
  const usage = estimateCompletedAssistantUsage(captures)
  if (usage === undefined) throw new PiLiveParseError()
  return usage
}

/**
 * Sums the provider usage of every `message_end` assistant message that parses as a
 * terminal assistant message, or `undefined` when no such message was captured.
 *
 * The result is a LOWER BOUND on what the attempt actually spent: a message still in
 * flight when the runner was killed (workload timeout, step-budget abort) never emits
 * `message_end`, so none of its usage is here. The unobserved remainder is that one
 * message's full billed usage -- its input tokens, its cache reads and writes, and up to
 * `max_tokens` of output -- not the output alone. Across a run the understatement is at
 * most that per killed attempt, so at most `maxRunnerAttempts` in-flight messages.
 * `undefined` means nothing at all is known about the cost, which callers must treat as
 * unknown rather than as zero.
 */
/**
 * How many assistant messages completed and were billed. It shares its collector with the usage
 * estimate so the count and the sum can never disagree about which messages were billed, which
 * is the fact that separates an outage mid-rollout from a request that never landed.
 */
export function countCompletedAssistantMessages(captures: readonly PiCaptureEnvelope[]): number {
  return completedAssistantMessages(captures).length
}

/**
 * A message that ended in a provider error or an abort usually carries a zero usage block that says
 * nothing about what the request cost; the provider still bills the input and any partial
 * output. Counting one as observed would report a confident zero for an attempt whose cost is
 * unknown, so such a message contributes neither usage nor evidence.
 *
 * Pi also reports `error` for an answer that the provider ended itself, for example with the finish
 * reason `content_filter`. That answer can carry its real usage. It was billed, so it counts.
 */
function completedAssistantMessages(
  captures: readonly PiCaptureEnvelope[],
): readonly z.infer<typeof TerminalAssistantMessageSchema>[] {
  const messages: z.infer<typeof TerminalAssistantMessageSchema>[] = []
  for (const capture of captures) {
    if (capture.event.type !== "message_end") continue
    const parsed = TerminalAssistantMessageSchema.safeParse(Reflect.get(capture.event, "message"))
    if (!parsed.success) continue
    const { stopReason, usage } = parsed.data
    if (INTERRUPTED_STOP_REASONS.has(stopReason) && usage.totalTokens === 0) continue
    messages.push(parsed.data)
  }
  return messages
}

/**
 * What the completed assistant messages say about their own usage. Pi writes a usage block of
 * zeros when the provider sent none, so a prompt of 0 tokens, or an answer of 0 tokens with
 * content, is a report that is missing and not a measured 0. Pi prices only `output`, which must
 * include the reasoning tokens. More reasoning than output means that the provider counts them
 * apart, so `output` is not all that it bills.
 */
function reportsTokens({
  usage,
  content,
}: z.infer<typeof TerminalAssistantMessageSchema>): boolean {
  return (
    usage.input + usage.cacheRead + usage.cacheWrite > 0 &&
    (usage.output > 0 || content.length === 0) &&
    (usage.reasoning ?? 0) <= usage.output
  )
}

/**
 * How the last completed message ended, and how many messages the provider cut. Pi runs no tool call
 * of a cut message and asks the model again, so an attempt can end at its step limit without an answer.
 */
function answerEnd(
  messages: readonly z.infer<typeof TerminalAssistantMessageSchema>[],
): AgentRunnerAnswerEnd | undefined {
  const last = messages.at(-1)
  if (last === undefined) return undefined
  const answered =
    SETTLED_STOP_REASONS.has(last.stopReason) &&
    !last.content.some((block) => ToolCallContentSchema.safeParse(block).success)
  return {
    last: last.stopReason === "length" ? "cut" : answered ? "answer" : "other",
    outputTokens: reportsTokens(last) ? last.usage.output : null,
    cutResponses: messages.filter(({ stopReason }) => stopReason === "length").length,
  }
}

export function completedAssistantReporting(
  captures: readonly PiCaptureEnvelope[],
): Pick<
  AgentRunnerUsage,
  "completedMessages" | "tokensReported" | "costFromProvider" | "answerEnd"
> {
  const messages = completedAssistantMessages(captures)
  const end = answerEnd(messages)
  return {
    completedMessages: messages.length,
    tokensReported: messages.every(reportsTokens),
    costFromProvider: messages.every(({ usage }) => usage.cost.totalFromProvider === true),
    ...(end === undefined ? {} : { answerEnd: end }),
  }
}

/** The other model names in the messages that `countCompletedAssistantMessages` counts. */
export function completedResponseModel(
  captures: readonly PiCaptureEnvelope[],
): ResponseModelRecord | undefined {
  return recordPiResponseModel(completedAssistantMessages(captures))
}

/**
 * The models that Pi named in every assistant `message_end` of the attempt, including messages
 * whose request errored or aborted before reporting tokens. If any assistant `message_end` lacked
 * a valid provider or model name, or an assistant `message_start` never reached `message_end`
 * (for example after an output or timeout cut mid-stream), and no other model was already
 * confirmed, returns `undefined` so the attempt cannot be mistaken for `plan_model`.
 */
export function capturedSelectedModel(
  captures: readonly PiCaptureEnvelope[],
  plan?: SelectedModel,
): SelectedModelRecord | undefined {
  const models: SelectedModel[] = []
  let hasUnnamedAssistant = false
  let openAssistantMessages = 0
  for (const capture of captures) {
    if (capture.event.type === "message_start") {
      const message = Reflect.get(capture.event, "message")
      if (
        typeof message === "object" &&
        message !== null &&
        Reflect.get(message, "role") === "assistant"
      )
        openAssistantMessages += 1
      continue
    }
    if (capture.event.type !== "message_end") continue
    const message = Reflect.get(capture.event, "message")
    if (
      typeof message !== "object" ||
      message === null ||
      Reflect.get(message, "role") !== "assistant"
    )
      continue
    if (openAssistantMessages > 0) openAssistantMessages -= 1
    const used = assistantMessageModel(message)
    if (used === undefined) {
      hasUnnamedAssistant = true
      continue
    }
    models.push(used)
  }
  const record = recordPiSelectedModel(models, plan)
  if (!hasUnnamedAssistant && openAssistantMessages === 0) return record
  return record?.other_than_plan === true ? record : undefined
}

function assistantMessageModel(message: unknown): SelectedModel | undefined {
  if (typeof message !== "object" || message === null) return undefined
  if (Reflect.get(message, "role") !== "assistant") return undefined
  const provider = Reflect.get(message, "provider")
  const model = Reflect.get(message, "model")
  return typeof provider === "string" &&
    provider.length > 0 &&
    typeof model === "string" &&
    model.length > 0
    ? { provider, model }
    : undefined
}

/** Each message has one `message_end`. The other events of a message repeat its images. */
export function completedMessageImages(
  captures: readonly PiCaptureEnvelope[],
): AgentRunnerImages | undefined {
  return countPiImages(
    captures.flatMap(({ event }) =>
      event.type === "message_end" ? [Reflect.get(event, "message")] : [],
    ),
  )
}

export function estimateCompletedAssistantUsage(
  captures: readonly PiCaptureEnvelope[],
): PiUsage | undefined {
  const usages = completedAssistantMessages(captures).map((message) => message.usage)
  if (usages.length === 0) return undefined
  const cacheWrite1h = usages.reduce((sum, usage) => sum + (usage.cacheWrite1h ?? 0), 0)
  const reasoning = usages.reduce((sum, usage) => sum + (usage.reasoning ?? 0), 0)
  return PiUsageSchema.parse({
    input: usages.reduce((sum, usage) => sum + usage.input, 0),
    output: usages.reduce((sum, usage) => sum + usage.output, 0),
    cacheRead: usages.reduce((sum, usage) => sum + usage.cacheRead, 0),
    cacheWrite: usages.reduce((sum, usage) => sum + usage.cacheWrite, 0),
    ...(usages.some((usage) => usage.cacheWrite1h !== undefined) ? { cacheWrite1h } : {}),
    ...(usages.some((usage) => usage.reasoning !== undefined) ? { reasoning } : {}),
    totalTokens: usages.reduce((sum, usage) => sum + usage.totalTokens, 0),
    // `totalFromProvider` is not summed: the sum can mix billed and estimated totals, and the
    // total is only ever recorded as Pi-reported, never as billing.
    cost: {
      input: usages.reduce((sum, usage) => sum + usage.cost.input, 0),
      output: usages.reduce((sum, usage) => sum + usage.cost.output, 0),
      cacheRead: usages.reduce((sum, usage) => sum + usage.cost.cacheRead, 0),
      cacheWrite: usages.reduce((sum, usage) => sum + usage.cost.cacheWrite, 0),
      total: usages.reduce((sum, usage) => sum + usage.cost.total, 0),
    },
  })
}
