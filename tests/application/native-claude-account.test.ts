import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

import {
  ClaudeAccountRunnerSchema,
  createClaudeAccountRunner,
  resolveClaudeApiKey,
  verifyClaudeAccountPreflight,
} from "../../src/application/live-execution/native-claude-account.js"
import {
  CLAUDE_CODE_NATIVE_VERSIONS,
  type ClaudeCodeNativeVersion,
  isClaudeCodeNativeVersion,
} from "../../src/runner/claude-code-native-versions.js"
import {
  claudeLoginRunner,
  FAKE_CLAUDE_KEY,
  FAKE_CLAUDE_KEY_VARIABLE,
  setFakeClaudeBehavior,
  writeFakeClaudeAccount,
} from "./fixtures/fake-claude-account.js"

const place = vi.hoisted(() => ({ bases: undefined as readonly string[] | undefined }))
vi.mock("../../src/runtime/native-run-directory.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/runtime/native-run-directory.js")>()
  return {
    ...actual,
    nativeRunDirectoryBases: () => place.bases ?? actual.nativeRunDirectoryBases(),
  }
})

const roots: string[] = []
afterEach(async () => {
  place.bases = undefined
  vi.unstubAllEnvs()
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.length = 0
})

describe("Claude installed account boundary", () => {
  async function account(cliVersion: ClaudeCodeNativeVersion) {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "goppi-claude-version-")))
    roots.push(directory)
    const executable = await writeFakeClaudeAccount(directory)
    const runner = createClaudeAccountRunner({
      executable,
      cliVersion,
      model: "claude-sonnet-4-20250514",
      credentialEnvName: FAKE_CLAUDE_KEY_VARIABLE,
    })
    return { directory, runner }
  }

  it("accepts every listed version when the executable still has it", async () => {
    for (const version of CLAUDE_CODE_NATIVE_VERSIONS) {
      const { directory, runner } = await account(version)
      await setFakeClaudeBehavior(directory, { version })
      await expect(verifyClaudeAccountPreflight(runner)).resolves.toBeUndefined()
    }
  }, 60_000)

  it("reads the version in the next place when TMPDIR cannot be used", async () => {
    const { directory, runner } = await account("2.1.341")
    vi.stubEnv("TMPDIR", join(directory, "missing"))
    await expect(verifyClaudeAccountPreflight(runner)).resolves.toBeUndefined()
  })

  it("says that no place can be used, not that the executable has a fault", async () => {
    const { directory, runner } = await account("2.1.341")
    const missing = join(directory, "missing")
    vi.stubEnv("TMPDIR", missing)
    place.bases = [missing, join(directory, "gone")]
    await expect(verifyClaudeAccountPreflight(runner)).rejects.toMatchObject({
      code: "RUN_DIRECTORY_UNAVAILABLE",
    })
  })

  it("reports a cancelled version check as cancelled, not as a fault of the executable", async () => {
    const { runner } = await account("2.1.341")
    await expect(verifyClaudeAccountPreflight(runner, AbortSignal.abort())).rejects.toMatchObject({
      code: "LOCAL_EXECUTION_CANCELLED",
    })
  })

  it.each([
    ["2.1.340", "Goppi has not tested Claude Code 2.1.340."],
    ["2.1.999", "Goppi has not tested Claude Code 2.1.999."],
    ["2.1.341-beta", "Goppi could not read a Claude Code version from this executable."],
    ["v2.1.341", "Goppi could not read a Claude Code version from this executable."],
  ])("rejects the wrong CLI version %s", async (version, message) => {
    const { directory, runner } = await account("2.1.341")
    await setFakeClaudeBehavior(directory, { version })
    await expect(verifyClaudeAccountPreflight(runner)).rejects.toMatchObject({
      code: "CLAUDE_VERSION_UNSUPPORTED",
      message,
    })
  })

  it("refuses a listed version that is not the one the plan names", async () => {
    const { directory, runner } = await account("2.1.341")
    await setFakeClaudeBehavior(directory, { version: "2.1.354" })
    await expect(verifyClaudeAccountPreflight(runner)).rejects.toMatchObject({
      code: "CLAUDE_VERSION_CHANGED",
      message: "This plan was made for Claude Code 2.1.341, but the executable is now 2.1.354.",
    })
  })

  it("refuses an executable that changed in place or is gone before it runs", async () => {
    const { runner } = await account("2.1.341")
    const original = await readFile(runner.executable.path, "utf8")
    await writeFile(runner.executable.path, `${original}// updated\n`)
    await expect(verifyClaudeAccountPreflight(runner)).rejects.toMatchObject({
      code: "CLAUDE_VERSION_CHANGED",
      message: "The Claude Code executable changed after this plan was made for 2.1.341.",
    })
    await rm(runner.executable.path)
    await expect(verifyClaudeAccountPreflight(runner)).rejects.toMatchObject({
      code: "CLAUDE_VERSION_CHANGED",
      message: "The Claude Code 2.1.341 executable that this plan names no longer exists.",
    })
  })

  it("reads a runner that names an unlisted version, but starts no run with it", () => {
    const runner = createClaudeAccountRunner({
      executable: { path: "/bin/claude", content_digest: `sha256:${"a".repeat(64)}` },
      // Stands for a record that a later Goppi, with a longer list, wrote.
      cliVersion: "2.1.999" as ClaudeCodeNativeVersion,
      model: "claude-sonnet-4-20250514",
      credentialEnvName: FAKE_CLAUDE_KEY_VARIABLE,
    })
    expect(ClaudeAccountRunnerSchema.parse(runner).cli_version).toBe("2.1.999")
    expect(isClaudeCodeNativeVersion(runner.cli_version)).toBe(false)
  })

  it("binds executable, model and key variable to a separate runner identity", () => {
    const runner = createClaudeAccountRunner({
      executable: { path: "/bin/claude", content_digest: `sha256:${"a".repeat(64)}` },
      cliVersion: "2.1.341",
      model: "claude-sonnet-4-20250514",
      credentialEnvName: FAKE_CLAUDE_KEY_VARIABLE,
    })
    expect(runner.profile).toBe("claude_code_2_1_341_native")
    expect(ClaudeAccountRunnerSchema.safeParse({ ...runner, model: "different" }).success).toBe(
      false,
    )
    expect(
      ClaudeAccountRunnerSchema.safeParse({
        ...runner,
        credential_environment_names: ["ANTHROPIC_API_KEY"],
      }).success,
    ).toBe(false)
  })
  it("gives the key only under the name Claude Code reads", async () => {
    const { runner } = await account("2.1.341")
    const names: string[] = []
    const resolve = (key: string) => async (name: string) => {
      names.push(name)
      return { [name]: key }
    }
    await expect(resolveClaudeApiKey(runner, resolve(FAKE_CLAUDE_KEY))).resolves.toEqual({
      ANTHROPIC_API_KEY: FAKE_CLAUDE_KEY,
    })
    expect(names).toEqual([FAKE_CLAUDE_KEY_VARIABLE])
    await expect(resolveClaudeApiKey(runner, async () => ({}))).rejects.toMatchObject({
      code: "CLAUDE_API_KEY_MISSING",
      message: `The variable ${FAKE_CLAUDE_KEY_VARIABLE} that this plan names has no API key for Claude Code.`,
    })
    await expect(resolveClaudeApiKey(runner, resolve("  "))).rejects.toMatchObject({
      code: "CLAUDE_API_KEY_MISSING",
    })
    // The output scan cannot find a short value, so the shared rule for provider keys refuses it.
    await expect(resolveClaudeApiKey(runner, resolve("short"))).rejects.toMatchObject({
      code: "PROVIDER_CREDENTIAL_TOO_SHORT",
    })
  })

  it("reads the login runner that 0.0.5 sealed, but starts no run with it", async () => {
    const { directory, runner } = await account("2.1.341")
    const login = ClaudeAccountRunnerSchema.parse(claudeLoginRunner(runner.executable, directory))
    expect(login.credential_binding).toBe("installed_claude_login_v1")
    const refusal = {
      code: "CLAUDE_LOGIN_UNSUPPORTED",
      message: "Goppi does not run Claude Code with a claude.ai login yet.",
    }
    await expect(verifyClaudeAccountPreflight(login)).rejects.toMatchObject(refusal)
    await expect(resolveClaudeApiKey(login, async () => ({}))).rejects.toMatchObject(refusal)
  })
})
