import { createHash } from "node:crypto"
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import {
  assertClaudeAccountStatus,
  ClaudeAccountRunnerSchema,
  claudeAccountEnvironment,
  createClaudeAccountRunner,
  resolveClaudeAccountDirectory,
  verifyClaudeAccountPreflight,
} from "../../src/application/live-execution/native-claude-account.js"

const roots: string[] = []
afterEach(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.length = 0
})

describe("Claude installed account boundary", () => {
  it("rejects the wrong CLI version before checking an account", async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "goppi-claude-version-")))
    roots.push(directory)
    const path = join(directory, "claude")
    const body = `#!${process.execPath}\nprocess.stdout.write("2.1.340 (Claude Code)\\n")\n`
    await writeFile(path, body, { mode: 0o700 })
    const runner = createClaudeAccountRunner({
      executable: {
        path,
        content_digest: `sha256:${createHash("sha256").update(body).digest("hex")}`,
      },
      model: "claude-sonnet-4-20250514",
      configDirectory: directory,
    })
    await expect(verifyClaudeAccountPreflight(runner)).rejects.toThrow("CLAUDE_VERSION_UNSUPPORTED")
  })
  it("binds executable, model and config directory to a separate runner identity", () => {
    const runner = createClaudeAccountRunner({
      executable: { path: "/bin/claude", content_digest: `sha256:${"a".repeat(64)}` },
      model: "claude-sonnet-4-20250514",
      configDirectory: "/user/.claude",
    })
    expect(runner.profile).toBe("claude_code_2_1_341_native")
    expect(ClaudeAccountRunnerSchema.safeParse({ ...runner, model: "different" }).success).toBe(
      false,
    )
    expect(
      ClaudeAccountRunnerSchema.safeParse({ ...runner, config_directory: "/other/.claude" })
        .success,
    ).toBe(false)
  })
  it("binds an existing directory path without injecting an API key", async () => {
    const directory = await mkdtemp(join(tmpdir(), "goppi-claude-account-"))
    roots.push(directory)
    await writeFile(join(directory, "credentials.json"), "not-a-real-token")
    const resolved = await realpath(directory)
    await expect(resolveClaudeAccountDirectory(directory)).resolves.toBe(resolved)
    expect(claudeAccountEnvironment(resolved)).toMatchObject({ CLAUDE_CONFIG_DIR: resolved })
    expect(Object.keys(claudeAccountEnvironment(resolved))).not.toContain("ANTHROPIC_API_KEY")
    await expect(
      resolveClaudeAccountDirectory(join(directory, "credentials.json")),
    ).rejects.toThrow("CLAUDE_ACCOUNT_DIRECTORY_INVALID")
    await expect(resolveClaudeAccountDirectory("relative/.claude")).rejects.toThrow(
      "CLAUDE_ACCOUNT_DIRECTORY_INVALID",
    )
  })

  it("accepts only a successful Claude account status", () => {
    expect(() =>
      assertClaudeAccountStatus(
        '{"loggedIn":true,"authMethod":"claude.ai","configDirectory":"/user/.claude","email":"private"}',
        0,
        "/user/.claude",
      ),
    ).not.toThrow()
    for (const value of [
      '{"loggedIn":true,"authMethod":"api_key","configDirectory":"/user/.claude"}',
      '{"loggedIn":false,"authMethod":"claude.ai","configDirectory":"/user/.claude"}',
      '{"loggedIn":true,"authMethod":"claude.ai","configDirectory":"/other/.claude"}',
      "not json",
    ]) {
      expect(() => assertClaudeAccountStatus(value, 0, "/user/.claude")).toThrow(
        "CLAUDE_ACCOUNT_NOT_SIGNED_IN",
      )
    }
    expect(() =>
      assertClaudeAccountStatus(
        '{"loggedIn":true,"authMethod":"claude.ai","configDirectory":"/user/.claude"}',
        1,
        "/user/.claude",
      ),
    ).toThrow("CLAUDE_ACCOUNT_NOT_SIGNED_IN")
  })
})
