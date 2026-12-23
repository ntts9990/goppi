import { mkdtemp, realpath, rm } from "node:fs/promises"
import { join } from "node:path"
import { isMissing } from "../../project/private-filesystem.js"
import { CLAUDE_API_KEY_VARIABLE } from "../../runner/claude-agent-runner.js"
import {
  CLAUDE_CODE_MAX_EXECUTABLE_BYTES,
  type ClaudeCodeNativeVersion,
  isClaudeCodeNativeVersion,
  parseClaudeCodeVersionOutput,
} from "../../runner/claude-code-native-versions.js"
import { runNativeProcess } from "../../runtime/native-kernel.js"
import { NativeMaterialError, readNativeExecutable } from "../../runtime/native-material.js"
import {
  NativeRunDirectoryError,
  nativeRunDirectoryBases,
  permitsExecution,
} from "../../runtime/native-run-directory.js"
import { throwIfLocalExecutionCancelled } from "./cancellation.js"
import { LocalCredentialError, normalizeLocalProviderCredential } from "./credentials.js"
import {
  CLAUDE_API_KEY_BINDING,
  type ClaudeAccountRunner,
  ClaudeAccountRunnerSchema,
  type ClaudeApiKeyRunner,
} from "./native-claude-account-contracts.js"

export type {
  ClaudeAccountProfileMaterial,
  ClaudeAccountRunner,
} from "./native-claude-account-contracts.js"
export {
  CLAUDE_ACCOUNT_BINDING,
  CLAUDE_ACCOUNT_RUNNER_PROFILE,
  CLAUDE_API_KEY_BINDING,
  ClaudeAccountProfileMaterialSchema,
  ClaudeAccountRunnerSchema,
  claudeAccountProfileMaterial,
  createClaudeAccountRunner,
} from "./native-claude-account-contracts.js"

export type ClaudeAccountErrorCode =
  | "CLAUDE_LOGIN_UNSUPPORTED"
  | "CLAUDE_API_KEY_MISSING"
  | "CLAUDE_VERSION_UNSUPPORTED"
  | "CLAUDE_VERSION_CHANGED"
  | "CLAUDE_ACCOUNT_PROBE_FAILED"

const CLAUDE_ACCOUNT_REASONS: Readonly<Record<ClaudeAccountErrorCode, string>> = {
  CLAUDE_LOGIN_UNSUPPORTED: "Goppi does not run Claude Code with a claude.ai login yet.",
  CLAUDE_API_KEY_MISSING: "Goppi found no API key for Claude Code.",
  CLAUDE_VERSION_UNSUPPORTED: "Goppi could not read a Claude Code version from this executable.",
  CLAUDE_VERSION_CHANGED: "The Claude Code executable changed after this plan was made.",
  CLAUDE_ACCOUNT_PROBE_FAILED: "The Claude Code version check did not finish.",
}

/**
 * A refusal before any model call. The message is one line for the operator. It holds fixed text
 * and at most the variable name from the plan or a version that matched the version format, never
 * a credential or other CLI output.
 */
export class ClaudeAccountError extends Error {
  readonly name = "ClaudeAccountError"
  constructor(
    readonly code: ClaudeAccountErrorCode,
    message: string = CLAUDE_ACCOUNT_REASONS[code],
  ) {
    super(message)
  }
}

/**
 * Settings of every Claude process. No configuration directory is named, so the CLI keeps its own
 * files in the private HOME of the attempt and cannot find the operator's settings or login.
 */
export const CLAUDE_NATIVE_ENVIRONMENT = claudeNativeEnvironment(process.platform)

