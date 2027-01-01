import { execFileSync } from "node:child_process"
import { performance } from "node:perf_hooks"

import {
  findInstalledGitExecutable,
  findTrustedGitExecutable,
  readOnlyGitEnvironment,
} from "./git-executable.js"

const DEFAULT_GIT_MAX_BUFFER_BYTES = 16 * 1024 * 1024
const DEFAULT_GIT_READ_TIMEOUT_MILLISECONDS = 15_000
/** A repository setting can name a FIFO that Git then waits on, so a list of names ends soon. */
const NAME_LIST_TIMEOUT_MILLISECONDS = 5_000
const DEFAULT_INVENTORY_TIMEOUT_MILLISECONDS = 60_000
const INVENTORY_OUTPUT_BUDGET_BYTES = 64 * 1024 * 1024
const GIT_OBJECT_ID_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u
const MAX_BATCH_FRAME_BYTES_PER_OBJECT =
  64 + " blob ".length + String(Number.MAX_SAFE_INTEGER).length + 2
const MAX_BATCH_FRAMING_ALLOWANCE_BYTES = 512 * 1024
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

/**
 * The limit a budgeted read stopped at: `inventory_deadline_ms` (the whole read's time),
 * `git_read_timeout_ms` (one Git process's time) or `inventory_output_bytes` (blob payloads plus
 * other Git output in one inventory read session; validated batch framing is excluded). `value`
 * is what was measured when it stopped; for output a process cut off at the limit gives a lower
 * bound.
 */
export type ResourceLimitExceeded = Readonly<{
  readonly name: string
  readonly value: number
  readonly limit: number
}>

export class GitHistoryImportError extends Error {
  readonly code: GitHistoryImportErrorCode
  readonly command: readonly string[]
  readonly limit: ResourceLimitExceeded | undefined

  constructor(
    code: GitHistoryImportErrorCode,
    command: readonly string[],
    limit?: ResourceLimitExceeded,
  ) {
    super(code)
    this.name = "GitHistoryImportError"
    this.code = code
    this.command = command
    this.limit = limit
  }
}

/** The first limit named by an error or one of its causes, for a caller that reports it. */
export function findResourceLimitExceeded(error: unknown): ResourceLimitExceeded | undefined {
  let current = error
  for (let depth = 0; depth < 8 && typeof current === "object" && current !== null; depth += 1) {
    const limit: unknown = Reflect.get(current, "limit")
    if (isResourceLimitExceeded(limit)) return limit
    current = Reflect.get(current, "cause")
  }
  return undefined
}

function isResourceLimitExceeded(value: unknown): value is ResourceLimitExceeded {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof Reflect.get(value, "name") === "string" &&
    Number.isFinite(Reflect.get(value, "value")) &&
    Number.isFinite(Reflect.get(value, "limit"))
  )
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
  readonly totalTimeoutMilliseconds: number
  readonly deadlineMonotonicMilliseconds: number
  readonly sharedInventoryOutputBudget: SharedInventoryOutputBudget
}>

export type GitReadContext = ReadOnlyGitOptions | InventoryGitReadSession

export function createInventoryGitReadSession(
  options: ReadOnlyGitOptions = {},
): InventoryGitReadSession {
  const gitExecutable = resolveGitExecutable(options)
  const timeoutMilliseconds = resolveTimeoutMilliseconds(options)
  const totalTimeoutMilliseconds = resolveInventoryTimeoutMilliseconds(options)
  return {
    kind: "goppi.inventory_git_read_session.v1",
    gitExecutable,
    timeoutMilliseconds,
    totalTimeoutMilliseconds,
    deadlineMonotonicMilliseconds: performance.now() + totalTimeoutMilliseconds,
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
    return strictUtf8(output)
  } catch {
    throw new GitHistoryImportError(GitHistoryImportErrorCode.object_read_failed, arguments_)
  }
}

function strictUtf8(output: Buffer): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(output)
}

export function executeReadOnlyGitBufferProcess(
  repositoryPath: string,
  arguments_: readonly string[],
  context: GitReadContext,
  input?: string,
): Buffer {
  return executeReadOnlyGitBufferProcessWithBudget(repositoryPath, arguments_, context, input)
}

/**
 * The paths under `directory` that Git tracks (`cached`), or that a plain `git add` would add
 * (`others`), relative to `directory`. It reads names, not content, and not the user's global
 * ignore file. Undefined if Git is missing or cannot read the repository.
 */
