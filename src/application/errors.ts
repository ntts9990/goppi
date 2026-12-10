const APPLICATION_ERROR_CODES = [
  "CLI_USAGE_INVALID",
  "EVALSET_SOURCE_PROJECT_OVERLAP",
  "INIT_TARGET_INVALID",
  "NODE_VERSION_UNSUPPORTED",
  "PROJECT_CONFIG_INVALID",
  "PROJECT_CONFIG_MISSING",
  "PROJECT_CONFIG_TOO_LARGE",
] as const

export type ApplicationErrorCode = (typeof APPLICATION_ERROR_CODES)[number]

export class ApplicationError extends Error {
  readonly code: ApplicationErrorCode
  readonly context: Readonly<Record<string, string>>

  constructor(
    code: ApplicationErrorCode,
    context: Readonly<Record<string, string>> = {},
    options?: ErrorOptions,
  ) {
    super(code, options)
    this.name = "ApplicationError"
    this.code = code
    this.context = context
  }
}
