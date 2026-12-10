export type LegacyTerminalClosureErrorCode =
  | "LEGACY_TERMINAL_CLOSURE_INCOMPLETE"
  | "LEGACY_TERMINAL_CLOSURE_INVALID"
  | "LEGACY_TERMINAL_CLOSURE_LIMIT_EXCEEDED"
  | "LEGACY_TERMINAL_CLOSURE_NOT_TERMINAL"
  | "LEGACY_TERMINAL_CLOSURE_ROOT_CONFLICT"
  | "LEGACY_TERMINAL_CLOSURE_WRITERS_NOT_QUIESCED"

export class LegacyTerminalClosureError extends Error {
  readonly name = "LegacyTerminalClosureError"
  constructor(readonly code: LegacyTerminalClosureErrorCode) {
    super(code)
  }
}
