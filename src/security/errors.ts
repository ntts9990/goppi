export type SecurityErrorCode =
  | "INVALID_EXECUTION_EXPIRY"
  | "EXECUTION_TARGET_UNSTABLE"
  | "PATH_ESCAPE"
  | "PATH_TRAVERSAL"
  | "PROTECTED_PATH_ACCESS"
  | "SYMLINK_ESCAPE"
  | "UNTRUSTED_FIXTURE_EXECUTABLE"
  | "UNTRUSTED_FIXTURE_ROOT"

export class SecurityError extends Error {
  readonly name = "SecurityError"

  constructor(
    readonly code: SecurityErrorCode,
    readonly path: string,
  ) {
    super(`${code}: ${path}`)
  }
}
