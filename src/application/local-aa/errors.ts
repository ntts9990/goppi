const LOCAL_AA_ERROR_CODES = [
  "LOCAL_AA_BUSY",
  "LOCAL_AA_COMMITTED_RESULT_INVALID",
  "LOCAL_AA_ENROLLMENT_INCOMPLETE",
  "LOCAL_AA_FINALIZATION_INCOMPLETE",
  "LOCAL_AA_HISTORY_INVALID",
  "LOCAL_AA_IDENTITY_CONFLICT",
  "LOCAL_AA_INPUT_INVALID",
  "LOCAL_AA_ARTIFACT_INVALID",
  "LOCAL_AA_STORAGE_FAILED",
  "LOCAL_AA_OWNER_EXHAUSTED",
  "LOCAL_AA_RUNNER_PROGRAM_CHANGED",
] as const

export type LocalAaErrorCode = (typeof LOCAL_AA_ERROR_CODES)[number]

export class LocalAaError extends Error {
  readonly name = "LocalAaError"

  constructor(
    readonly code: LocalAaErrorCode,
    readonly context: Readonly<Record<string, string>> = {},
    options?: ErrorOptions,
  ) {
    super(code, options)
  }
}