export function listGitPaths(
  directory: string,
  pathspec: string,
  kind: "cached" | "others",
): readonly string[] | undefined {
  const executable = findInstalledGitExecutable()
  if (executable === undefined) return undefined
  try {
    const output = execFileSync(
      executable,
      [
        // Before Git 2.31 the environment's `GIT_CONFIG_COUNT` pairs do nothing, and `ls-files` runs
        // the program that the repository names here. The other pairs do not concern `ls-files`.
        "-c",
        "core.fsmonitor=false",
        "--no-optional-locks",
        "-C",
        directory,
        "ls-files",
        "-z",
        `--${kind}`,
        "--exclude-standard",
        "--",
        pathspec,
      ],
      {
        env: readOnlyGitEnvironment(),
        killSignal: "SIGKILL",
        maxBuffer: INVENTORY_OUTPUT_BUDGET_BYTES,
        stdio: ["ignore", "pipe", "ignore"],
        timeout: NAME_LIST_TIMEOUT_MILLISECONDS,
      },
    )
    // An unmerged path is listed once for each stage.
    const paths = strictUtf8(output).split("\0")
    return [...new Set(paths.filter((path) => path !== ""))]
  } catch {
    return undefined
  }
}

type OutputBudgetAccounting = Readonly<{
  framingAllowanceBytes: number
  countPayloadBytes: (output: Buffer) => number
}>

function executeReadOnlyGitBufferProcessWithBudget(
  repositoryPath: string,
  arguments_: readonly string[],
  context: GitReadContext,
  input?: string,
  accounting?: OutputBudgetAccounting,
): Buffer {
  const framingAllowanceBytes = accounting?.framingAllowanceBytes ?? 0
  const configuration = resolveProcessConfiguration(context, framingAllowanceBytes)
  const command = [...READ_ONLY_GIT_PREFIX, "-C", repositoryPath, ...arguments_]
  const startedMilliseconds = performance.now()
  try {
    const output = execFileSync(configuration.gitExecutable, command, {
      env: readOnlyGitEnvironment(),
      input,
      killSignal: "SIGKILL",
      maxBuffer: configuration.maxBufferBytes,
      timeout: configuration.timeoutMilliseconds,
    })
    consumeOutputBudget(
      configuration.session,
      accounting?.countPayloadBytes(output) ?? output.byteLength,
      arguments_,
    )
    enforceInventoryDeadline(configuration.session, arguments_)
    return output
  } catch (cause) {
    if (cause instanceof GitHistoryImportError) throw cause
    const session = configuration.session
    if (session !== undefined && isOutputBufferLimitError(cause)) {
      throwResourceLimitFailure(
        arguments_,
        outputLimit(
          session,
          session.sharedInventoryOutputBudget.consumedBytes +
            configuration.maxBufferBytes -
            framingAllowanceBytes,
        ),
      )
    }
    if (session !== undefined && isProcessTimeoutError(cause)) {
      throwResourceLimitFailure(
        arguments_,
        configuration.timeoutMilliseconds < session.timeoutMilliseconds
          ? deadlineLimit(session)
          : {
              name: "git_read_timeout_ms",
              value: Math.round(performance.now() - startedMilliseconds),
              limit: session.timeoutMilliseconds,
            },
      )
    }
    throw new GitHistoryImportError(GitHistoryImportErrorCode.object_read_failed, arguments_)
  }
}

/**
 * Reads blobs by object ID through one `git cat-file --batch` process, in request order. Each
 * answer must name the requested ID, type `blob` and a size, then hold exactly that many bytes and
 * a line feed; anything else, including a missing object, fails the whole read. The bytes are not
 * hashed here: a caller that trusts them checks their size and object ID itself.
 */
export function readGitBlobBatch(
  repositoryPath: string,
  objectIds: readonly string[],
  context: GitReadContext,
): Buffer[] {
  if (objectIds.length === 0) return []
  if (objectIds.some((objectId) => !GIT_OBJECT_ID_PATTERN.test(objectId)))
    throwObjectReadFailure(["cat-file-batch-request"])
  const arguments_ = ["cat-file", "--batch", "--buffer"]
  // The old per-blob reads charged only blob bytes. Bound batch protocol framing separately so
  // batching does not reject a tree that the old reader accepted near the output budget.
  const framingAllowanceBytes = objectIds.length * MAX_BATCH_FRAME_BYTES_PER_OBJECT
  if (framingAllowanceBytes > MAX_BATCH_FRAMING_ALLOWANCE_BYTES) throwObjectReadFailure(arguments_)
  let blobs: Buffer[] = []
  executeReadOnlyGitBufferProcessWithBudget(
    repositoryPath,
    arguments_,
    context,
    `${objectIds.join("\n")}\n`,
    {
      framingAllowanceBytes,
      countPayloadBytes: (output) => {
        const parsed = parseGitBlobBatchOutput(output, objectIds, arguments_)
        if (output.byteLength - parsed.payloadBytes > framingAllowanceBytes)
          throwObjectReadFailure(arguments_)
        blobs = parsed.blobs
        return parsed.payloadBytes
      },
    },
  )
  return blobs
}

