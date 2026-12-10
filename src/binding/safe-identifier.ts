const SAFE_IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9._:/+-]{0,127}$/
const SECRET_NAMED_IDENTIFIER = /(?:api[_-]?key|token|secret|password|credential|private[_-]?key)/iu
const SECRET_VALUE_PREFIX = /^(?:sk|ghp|github_pat|npm|xox)[_-]/iu

/** Whether a string starts like a well-known secret token's value, so no trace keeps it. */
export function isSecretShapedValue(value: string): boolean {
  return SECRET_VALUE_PREFIX.test(value)
}

/** Allowlisted metadata identifier shared by trace capture and its privacy projection. */
export function normalizeSafeIdentifier(value: string): string {
  return SAFE_IDENTIFIER.test(value) &&
    !SECRET_NAMED_IDENTIFIER.test(value) &&
    !isSecretShapedValue(value)
    ? value
    : "redacted"
}