export function claudeNativeEnvironment(
  platform: NodeJS.Platform,
): Readonly<Record<string, string>> {
  return Object.freeze({
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_UPDATES: "1",
    ENABLE_CLAUDEAI_MCP_SERVERS: "false",
    // Goppi offers the model no shell. A hook that an administrator set on this computer still runs.
    // On macOS, this setting keeps the API key from that hook. On Linux, the CLI does not start with
    // it unless bubblewrap is installed. Goppi does not set it there, so the hook gets the API key.
    ...(platform === "darwin" ? { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1" } : {}),
    // The CLI would repeat a failed request until the time limit of the case, and Goppi would then
    // count an overloaded provider as a failure of the agent. Pi runs without retries too.
    CLAUDE_CODE_MAX_RETRIES: "0",
    // After a second refusal of the model, the CLI would answer with another model than the plan
    // names, and Goppi would stop the run. Without it, only the refused case has no result.
    CLAUDE_CODE_NO_MODEL_FALLBACK: "1",
  })
}

/** The plan binds the executable's digest, so an update in place is refused before it runs. */
export async function readClaudeAccountExecutable(
  runner: Pick<ClaudeAccountRunner, "cli_version" | "executable">,
): Promise<void> {
  try {
    await readNativeExecutable({ executable: runner.executable }, CLAUDE_CODE_MAX_EXECUTABLE_BYTES)
  } catch (cause) {
    if (isMissing(cause))
      throw new ClaudeAccountError(
        "CLAUDE_VERSION_CHANGED",
        `The Claude Code ${runner.cli_version} executable that this plan names no longer exists.`,
      )
    if (cause instanceof NativeMaterialError && cause.code === "EXECUTABLE_IDENTITY_MISMATCH")
      throw new ClaudeAccountError(
        "CLAUDE_VERSION_CHANGED",
        `The Claude Code executable changed after this plan was made for ${runner.cli_version}.`,
      )
    throw cause
  }
}

/** Runs `--version` only, in a new empty HOME. It gets no credential and starts no model call. */
export async function probeClaudeCodeVersion(
  input: Readonly<{ executable: string; signal?: AbortSignal }>,
): Promise<ClaudeCodeNativeVersion> {
  const observed = parseClaudeCodeVersionOutput(await readVersionOutput(input))
  if (observed === undefined) throw new ClaudeAccountError("CLAUDE_VERSION_UNSUPPORTED")
  if (!isClaudeCodeNativeVersion(observed))
    throw new ClaudeAccountError(
      "CLAUDE_VERSION_UNSUPPORTED",
      `Goppi has not tested Claude Code ${observed}.`,
    )
  return observed
}

async function readVersionOutput(
  input: Readonly<{ executable: string; signal?: AbortSignal }>,
): Promise<string> {
  const home = await makeVersionHome()
  try {
    const result = await runNativeProcess({
      executable: input.executable,
      argv: ["--version"],
      cwd: home,
      environment: {
        ...CLAUDE_NATIVE_ENVIRONMENT,
        HOME: home,
        TMPDIR: home,
        PATH: "/usr/bin:/bin",
      },
      stdin: "",
      limits: {
        // Takes well under a second. A busy computer can start it late, and then it is not a fault.
        workload_timeout_ms: 30_000,
        termination_grace_ms: 1_000,
        stdout_bytes: 64 * 1024,
        stderr_bytes: 64 * 1024,
      },
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
    const output = result.output.stdout.exactText()
    if (
      result.process.kind !== "completed" ||
      result.process.exitCode !== 0 ||
      result.cleanup !== "complete" ||
      result.stdout.truncated ||
      result.stderr.truncated ||
      output === null
    )
      throw new ClaudeAccountError("CLAUDE_ACCOUNT_PROBE_FAILED")
    return output
  } catch {
    throwIfLocalExecutionCancelled(input.signal)
    throw new ClaudeAccountError("CLAUDE_ACCOUNT_PROBE_FAILED")
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

/** A new directory in the first place that can be used, in the order of the run directories. */
async function makeVersionHome(): Promise<string> {
  for (const base of nativeRunDirectoryBases()) {
    let home: string | undefined
    try {
      home = await realpath(await mkdtemp(join(base, "goppi-claude-version-")))
      if (await permitsExecution(home)) return home
    } catch (cause) {
      if (!(cause instanceof Error)) throw cause
    }
    if (home !== undefined) await rm(home, { recursive: true, force: true })
  }
  throw new NativeRunDirectoryError()
}

/** Refuses the login runner that 0.0.5 sealed. Reading its records does not come here. */
export function requireClaudeApiKeyRunner(runner: ClaudeAccountRunner): ClaudeApiKeyRunner {
  if (runner.credential_binding !== CLAUDE_API_KEY_BINDING)
    throw new ClaudeAccountError("CLAUDE_LOGIN_UNSUPPORTED")
  return runner
}

/** Read-only checks of the runner a plan names: how it signs in, its file and its version. */
export async function verifyClaudeAccountPreflight(
  runnerInput: ClaudeAccountRunner,
  signal?: AbortSignal,
): Promise<void> {
  const runner = requireClaudeApiKeyRunner(ClaudeAccountRunnerSchema.parse(runnerInput))
  await readClaudeAccountExecutable(runner)
  const observed = await probeClaudeCodeVersion({
    executable: runner.executable.path,
    ...(signal === undefined ? {} : { signal }),
  })
  // The same file can print another version when it is a launcher that starts an updated CLI.
  if (observed !== runner.cli_version)
    throw new ClaudeAccountError(
      "CLAUDE_VERSION_CHANGED",
      `This plan was made for Claude Code ${runner.cli_version}, but the executable is now ${observed}.`,
    )
}

/**
 * Reads the key under the name the plan declares and returns it under the one name Claude Code
 * reads. The caller keeps it in memory and gives it to the Claude process only.
 */
export async function resolveClaudeApiKey(
  runnerInput: ClaudeAccountRunner,
  resolve: (credentialEnvName: string) => Promise<Readonly<Record<string, string>>>,
): Promise<Readonly<Record<string, string>>> {
  const [name] = requireClaudeApiKeyRunner(runnerInput).credential_environment_names
  let key: string | undefined
  try {
    key = normalizeLocalProviderCredential(await resolve(name), name)[name]
  } catch (cause) {
    if (!(cause instanceof LocalCredentialError && cause.code === "PROVIDER_CREDENTIAL_MISSING"))
      throw cause
  }
  if (key === undefined)
    throw new ClaudeAccountError(
      "CLAUDE_API_KEY_MISSING",
      `The variable ${name} that this plan names has no API key for Claude Code.`,
    )
  return Object.freeze({ [CLAUDE_API_KEY_VARIABLE]: key })
}
