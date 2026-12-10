const CYCLE_ERROR_CODES = [
  "APPROVED_EVALSET_INVALID",
  "CYCLE_INPUT_INVALID",
  "MAX_ITERATIONS_EXCEEDED",
  "STALE_CYCLE_INPUT",
  "STAGE_RESULT_INVALID",
  "UNSUPPORTED_STAGE",
] as const

export type CycleErrorCode = (typeof CYCLE_ERROR_CODES)[number]

export class CycleError extends Error {
  readonly code: CycleErrorCode
  readonly context: Readonly<Record<string, string>>

  constructor(
    code: CycleErrorCode,
    context: Readonly<Record<string, string>> = {},
    options?: ErrorOptions,
  ) {
    super(code, options)
    this.name = "CycleError"
    this.code = code
    this.context = context
  }
}