function parseGitBlobBatchOutput(
  output: Buffer,
  objectIds: readonly string[],
  arguments_: readonly string[],
): Readonly<{ blobs: Buffer[]; payloadBytes: number }> {
  const blobs: Buffer[] = []
  let payloadBytes = 0
  let offset = 0
  for (const objectId of objectIds) {
    const headerEnd = output.indexOf(0x0a, offset)
    if (headerEnd < 0) throwObjectReadFailure(arguments_)
    const header = /^([a-f0-9]{40}|[a-f0-9]{64}) blob (0|[1-9][0-9]*)$/u.exec(
      output.subarray(offset, headerEnd).toString("latin1"),
    )
    const size = Number(header?.[2])
    const contentEnd = headerEnd + 1 + size
    if (
      header?.[1] !== objectId ||
      !Number.isSafeInteger(size) ||
      contentEnd >= output.length ||
      output[contentEnd] !== 0x0a
    )
      throwObjectReadFailure(arguments_)
    blobs.push(output.subarray(headerEnd + 1, contentEnd))
    payloadBytes += size
    offset = contentEnd + 1
  }
  if (offset !== output.length) throwObjectReadFailure(arguments_)
  return { blobs, payloadBytes }
}

function resolveProcessConfiguration(
  context: GitReadContext,
  framingAllowanceBytes = 0,
): Readonly<{
  readonly gitExecutable: string
  readonly timeoutMilliseconds: number
  readonly maxBufferBytes: number
  readonly session: InventoryGitReadSession | undefined
}> {
  if (isInventoryGitReadSession(context)) {
    const remainingBytes =
      context.sharedInventoryOutputBudget.limitBytes -
      context.sharedInventoryOutputBudget.consumedBytes
    if (remainingBytes < 0)
      throwResourceLimitFailure(
        ["budget-preflight"],
        outputLimit(context, context.sharedInventoryOutputBudget.consumedBytes),
      )
    const remainingMilliseconds = context.deadlineMonotonicMilliseconds - performance.now()
    if (remainingMilliseconds <= 0)
      throwResourceLimitFailure(["time-budget-preflight"], deadlineLimit(context))
    return {
      gitExecutable: context.gitExecutable,
      timeoutMilliseconds: Math.min(
        context.timeoutMilliseconds,
        Math.max(1, Math.floor(remainingMilliseconds)),
      ),
      maxBufferBytes: remainingBytes + framingAllowanceBytes + 1,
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
    throwResourceLimitFailure(
      command,
      outputLimit(session, session.sharedInventoryOutputBudget.consumedBytes),
    )
  }
}

function enforceInventoryDeadline(
  session: InventoryGitReadSession | undefined,
  command: readonly string[],
): void {
  if (session !== undefined && performance.now() > session.deadlineMonotonicMilliseconds) {
    throwResourceLimitFailure(command, deadlineLimit(session))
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

function deadlineLimit(session: InventoryGitReadSession): ResourceLimitExceeded {
  const startedMilliseconds =
    session.deadlineMonotonicMilliseconds - session.totalTimeoutMilliseconds
  return {
    name: "inventory_deadline_ms",
    value: Math.round(performance.now() - startedMilliseconds),
    limit: session.totalTimeoutMilliseconds,
  }
}

function outputLimit(session: InventoryGitReadSession, bytes: number): ResourceLimitExceeded {
  return {
    name: "inventory_output_bytes",
    value: bytes,
    limit: session.sharedInventoryOutputBudget.limitBytes,
  }
}

function throwResourceLimitFailure(
  command: readonly string[],
  limit: ResourceLimitExceeded,
): never {
  throw new GitHistoryImportError(GitHistoryImportErrorCode.resource_limit, command, limit)
}
