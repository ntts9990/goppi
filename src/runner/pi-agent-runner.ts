import {
  Pi13SystemMessageProjection,
  Pi18SystemMessageProjection,
  type PiSystemMessageProjection,
} from "../adapters/pi-events.js"
import type { SelectedModel } from "../contracts/response-model.js"
import {
  AGENT_RUNNER_STREAM_END_REJECTIONS,
  type AgentRunnerAdapter,
  type AgentRunnerCapture,
  type AgentRunnerCaptureController,
  type AgentRunnerOutputRejection,
  type AgentRunnerResult,
  type AgentRunnerUsage,
} from "./agent-runner.js"
import {
  assertPiEventRepresentable,
  capturedSelectedModel,
  completedAssistantReporting,
  completedMessageImages,
  completedResponseModel,
  createPiLiveCaptureController,
  createPiStdoutLines,
  estimateCompletedAssistantUsage,
  firstRejection,
  type PiLiveCaptureController,
  type PiLiveParseResult,
  PiStdoutNotUtf8Error,
  parsePiLiveExecution,
  piLineRejection,
  piStreamEndRejection,
} from "./pi-live.js"

function piCapture(capture: AgentRunnerCapture): ReturnType<PiLiveCaptureController["finish"]> {
  return {
    captures: capture.captures as ReturnType<PiLiveCaptureController["finish"]>["captures"],
    ...(capture.controllerCause === undefined ? {} : { controllerCause: capture.controllerCause }),
    malformed: capture.malformed,
    turnStarts: capture.turnStarts,
  }
}

type PiCaptures = ReturnType<PiLiveCaptureController["finish"]>["captures"]

function normalizedUsage(
  usage: {
    input: number
    output: number
    totalTokens: number
    cacheRead: number
    cacheWrite: number
    cost: { total: number }
  },
  captures: PiCaptures,
): AgentRunnerUsage {
  return {
    inputTokens: usage.input,
    outputTokens: usage.output,
    totalTokens: usage.totalTokens,
    reportedCostUsd: usage.cost.total,
    cacheTokens: { read: usage.cacheRead, write: usage.cacheWrite },
    ...completedAssistantReporting(captures),
  }
}

function normalizedPiResult(parsed: PiLiveParseResult, captures: PiCaptures): AgentRunnerResult {
  if (parsed.disposition === "completed") {
    return {
      disposition: "completed",
      trace: parsed.trace,
      answer: parsed.observation.assistant_output,
      usage: normalizedUsage(parsed.usage, captures),
    }
  }
  if (parsed.disposition === "agent_transport") return parsed
  return {
    disposition: parsed.disposition,
    ...(parsed.outage === undefined ? {} : { providerOutage: parsed.outage }),
  }
}

/** Internal Pi 0.84.4 adapter. It is intentionally selected explicitly, not via a plugin registry. */
export const pi0844AgentRunner: AgentRunnerAdapter = Object.freeze({
  profile: "pi_0_84_4",
  createCaptureController: (input) => {
    const controller = createPiLiveCaptureController(input)
    return {
      onStdoutChunk: controller.onStdoutChunk,
      finish: () => {
        const captured = controller.finish()
        return {
          captures: captured.captures,
          ...(captured.controllerCause === undefined
            ? {}
            : { controllerCause: captured.controllerCause }),
          malformed: captured.malformed,
          ...(captured.rejection === undefined ? {} : { rejection: captured.rejection }),
          turnStarts: captured.turnStarts,
        }
      },
    }
  },
  parse: (input) =>
    normalizedPiResult(
      parsePiLiveExecution({
        context: input.context,
        instruction: input.instruction,
        captures: piCapture(input.capture).captures,
        ...(input.capture.controllerCause === undefined
          ? {}
          : { controllerCause: input.capture.controllerCause }),
        ...(input.answerLimitBytes === undefined
          ? {}
          : { answerLimitBytes: input.answerLimitBytes }),
      }),
      piCapture(input.capture).captures,
    ),
  estimateCompletedUsage: (capture) => {
    const { captures } = piCapture(capture)
    const usage = estimateCompletedAssistantUsage(captures)
    return usage === undefined ? undefined : normalizedUsage(usage, captures)
  },
})

