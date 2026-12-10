const CONTROL_CHARACTERS = /\p{Cc}/gu

/**
 * Neutralizes a value for safe inclusion in a diagnostic message shown to a human or fed back
 * through a machine envelope. Control characters (Unicode category Cc: C0 controls 0x00-0x1F,
 * DELETE 0x7F, and C1 controls 0x80-0x9F) -- newlines, carriage returns, ANSI escape sequences,
 * etc. -- could otherwise let an attacker-influenced value (a project config name, a path
 * segment) forge extra lines or terminal control codes in a diagnostic that a human trusts.
 * Each is replaced with a literal, printable `\xHH` escape.
 */
export function printableText(value: string): string {
  return value.replaceAll(
    CONTROL_CHARACTERS,
    (character) => `\\x${(character.codePointAt(0) ?? 0).toString(16).padStart(2, "0")}`,
  )
}

/** JSON string for human review that cannot contain terminal controls or bidi formatting. */
export function printableJsonString(value: string): string {
  return printableJson(value)
}

/**
 * JSON text that parses to the same value and cannot contain terminal controls, bidi formatting
 * or line separators: each such character, which JSON text holds only inside a string, is written
 * as its \uXXXX escape.
 */
export function printableJson(value: unknown): string {
  return JSON.stringify(value).replaceAll(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (character) => {
    const codePoint = character.codePointAt(0) ?? 0
    if (codePoint <= 0xffff) return `\\u${codePoint.toString(16).padStart(4, "0")}`
    const pair = codePoint - 0x10000
    const high = 0xd800 + (pair >> 10)
    const low = 0xdc00 + (pair & 0x3ff)
    return `\\u${high.toString(16)}\\u${low.toString(16)}`
  })
}

/**
 * Single-quotes a value for safe inclusion in a POSIX shell command line, so a path with
 * spaces, embedded quotes, or shell metacharacters (`;`, `` ` ``, `$`, ...) can be copy-pasted
 * into a shell without being interpreted. Applies printableText first, so a control character
 * cannot smuggle a second command past the quoting.
 */
export function shellSingleQuote(value: string): string {
  return `'${printableText(value).replaceAll("'", `'\\''`)}'`
}
