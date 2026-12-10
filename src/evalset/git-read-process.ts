import { execFileSync } from "node:child_process"
import { performance } from "node:perf_hooks"

import { findTrustedGitExecutable, readOnlyGitEnvironment } from "./git-executable.js"

const DEFAULT_GIT_MAX_BUFFER_BYTES = 16 * 1024 * 1024
const DEFAULT_GIT_READ_TIMEOUT_MILLISECONDS = 15_000
const DEFAULT_INVENTORY_TIMEOUT_MILLISECONDS = 60_000
const INVENTORY_OUTPUT_BUDGET_BYTES = 64 * 1024 * 1024
const READ_ONLY_GIT_PREFIX = [
  "--no-replace-objects",
  "--no-lazy-fetch",
  "--no-optional-locks",
  "--no-pager",
] as const

export const GitHistoryImportErrorCode = {
  object_read_failed: "GIT_OBJECT_READ_FAILED",
  resource_limit: "GIT_RESOURCE_LIMIT_EXCEEDED",
} as const
export type GitHistoryImportErrorCode =
  (typeof GitHistoryImportErrorCode)[keyof typeof GitHistoryImportErrorCode]

export class GitHistoryImportError extends Error {
  readonly code: GitHistoryImportErrorCode
  readonly command: readonly string[]

  constructor(code: GitHistoryImportErrorCode, command: readonly string[]) {
    super(code)
    this.name = "GitHistoryImportError"
    this.code = code
    this.command = command
  }
}

export type ReadOnlyGitOptions = Readonly<{
  readonly gitExecutable?: string
  readonly timeoutMilliseconds?: number
  readonly totalTimeoutMilliseconds?: number
}>

type SharedInventoryOutputBudget = {
  readonly limitBytes: number
  consumedBytes: number
}

export type InventoryGitReadSession = Readonly<{
  readonly kind: "goppi.inventory_git_read_session.v1"
  readonly gitExecutable: string
  readonly timeoutMilliseconds: number
  readonly deadlineMonotonicMilliseconds: number
  readonly sharedInventoryOutputBudget: SharedInventoryOutputBudget
}>

export type GitReadContext = ReadOnlyGitOptions | InventoryGitReadSession

export function createInventoryGitReadSession(
  options: ReadOnlyGitOptions = {},
): InventoryGitReadSession {
  return {
    kind: "goppi.inventory_git_read_session.v1",
    gitExecutable: resolveGitExecutable(options),
    timeoutMilliseconds: resolveTimeoutMilliseconds(options),
    deadlineMonotonicMilliseconds: performance.now() + resolveInventoryTimeoutMilliseconds(options),
    sharedInventoryOutputBudget: {
      limitBytes: INVENTORY_OUTPUT_BUDGET_BYTES,
      consumedBytes: 0,
    },
  }
}

export function executeReadOnlyGitProcess(
  repositoryPath: string,
  arguments_: readonly string[],
  context: GitReadContext,
): string {
  const output = executeReadOnlyGitBufferProcess(repositoryPath, arguments_, context)
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(output)
  } catch {
    throw new GitHistoryImportError(GitHistoryImportErrorCode.object_read_failed, arguments_)
  }
}

export function executeReadOnlyGitBufferProcess(
  repositoryPath: string,
  arguments_: readonly string[],
  context: GitReadContext,
): Buffer {
  const configuration = resolveProcessConfiguration(context)
  const command = [...READ_ONLY_GIT_PREFIX, "-C", repositoryPath, ...arguments_]
  try {
    const output = execFileSync(configuration.gitExecutable, command, {
      env: readOnlyGitEnvironment(),
      killSignal: "SIGKILL",
      maxBuffer: configuration.maxBufferBytes,
      timeout: configuration.timeoutMilliseconds,
    })
    consumeOutputBudget(configuration.session, output.byteLength, arguments_)
    enforceInventoryDeadline(configuration.session, arguments_)
    return output
  } catch (cause) {
    if (cause instanceof GitHistoryImportError) throw cause
    if (
      configuration.session !== undefined &&
      (isOutputBufferLimitError(cause) || isProcessTimeoutError(cause))
    ) {
      throw new GitHistoryImportError(GitHistoryImportErrorCode.resource_limit, arguments_)
    }
    throw new GitHistoryImportError(GitHistoryImportErrorCode.object_read_failed, arguments_)
  }
}