/** Historical Pi 1.3 event parser retained for focused compatibility tests. */
export const pi130AgentRunner: AgentRunnerAdapter = Object.freeze({
  profile: "pi_1_3_0",
  createCaptureController: createPi130CaptureController,
  parse: (input) => {
    if (input.capture.malformed) return { disposition: "malformed" }
    return normalizedPiResult(
      parsePiLiveExecution({
        context: input.context,
        instruction: input.instruction,
        captures: piCapture(input.capture).captures,
        ...(input.capture.controllerCause === undefined
          ? {}
          : { controllerCause: input.capture.controllerCause }),
        ...(input.answerLimitBytes === undefined
          ? {}
          : { answerLimitBytes: input.answerLimitBytes }),
      }),
      piCapture(input.capture).captures,
    )
  },
  estimateCompletedUsage: (capture) => {
    // A killed rollout can leave its last turn open. Completed assistant messages
    // preceding that turn still provide a bounded lower limit for billed usage.
    const { captures } = piCapture(capture)
    const usage = estimateCompletedAssistantUsage(captures)
    return usage === undefined ? undefined : normalizedUsage(usage, captures)
  },
})

/**
 * Selected Pi 1.8.0 adapter; it keeps the validated system-message boundary under a new digest
 * domain. It also reports the other model names and the images, which were checked for this version of
 * Pi only.
 */
export const pi180AgentRunner: AgentRunnerAdapter = Object.freeze({
  profile: "pi_1_8_0",
  createCaptureController: createPi180CaptureController,
  parse: (input) => {
    const parsed = pi130AgentRunner.parse(input)
    return parsed.disposition === "completed"
      ? { ...parsed, usage: withPi180Facts(parsed.usage, input.capture) }
      : parsed
  },
  estimateCompletedUsage: (capture) => {
    const usage = pi130AgentRunner.estimateCompletedUsage(capture)
    return usage === undefined ? undefined : withPi180Facts(usage, capture)
  },
  selectedModel: (capture, plan) => capturedSelectedModel(piCapture(capture).captures, plan),
})

function withPi180Facts(usage: AgentRunnerUsage, capture: AgentRunnerCapture): AgentRunnerUsage {
  const { captures } = piCapture(capture)
  const responseModel = completedResponseModel(captures)
  const images = completedMessageImages(captures)
  return {
    ...usage,
    ...(responseModel === undefined ? {} : { responseModel }),
    ...(images === undefined ? {} : { images }),
  }
}

function createPi130CaptureController(input: {
  readonly maxSteps: number
  readonly abortController: AbortController
}): AgentRunnerCaptureController {
  return createPiCaptureController(input, new Pi13SystemMessageProjection())
}

function createPi180CaptureController(input: {
  readonly maxSteps: number
  readonly abortController: AbortController
  readonly stopOnOtherModel?: SelectedModel
}): AgentRunnerCaptureController {
  return createPiCaptureController(input, new Pi18SystemMessageProjection())
}

