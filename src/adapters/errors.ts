const ADAPTER_ERROR_CODES = [
  "agent_lifecycle",
  "assistant_lifecycle",
  "empty_trace",
  "event_shape",
  "event_timestamp",
  "message_lifecycle",
  "session_header",
  "tool_lifecycle",
  "turn_lifecycle",
] as const

type AdapterErrorCode = (typeof ADAPTER_ERROR_CODES)[number]

export class PiTraceAdapterError extends Error {
  readonly code: AdapterErrorCode
  /** For `event_shape`, the event field refused, by the name goppi's schema gives it. */
  readonly field: string | undefined

  constructor(code: AdapterErrorCode, message: string, field?: string) {
    super(message)
    this.name = "PiTraceAdapterError"
    this.code = code
    this.field = field
  }
}

export function fail(code: AdapterErrorCode, message: string, field?: string): never {
  throw new PiTraceAdapterError(code, message, field)
}
