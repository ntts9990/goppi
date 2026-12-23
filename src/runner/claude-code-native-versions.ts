import { z } from "zod"

/**
 * Claude Code versions that Goppi starts a new native run with, oldest first.
 *
 * The rule is a list of tested versions, not a minimum version. Goppi depends on the CLI's tool
 * list, stream events and sign-in report, and a later version can change any of them without notice.
 * A version joins this list only after the real-CLI tests in
 * `docs/CLAUDE_CODE_VERSIONS.md` pass with it. The product code takes the versions from here.
 */
export const CLAUDE_CODE_NATIVE_VERSIONS = [
  "2.1.341",
  "2.1.345",
  "2.1.346",
  "2.1.347",
  "2.1.348",
  "2.1.349",
  "2.1.350",
  "2.1.351",
  "2.1.352",
  "2.1.353",
  "2.1.354",
  "2.1.355",
  "2.1.356",
] as const

export const CLAUDE_CODE_NEWEST_NATIVE_VERSION = "2.1.356" satisfies ClaudeCodeNativeVersion

/**
 * The largest Claude Code executable that Goppi runs. The listed versions are single files of 294 MB
 * to 351 MB (2.1.356 for Linux arm64), and 15 versions added 26 MB. This limit leaves room for
 * that growth and still refuses a file that cannot be Claude Code. Check the file size before a
 * version joins the list.
 */
export const CLAUDE_CODE_MAX_EXECUTABLE_BYTES = 512 * 1024 * 1024

export type ClaudeCodeNativeVersion = (typeof CLAUDE_CODE_NATIVE_VERSIONS)[number]

/** A version a new run may use. */
export const ClaudeCodeNativeVersionSchema = z.enum(CLAUDE_CODE_NATIVE_VERSIONS)

const VERSION_PATTERN = String.raw`(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})`

/** A version a stored record may name, listed or not. Reading a record grants no new run. */
export const ClaudeCodeVersionSchema = z.string().regex(new RegExp(`^${VERSION_PATTERN}$`, "u"))

const VERSION_OUTPUT = new RegExp(`^(${VERSION_PATTERN}) \\(Claude Code\\)\\n$`, "u")

export function claudeCodeVersionOutput(version: string): string {
  return `${version} (Claude Code)\n`
}

/** The version that `claude --version` printed, or `undefined` for any other output. */
export function parseClaudeCodeVersionOutput(output: string): string | undefined {
  return VERSION_OUTPUT.exec(output)?.[1]
}

export function isClaudeCodeNativeVersion(version: string): version is ClaudeCodeNativeVersion {
  return ClaudeCodeNativeVersionSchema.safeParse(version).success
}
