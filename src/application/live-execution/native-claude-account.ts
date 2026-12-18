import { lstat, realpath } from "node:fs/promises"
import { isAbsolute } from "node:path"
import { z } from "zod"
import { runNativeProcess } from "../../runtime/native-kernel.js"
import { readNativeExecutable } from "../../runtime/native-material.js"
import {
  CLAUDE_ACCOUNT_CLI_VERSION,
  type ClaudeAccountRunner,
  ClaudeAccountRunnerSchema,
} from "./native-claude-account-contracts.js"

export type {
  ClaudeAccountProfileMaterial,
  ClaudeAccountRunner,
} from "./native-claude-account-contracts.js"
export {
  CLAUDE_ACCOUNT_BINDING,
  CLAUDE_ACCOUNT_CLI_VERSION,
  CLAUDE_ACCOUNT_RUNNER_PROFILE,
  ClaudeAccountProfileMaterialSchema,
  ClaudeAccountRunnerSchema,
  claudeAccountProfileMaterial,
  createClaudeAccountRunner,
} from "./native-claude-account-contracts.js"

const AuthStatusSchema = z
  .object({
    loggedIn: z.literal(true),
    authMethod: z.literal("claude.ai"),
    configDirectory: z.string().refine(isAbsolute),
  })
  .passthrough()

export class ClaudeAccountError extends Error {
  readonly name = "ClaudeAccountError"
  constructor(
    readonly code:
      | "CLAUDE_ACCOUNT_DIRECTORY_INVALID"
      | "CLAUDE_ACCOUNT_NOT_SIGNED_IN"
      | "CLAUDE_VERSION_UNSUPPORTED"
      | "CLAUDE_ACCOUNT_PROBE_FAILED",
  ) {
    super(code)
  }
}

export async function resolveClaudeAccountDirectory(path: string): Promise<string> {
  if (!isAbsolute(path) || path.includes("\0"))
    throw new ClaudeAccountError("CLAUDE_ACCOUNT_DIRECTORY_INVALID")
  try {
    const resolved = await realpath(path)
    if (!(await lstat(resolved)).isDirectory())
      throw new ClaudeAccountError("CLAUDE_ACCOUNT_DIRECTORY_INVALID")
    return resolved
  } catch {
    throw new ClaudeAccountError("CLAUDE_ACCOUNT_DIRECTORY_INVALID")
  }
}

export function assertClaudeAccountStatus(
  status: string,
  exitCode: number,
  configDirectory: string,
): void {
  if (exitCode !== 0) throw new ClaudeAccountError("CLAUDE_ACCOUNT_NOT_SIGNED_IN")
  let parsed: unknown
  try {
    parsed = JSON.parse(status)
  } catch {
    throw new ClaudeAccountError("CLAUDE_ACCOUNT_NOT_SIGNED_IN")
  }
  const result = AuthStatusSchema.safeParse(parsed)
  if (!result.success || result.data.configDirectory !== configDirectory)
    throw new ClaudeAccountError("CLAUDE_ACCOUNT_NOT_SIGNED_IN")
}

export function claudeAccountEnvironment(
  configDirectory: string,
): Readonly<Record<string, string>> {
  if (!isAbsolute(configDirectory) || configDirectory.includes("\0"))
    throw new ClaudeAccountError("CLAUDE_ACCOUNT_DIRECTORY_INVALID")
  return Object.freeze({
    CLAUDE_CONFIG_DIR: configDirectory,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_UPDATES: "1",
    ENABLE_CLAUDEAI_MCP_SERVERS: "false",
  })
}

/** Read-only CLI probes. Output stays in memory and no credential value is returned. */
export async function verifyClaudeAccountPreflight(
  runnerInput: ClaudeAccountRunner,
  signal?: AbortSignal,
): Promise<void> {
  const runner = ClaudeAccountRunnerSchema.parse(runnerInput)
  await readNativeExecutable({ executable: runner.executable })
  if ((await resolveClaudeAccountDirectory(runner.config_directory)) !== runner.config_directory)
    throw new ClaudeAccountError("CLAUDE_ACCOUNT_DIRECTORY_INVALID")
  const environment = {
    ...claudeAccountEnvironment(runner.config_directory),
    HOME: runner.config_directory,
    PATH: "/usr/bin:/bin",
  }
  const probe = async (argv: readonly string[]): Promise<string> => {
    try {
      const result = await runNativeProcess({
        executable: runner.executable.path,
        argv,
        cwd: runner.config_directory,
        environment,
        stdin: "",
        limits: {
          workload_timeout_ms: 10_000,
          termination_grace_ms: 1_000,
          stdout_bytes: 64 * 1024,
          stderr_bytes: 64 * 1024,
        },
        ...(signal === undefined ? {} : { signal }),
      })
      if (
        result.process.kind !== "completed" ||
        result.process.exitCode !== 0 ||
        result.cleanup !== "complete" ||
        result.stdout.truncated ||
        result.stderr.truncated
      )
        throw new ClaudeAccountError("CLAUDE_ACCOUNT_PROBE_FAILED")
      const output = result.output.stdout.exactText()
      if (output === null) throw new ClaudeAccountError("CLAUDE_ACCOUNT_PROBE_FAILED")
      return output
    } catch {
      throw new ClaudeAccountError("CLAUDE_ACCOUNT_PROBE_FAILED")
    }
  }
  if ((await probe(["--bare", "--version"])) !== `${CLAUDE_ACCOUNT_CLI_VERSION} (Claude Code)\n`)
    throw new ClaudeAccountError("CLAUDE_VERSION_UNSUPPORTED")
  assertClaudeAccountStatus(await probe(["auth", "status"]), 0, runner.config_directory)
}
