import {
  Pi13SystemMessageProjection,
  Pi15SystemMessageProjection,
  type PiSystemMessageProjection,
} from "../adapters/pi-events.js"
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

function normalizedUsage(usage: {
  input: number
  output: number
  totalTokens: number
  cacheRead: number
  cacheWrite: number
  cost: { total: number }
}): AgentRunnerUsage {
  return {
    inputTokens: usage.input,
    outputTokens: usage.output,
    totalTokens: usage.totalTokens,
    reportedCostUsd: usage.cost.total,
    cacheTokens: { read: usage.cacheRead, write: usage.cacheWrite },
  }
}

function normalizedPiResult(parsed: PiLiveParseResult): AgentRunnerResult {
  if (parsed.disposition === "completed") {
    return {
      disposition: "completed",
      trace: parsed.trace,
      answer: parsed.observation.assistant_output,
      usage: normalizedUsage(parsed.usage),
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
    ),
  estimateCompletedUsage: (capture) => {
    const usage = estimateCompletedAssistantUsage(piCapture(capture).captures)
    return usage === undefined ? undefined : normalizedUsage(usage)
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
    )
  },
  estimateCompletedUsage: (capture) => {
    // A killed rollout can leave its last turn open. Completed assistant messages
    // preceding that turn still provide a bounded lower limit for billed usage.
    const usage = estimateCompletedAssistantUsage(piCapture(capture).captures)
    return usage === undefined ? undefined : normalizedUsage(usage)
  },
})

/** Selected Pi 1.5.0 adapter; it keeps the validated system-message boundary under a new digest domain. */
export const pi150AgentRunner: AgentRunnerAdapter = Object.freeze({
  ...pi130AgentRunner,
  profile: "pi_1_5_0",
  createCaptureController: createPi150CaptureController,
})

function createPi130CaptureController(input: {
  readonly maxSteps: number
  readonly abortController: AbortController
}): AgentRunnerCaptureController {
  return createPiCaptureController(input, new Pi13SystemMessageProjection())
}

function createPi150CaptureController(input: {
  readonly maxSteps: number
  readonly abortController: AbortController
}): AgentRunnerCaptureController {
  return createPiCaptureController(input, new Pi15SystemMessageProjection())
}

function createPiCaptureController(
  input: { readonly maxSteps: number; readonly abortController: AbortController },
  projection: PiSystemMessageProjection,
): AgentRunnerCaptureController {
  const delegate = createPiLiveCaptureController(input)
  let malformed = false
  let rejection: AgentRunnerOutputRejection | undefined

  const reject = (value: AgentRunnerOutputRejection | undefined): void => {
    rejection ??= value
    malformed = true
    input.abortController.abort()
  }
  // Lines the system-message projection does not consume go on to the Pi event reader under the
  // same numbers, so either layer's rejection names the line of stdout it refused.
  const consumeLine = (line: string, observedAtUnixNano: string, lineNumber: number): void => {
    if (line.length === 0 || malformed) return
    try {
      const event: unknown = JSON.parse(line)
      // A system-message line the projection consumed is checked here, whole, as the event
      // reader checks every other line.
      if (projection.consume(event)) assertPiEventRepresentable(event)
      else delegate.consumeLine(line, observedAtUnixNano, lineNumber)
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
      if (malformed) return
      try {
        lines.push(chunk, observedAtUnixNano)
      } catch (cause) {
        notUtf8(cause)
      }
    },
    finish: () => {
      if (!malformed) {
        try {
          lines.end()
        } catch (cause) {
          notUtf8(cause)
        }
      }
      if (!malformed) {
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
      return Object.freeze({
        captures: captured.captures,
        ...(captured.controllerCause === undefined
          ? {}
          : { controllerCause: captured.controllerCause }),
        malformed: malformed || captured.malformed,
        ...(first === undefined ? {} : { rejection: first }),
        turnStarts: captured.turnStarts,
      })
    },
  })
}
