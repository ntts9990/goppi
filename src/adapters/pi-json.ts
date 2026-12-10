import { z } from "zod"

import { type EvalTrace, EvalTraceSchema } from "../contracts/trace.js"
import { fail, PiTraceAdapterError } from "./errors.js"
import { PiLifecycle } from "./lifecycle.js"
import { SessionHeaderSchema } from "./pi-events.js"
import { compareSpans, resourceAttributes } from "./trace-output.js"
import { PiCaptureEnvelopeSchema, PiTraceContextSchema } from "./types.js"

export { PiTraceAdapterError }

export function adaptPiJson(
  contextInput: unknown,
  capturedEventsInput: readonly unknown[],
): EvalTrace {
  const context = PiTraceContextSchema.parse(contextInput)
  const captures = z.array(PiCaptureEnvelopeSchema).min(1).parse(capturedEventsInput)
  const lifecycle = new PiLifecycle(context.run_id)
  let previousTime: bigint | undefined
  let eventStartIndex = 0

  const firstCapture = captures[0]
  if (firstCapture !== undefined && firstCapture.event.type === "session") {
    SessionHeaderSchema.parse(firstCapture.event)
    eventStartIndex = 1
  }
  for (const capture of captures) {
    previousTime = checkTimestamp(capture.observed_at_unix_nano, previousTime)
  }
  for (const capture of captures.slice(eventStartIndex)) {
    if (capture.event.type === "session") {
      fail("session_header", "Pi session header must occur only as the first captured event")
    }
    lifecycle.consume(capture.event, capture.observed_at_unix_nano)
  }
  return EvalTraceSchema.parse({
    schema: "goppi.eval_trace.v1",
    resourceSpans: [
      {
        resource: { attributes: resourceAttributes(context) },
        scopeSpans: [{ spans: [...lifecycle.finish()].sort(compareSpans) }],
      },
    ],
  })
}

function checkTimestamp(current: string, previous: bigint | undefined): bigint {
  const currentTime = BigInt(current)
  if (previous !== undefined && currentTime < previous) {
    fail("event_timestamp", "captured Pi event times must be monotonic")
  }
  return currentTime
}
