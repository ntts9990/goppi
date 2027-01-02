const PROJECT_ERROR_CODES = [
  "ATOMIC_WRITE_FAILED",
  "ATOMIC_WRITE_INTERRUPTED",
  "DIGEST_INVALID",
  "AUTHENTICATED_ARTIFACT_INVALID",
  "INTEGRITY_KEY_INVALID",
  "IMMUTABLE_CONFLICT",
  // A lookup did not find a path that is there when the lookup ends: a folder above it moved away
  // and back meanwhile, or another process has just made it. The caller may look again.
  "LOOKUP_PATH_CHANGED",
  "PATH_INVALID",
  "PATH_SYMLINK_REJECTED",
  "PROJECT_CONFIG_INVALID",
  // A bounded scan stopped before it could finish. The path is not known to be unsafe and
  // nothing was written; the caller may run the same operation again.
  "PUBLICATION_SCAN_BUDGET_EXHAUSTED",
  "RUN_ALREADY_RESERVED",
] as const

export type ProjectErrorCode = (typeof PROJECT_ERROR_CODES)[number]

/** The codes whose operation the caller may run again unchanged, as each one's note says. */
const RETRYABLE_PROJECT_ERROR_CODES: ReadonlySet<ProjectErrorCode> = new Set([
  "LOOKUP_PATH_CHANGED",
  "PUBLICATION_SCAN_BUDGET_EXHAUSTED",
])

export class ProjectError extends Error {
  readonly code: ProjectErrorCode
  readonly context: Readonly<Record<string, string>>

  constructor(
    code: ProjectErrorCode,
    context: Readonly<Record<string, string>>,
    options?: ErrorOptions,
  ) {
    super(code, options)
    this.name = "ProjectError"
    this.code = code
    this.context = context
  }
}

/**
 * Whether a failed storage operation may succeed when the caller runs it again: a ProjectError
 * whose code says so, an I/O failure (a Node system error naming its `syscall`), or a failed write
 * whose cause is either. Bytes or a path that fail verification are a verdict no retry repairs.
 */
export function storageFailureMayClear(cause: unknown): boolean {
  if (cause instanceof ProjectError)
    return (
      RETRYABLE_PROJECT_ERROR_CODES.has(cause.code) ||
      (cause.code === "ATOMIC_WRITE_FAILED" && storageFailureMayClear(cause.cause))
    )
  return (
    typeof cause === "object" && cause !== null && typeof Reflect.get(cause, "syscall") === "string"
  )
}
