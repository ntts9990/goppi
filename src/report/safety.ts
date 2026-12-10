import { ReportError } from "./errors.js"

const SENSITIVE_PATTERNS = [
  /\b(?:npm|gh[pousr]|github_pat|sk)[_-][A-Za-z0-9_-]{16,}\b/i,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\b(?:authorization|api[_ -]?key|access[_ -]?token|secret|password)\s*[:=]/i,
  /(?:BEGIN|END)\s+(?:SYSTEM|DEVELOPER|USER)?\s*PROMPT/i,
] as const

export function assertSafeReportInput(value: unknown): void {
  visit(value, "$")
}

function visit(value: unknown, path: string): void {
  if (typeof value === "string") {
    if (SENSITIVE_PATTERNS.some((pattern) => pattern.test(value))) {
      throw new ReportError("REPORT_SENSITIVE_CONTENT", { path })
    }
    return
  }
  if (Array.isArray(value)) {
    for (const [index, entry] of value.entries()) {
      visit(entry, `${path}[${index}]`)
    }
    return
  }
  if (value !== null && typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) {
      visit(entry, `${path}.${key}`)
    }
  }
}
