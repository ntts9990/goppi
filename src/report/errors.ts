export const REPORT_ERROR_CODES = [
  "REPORT_INPUT_INVALID",
  "REPORT_DIGEST_INVALID",
  "REPORT_SENSITIVE_CONTENT",
] as const

export type ReportErrorCode = (typeof REPORT_ERROR_CODES)[number]

export class ReportError extends Error {
  constructor(
    readonly code: ReportErrorCode,
    readonly context: Readonly<Record<string, string>> = {},
    options?: ErrorOptions,
  ) {
    super(code, options)
    this.name = "ReportError"
  }
}
