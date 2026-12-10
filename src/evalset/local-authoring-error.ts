export type LocalEvalsetAuthoringErrorCode =
  | "INSTRUCTION_NUL_UNSUPPORTED"
  | "PARTITION_INCOMPLETE"
  | "PRIVATE_MATERIAL_MISMATCH"
  | "SPLIT_SALT_SUPPLIED"
  | "SPLIT_SALT_RECORD_MISSING"
  | "SPLIT_SALT_RECORD_INVALID"
  | "SPLIT_ASSIGNMENT_MISMATCH"
  | "SPLIT_ASSIGNMENT_UNVERIFIABLE"

export class LocalEvalsetAuthoringError extends Error {
  readonly code: LocalEvalsetAuthoringErrorCode
  /** Spec fields a refusal names, such as the salt a curated spec must not write. */
  readonly fieldPaths: readonly string[] | undefined
  /** The private split salt record a refusal is about. */
  readonly recordPath: string | undefined

  constructor(
    code: LocalEvalsetAuthoringErrorCode,
    details: Readonly<{ fieldPaths?: readonly string[]; recordPath?: string }> = {},
  ) {
    super(code)
    this.name = "LocalEvalsetAuthoringError"
    this.code = code
    this.fieldPaths = details.fieldPaths
    this.recordPath = details.recordPath
  }
}
