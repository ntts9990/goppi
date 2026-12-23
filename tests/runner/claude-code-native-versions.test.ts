import { readFile } from "node:fs/promises"
import { describe, expect, it } from "vitest"

import {
  CLAUDE_CODE_NATIVE_VERSIONS,
  CLAUDE_CODE_NEWEST_NATIVE_VERSION,
} from "../../src/runner/claude-code-native-versions.js"

const document = (path: string) => readFile(new URL(`../../${path}`, import.meta.url), "utf8")

describe("Claude Code versions in the documents", () => {
  it("lists every accepted version, oldest first, in the support matrix", async () => {
    expect(CLAUDE_CODE_NATIVE_VERSIONS.at(-1)).toBe(CLAUDE_CODE_NEWEST_NATIVE_VERSION)
    expect(await document("docs/SUPPORT_MATRIX.md")).toContain(
      `\n${CLAUDE_CODE_NATIVE_VERSIONS.join(", ")}\n`,
    )
  })

  it.each([
    [
      "README.md",
      `\`${CLAUDE_CODE_NATIVE_VERSIONS[0]}\` to \`${CLAUDE_CODE_NEWEST_NATIVE_VERSION}\``,
    ],
    [
      "README.ko.md",
      `\`${CLAUDE_CODE_NATIVE_VERSIONS[0]}\`~\`${CLAUDE_CODE_NEWEST_NATIVE_VERSION}\``,
    ],
    [
      "docs/BASELINE_DISCOVERY.md",
      `@anthropic-ai/claude-code@${CLAUDE_CODE_NEWEST_NATIVE_VERSION}\n`,
    ],
  ])("names the current versions in %s", async (path, text) => {
    expect(await document(path)).toContain(text)
  })
})