function resolveProcessConfiguration(context: GitReadContext): Readonly<{
  readonly gitExecutable: string
  readonly timeoutMilliseconds: number
  readonly maxBufferBytes: number
  readonly session: InventoryGitReadSession | undefined
}> {
  if (isInventoryGitReadSession(context)) {
    const remainingBytes =
      context.sharedInventoryOutputBudget.limitBytes -
      context.sharedInventoryOutputBudget.consumedBytes
    if (remainingBytes < 0) throwResourceLimitFailure(["budget-preflight"])
    const remainingMilliseconds = context.deadlineMonotonicMilliseconds - performance.now()
    if (remainingMilliseconds <= 0) throwResourceLimitFailure(["time-budget-preflight"])
    return {
      gitExecutable: context.gitExecutable,
      timeoutMilliseconds: Math.min(
        context.timeoutMilliseconds,
        Math.max(1, Math.floor(remainingMilliseconds)),
      ),
      maxBufferBytes: remainingBytes + 1,
      session: context,
    }
  }
  return {
    gitExecutable: resolveGitExecutable(context),
    timeoutMilliseconds: resolveTimeoutMilliseconds(context),
    maxBufferBytes: DEFAULT_GIT_MAX_BUFFER_BYTES,
    session: undefined,
  }
}

export function isInventoryGitReadSession(
  context: GitReadContext,
): context is InventoryGitReadSession {
  return "kind" in context && context.kind === "goppi.inventory_git_read_session.v1"
}

function resolveGitExecutable(options: ReadOnlyGitOptions): string {
  return findTrustedGitExecutable(options.gitExecutable) ?? throwGitExecutableFailure()
}

function resolveTimeoutMilliseconds(options: ReadOnlyGitOptions): number {
  const timeoutMilliseconds = options.timeoutMilliseconds ?? DEFAULT_GIT_READ_TIMEOUT_MILLISECONDS
  if (
    !Number.isSafeInteger(timeoutMilliseconds) ||
    timeoutMilliseconds < 1 ||
    timeoutMilliseconds > 30_000
  ) {
    throwObjectReadFailure(["git-timeout"])
  }
  return timeoutMilliseconds
}

function resolveInventoryTimeoutMilliseconds(options: ReadOnlyGitOptions): number {
  const timeoutMilliseconds =
    options.totalTimeoutMilliseconds ?? DEFAULT_INVENTORY_TIMEOUT_MILLISECONDS
  if (
    !Number.isSafeInteger(timeoutMilliseconds) ||
    timeoutMilliseconds < 1 ||
    timeoutMilliseconds > 300_000
  ) {
    throwObjectReadFailure(["git-inventory-timeout"])
  }
  return timeoutMilliseconds
}

function consumeOutputBudget(
  session: InventoryGitReadSession | undefined,
  outputBytes: number,
  command: readonly string[],
): void {
  if (session === undefined) return
  session.sharedInventoryOutputBudget.consumedBytes += outputBytes
  if (
    session.sharedInventoryOutputBudget.consumedBytes >
    session.sharedInventoryOutputBudget.limitBytes
  ) {
    throwResourceLimitFailure(command)
  }
}

function enforceInventoryDeadline(
  session: InventoryGitReadSession | undefined,
  command: readonly string[],
): void {
  if (session !== undefined && performance.now() > session.deadlineMonotonicMilliseconds) {
    throwResourceLimitFailure(command)
  }
}

function isOutputBufferLimitError(cause: unknown): boolean {
  return typeof cause === "object" && cause !== null && Reflect.get(cause, "code") === "ENOBUFS"
}

function isProcessTimeoutError(cause: unknown): boolean {
  return typeof cause === "object" && cause !== null && Reflect.get(cause, "code") === "ETIMEDOUT"
}

function throwObjectReadFailure(command: readonly string[]): never {
  throw new GitHistoryImportError(GitHistoryImportErrorCode.object_read_failed, command)
}

function throwGitExecutableFailure(): never {
  throwObjectReadFailure(["git-executable"])
}

function throwResourceLimitFailure(command: readonly string[]): never {
  throw new GitHistoryImportError(GitHistoryImportErrorCode.resource_limit, command)
}