function createPiCaptureController(
  input: {
    readonly maxSteps: number
    readonly abortController: AbortController
    readonly stopOnOtherModel?: SelectedModel
  },
  projection: PiSystemMessageProjection,
): AgentRunnerCaptureController {
  const delegate = createPiLiveCaptureController(input)
  let malformed = false
  let rejection: AgentRunnerOutputRejection | undefined

  /** Bytes of the messages that Pi printed. Pi prints a message before the request that sends it. */
  let messageBytes = 0
  let userMessageSeen = false
  let answerSeen = false
  let openNonAssistantMessage = false
  let firstRequestClosed = false
  let nonTextContentSeen = false
  const countMessage = (event: unknown, line: string): void => {
    const { type, message } = event as {
      type?: unknown
      message?: { role?: unknown; content?: unknown }
    }
    if (
      type === "turn_end" ||
      type === "agent_end" ||
      type === "tool_execution_start" ||
      type === "auto_retry_start"
    ) {
      firstRequestClosed = true
      return
    }
    if (type === "message_start") {
      if (message?.role !== "assistant") {
        openNonAssistantMessage = true
        if (message?.content !== undefined && !isTextOnlyMessageContent(message.content))
          nonTextContentSeen = true
      }
      return
    }
    if (type !== "message_end") return
    messageBytes += Buffer.byteLength(line, "utf8")
    if (message?.role === "user") userMessageSeen = true
    if (message?.role === "assistant") answerSeen = true
    else {
      openNonAssistantMessage = false
      if (!isTextOnlyMessageContent(message?.content)) nonTextContentSeen = true
    }
  }

  const reject = (value: AgentRunnerOutputRejection | undefined): void => {
    rejection ??= value
    malformed = true
    input.abortController.abort()
  }
  // The event reader stops at the step budget. The stdout reader still records a cut last line.
  const shouldStopReading = (): boolean =>
    malformed || (input.abortController.signal.aborted && !delegate.stoppedAtStepBudget())

  // Lines the system-message projection does not consume go on to the Pi event reader under the
  // same numbers, so either layer's rejection names the line of stdout it refused.
  const consumeLine = (line: string, observedAtUnixNano: string, lineNumber: number): void => {
    if (line.length === 0 || shouldStopReading()) return
    try {
      const event: unknown = JSON.parse(line)
      // A system-message line the projection consumed is checked here, whole, as the event
      // reader checks every other line.
      if (projection.consume(event)) assertPiEventRepresentable(event)
      else delegate.consumeLine(line, observedAtUnixNano, lineNumber)
      countMessage(event, line)
    } catch (cause) {
      reject(piLineRejection(cause, lineNumber))
    }
  }
  const lines = createPiStdoutLines(consumeLine)
  const notUtf8 = (cause: unknown): void => {
    if (!(cause instanceof PiStdoutNotUtf8Error)) throw cause
    reject({ reason: "not_utf8", line: cause.line })
  }

  return Object.freeze({
    onStdoutChunk: (chunk, observedAtUnixNano) => {
      if (shouldStopReading()) return
      try {
        lines.push(chunk, observedAtUnixNano)
      } catch (cause) {
        notUtf8(cause)
      }
    },
    finish: () => {
      if (!shouldStopReading()) {
        try {
          lines.end()
        } catch (cause) {
          notUtf8(cause)
        }
      }
      if (!shouldStopReading()) {
        try {
          projection.finish()
        } catch (cause) {
          reject(piStreamEndRejection(cause, lines.count()))
        }
      }
      const captured = delegate.finish(lines.count())
      // This reader stops feeding the event reader at a line it refused, which leaves that
      // reader's stream unfinished; only a line the event reader refused itself still counts.
      const inner =
        malformed &&
        captured.rejection !== undefined &&
        AGENT_RUNNER_STREAM_END_REJECTIONS.has(captured.rejection.reason)
          ? undefined
          : captured.rejection
      const first = firstRejection(rejection, inner)
      const streamIntact = !malformed && first?.reason === "stream_unfinished"
      return Object.freeze({
        captures: captured.captures,
        ...(captured.controllerCause === undefined
          ? {}
          : { controllerCause: captured.controllerCause }),
        malformed: malformed || captured.malformed,
        ...(first === undefined ? {} : { rejection: first }),
        turnStarts: captured.turnStarts,
        ...(userMessageSeen &&
        !answerSeen &&
        !openNonAssistantMessage &&
        !firstRequestClosed &&
        !nonTextContentSeen &&
        captured.turnStarts === 1 &&
        captured.controllerCause === undefined &&
        streamIntact
          ? { onlyOpenRequestBytes: messageBytes }
          : {}),
      })
    },
  })
}

/**
 * The byte-count bound rests on every token being at least one byte of text. An image (or any
 * non-text block) can be billed for more tokens than its encoded bytes, so only plain text
 * messages qualify.
 */
function isTextOnlyMessageContent(content: unknown): boolean {
  if (typeof content === "string") return true
  if (!Array.isArray(content)) return false
  return content.every(
    (block) =>
      typeof block === "object" &&
      block !== null &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string",
  )
}
