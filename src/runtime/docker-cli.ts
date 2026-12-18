import { AsyncLocalStorage } from "node:async_hooks"
import { spawn } from "node:child_process"
import { accessSync, constants, realpathSync, statSync } from "node:fs"
import { delimiter, isAbsolute, join } from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"

import {
  DOCKER_CONTEXT_NAME_MAX_LENGTH,
  DOCKER_ENGINE_ID_MAX_LENGTH,
  isDockerDaemonIdentifier,
} from "../contracts/docker-daemon-binding.js"
import { type CapturedOutput, CapturedStream, NO_OUTPUT } from "./captured-stream.js"
import type { DockerDaemonBinding } from "./docker-store.js"

/**
 * The CLI's two captured streams hold together at most `outputLimitBytes`. Under `discardStdout`
 * stdout reaches only `onStdoutChunk` and is captured empty, but its bytes still count.
 */
export type DockerCliResult = CapturedOutput &
  (
    | Readonly<{ kind: "completed"; exitCode: number }>
    | Readonly<{ kind: "timeout" | "aborted" | "output_limit" | "stdin_error" }>
    | Readonly<{ kind: "spawn_error"; code: string }>
  )

export type DockerCliRequest = Readonly<{
  executable: string
  argv: readonly string[]
  timeoutMs: number
  outputLimitBytes: number
  environment?: Readonly<Record<string, string>>
  /**
   * A text, or bytes streamed with backpressure. A streamed source that fails ends as
   * `stdin_error`; a child that stops reading it ends as its own exit, with its output.
   */
  stdin?: string | AsyncIterable<Uint8Array>
  signal?: AbortSignal
  onStdoutChunk?: (chunk: Uint8Array, observedAtUnixNano: string) => void
  /** Keeps a long stdout out of memory: it is delivered to `onStdoutChunk` only. */
  discardStdout?: boolean
  /** @internal Set only by the attached-start owner after Node reports a successful spawn. */
  onSpawnSuccess?: () => void
}>

export type DockerDaemonSession = Readonly<{
  executable: string
  binding: DockerDaemonBinding
}>

export type DockerDaemonSessionResult =
  | Readonly<{ kind: "ready"; session: DockerDaemonSession }>
  | Readonly<{ kind: "unavailable"; code: "DOCKER_UNAVAILABLE" | "ABORTED" }>

const daemonSession = new AsyncLocalStorage<DockerDaemonSession>()
const mismatchedSessions = new WeakSet<DockerDaemonSession>()
export const DOCKER_DAEMON_SESSION_CALL_FACTOR = 4

export function dockerDaemonCliCallFactor(): 1 | 4 {
  return daemonSession.getStore() === undefined ? 1 : DOCKER_DAEMON_SESSION_CALL_FACTOR
}

export function dockerDaemonSessionBindingValid(): boolean {
  const session = daemonSession.getStore()
  return session === undefined || !mismatchedSessions.has(session)
}

export async function confirmDockerDaemonSession(timeoutMs: number): Promise<boolean> {
  const session = daemonSession.getStore()
  if (session === undefined || mismatchedSessions.has(session)) return false
  const engineId = await readDockerEngineId({
    executable: session.executable,
    contextName: session.binding.context_name,
    timeoutMs,
  })
  if (engineId === session.binding.engine_id) return true
  mismatchedSessions.add(session)
  return false
}

/**
 * Judge an engine ID that another transport to the session's context read (the Engine API adapter
 * reads `/info` over the context's socket). The ID grammar and the binding are the CLI's, and an
 * observed different ID poisons the session exactly as a CLI recheck does.
 */
export function observeDockerDaemonEngineId(
  session: DockerDaemonSession,
  observed: unknown,
): "matched" | "mismatched" | "unavailable" {
  if (mismatchedSessions.has(session)) return "mismatched"
  const engineId = boundedIdentifier(observed, 1024)
  if (engineId === null) return "unavailable"
  if (engineId === session.binding.engine_id) return "matched"
  mismatchedSessions.add(session)
  return "mismatched"
}

/**
 * The endpoint selected for this session. DOCKER_HOST wins when no DOCKER_CONTEXT is set.
 * Otherwise, the read names the pinned context. The returned text is unvalidated.
 */
export async function readDockerContextEndpoint(
  input: Readonly<{ session: DockerDaemonSession; timeoutMs: number; signal?: AbortSignal }>,
): Promise<string | "aborted" | null> {
  const selectedHost = selectedDockerHost()
  if (selectedHost !== null) return selectedHost
  const result = await runDockerCliRaw({
    executable: input.session.executable,
    argv: [
      "context",
      "inspect",
      "--format",
      "{{json .Endpoints.docker.Host}}",
      input.session.binding.context_name,
    ],
    timeoutMs: input.timeoutMs,
    outputLimitBytes: 8 * 1024,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  })
  if (result.kind === "aborted") return "aborted"
  if (result.kind !== "completed" || result.exitCode !== 0) return null
  const text = result.stdout.exactText()
  if (text === null) return null
  try {
    const host: unknown = JSON.parse(text.trim())
    return typeof host === "string" ? host : null
  } catch {
    return null
  }
}

export async function captureDockerDaemonSession(
  input: Readonly<{
    executable: string
    timeoutMs: number
    signal?: AbortSignal
  }>,
): Promise<DockerDaemonSessionResult> {
  const context = await runDockerCliRaw({
    executable: input.executable,
    argv: ["context", "show"],
    timeoutMs: input.timeoutMs,
    outputLimitBytes: 4 * 1024,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  })
  if (context.kind === "aborted") return { kind: "unavailable", code: "ABORTED" }
  if (context.kind !== "completed" || context.exitCode !== 0)
    return { kind: "unavailable", code: "DOCKER_UNAVAILABLE" }
  const contextName = boundedIdentifier(context.stdout.exactText(), DOCKER_CONTEXT_NAME_MAX_LENGTH)
  if (contextName === null) return { kind: "unavailable", code: "DOCKER_UNAVAILABLE" }
  const engineId = await readDockerEngineId({
    executable: input.executable,
    contextName,
    timeoutMs: input.timeoutMs,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  })
  if (engineId === "aborted") return { kind: "unavailable", code: "ABORTED" }
  if (engineId === null) return { kind: "unavailable", code: "DOCKER_UNAVAILABLE" }
  return {
    kind: "ready",
    session: Object.freeze({
      executable: input.executable,
      binding: Object.freeze({ context_name: contextName, engine_id: engineId }),
    }),
  }
}

export function withDockerDaemonSession<T>(
  session: DockerDaemonSession,
  action: () => Promise<T>,
): Promise<T> {
  return daemonSession.run(session, action)
}

export function resumeDockerDaemonSession(
  executable: string,
  binding: DockerDaemonBinding,
): DockerDaemonSession {
  return Object.freeze({ executable, binding })
}

/**
 * `pathValue` defaults to the real process PATH, matching every existing caller (the live
 * executor). doctor's readiness check passes its own (testable) captured PATH explicitly, so
 * both sides resolve a configured Docker executable identically: same absolute-vs-relative
 * branch, same PATH-join order.
 */
export function resolveDockerExecutable(
  configured: string,
  pathValue: string = process.env["PATH"] ?? "",
): string | null {
  if (typeof configured !== "string" || configured.length === 0 || configured.includes("\0"))
    return null
  const candidates = isAbsolute(configured)
    ? [configured]
    : pathValue
        .split(delimiter)
        .filter((entry) => entry.length > 0)
        .map((entry) => join(entry, configured))
  for (const candidate of candidates) {
    try {
      const resolved = realpathSync(candidate)
      if (!statSync(resolved).isFile()) continue
      accessSync(resolved, constants.X_OK)
      return resolved
    } catch {
      // Continue searching the trusted host PATH captured at construction.
    }
  }
  return null
}

export async function runDockerCli(request: DockerCliRequest): Promise<DockerCliResult> {
  if (request.signal?.aborted) return { kind: "aborted", ...NO_OUTPUT }
  const session = daemonSession.getStore()
  if (session === undefined) return runDockerCliRaw(request)
  if (mismatchedSessions.has(session))
    return { kind: "spawn_error", code: "DOCKER_DAEMON_BINDING_MISMATCH", ...NO_OUTPUT }
  if (request.executable !== session.executable)
    return { kind: "spawn_error", code: "DOCKER_DAEMON_SESSION_EXECUTABLE_MISMATCH", ...NO_OUTPUT }
  const before = await readDockerEngineId({
    executable: session.executable,
    contextName: session.binding.context_name,
    timeoutMs: request.timeoutMs,
    ...(request.signal === undefined ? {} : { signal: request.signal }),
  })
  if (before === "aborted") return { kind: "aborted", ...NO_OUTPUT }
  if (before !== session.binding.engine_id) {
    mismatchedSessions.add(session)
    return { kind: "spawn_error", code: "DOCKER_DAEMON_BINDING_MISMATCH", ...NO_OUTPUT }
  }
  const result = await runDockerCliRaw(request, session.binding.context_name)
  let after = await readDockerEngineId({
    executable: session.executable,
    contextName: session.binding.context_name,
    timeoutMs: request.timeoutMs,
  })
  // The command already ran, so one unavailable `/info` answer cannot establish either daemon
  // identity. Retry once: an equal ID authenticates the result; another unavailable answer
  // rejects this result without poisoning the session, so a later cleanup may first re-establish
  // the pinned daemon. Only an observed different ID proves a retarget and poisons the session.
  if (after === null)
    after = await readDockerEngineId({
      executable: session.executable,
      contextName: session.binding.context_name,
      timeoutMs: request.timeoutMs,
    })
  if (after === null)
    return { kind: "spawn_error", code: "DOCKER_DAEMON_BINDING_UNAVAILABLE", ...NO_OUTPUT }
  if (after !== session.binding.engine_id) {
    mismatchedSessions.add(session)
    return { kind: "spawn_error", code: "DOCKER_DAEMON_BINDING_MISMATCH", ...NO_OUTPUT }
  }
  return result
}

async function runDockerCliRaw(
  request: DockerCliRequest,
  forcedContext?: string,
): Promise<DockerCliResult> {
  if (request.signal?.aborted) return { kind: "aborted", ...NO_OUTPUT }
  return new Promise((resolve) => {
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let settled = false
    let forced: "timeout" | "aborted" | "output_limit" | "stdin_error" | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let child: ReturnType<typeof spawn>
    const wallClockAnchor = BigInt(Date.now()) * 1_000_000n
    const monotonicAnchor = process.hrtime.bigint()

    const finish = (result: DockerCliResult): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      request.signal?.removeEventListener("abort", abort)
      resolve(result)
    }
    const stop = (reason: typeof forced): void => {
      if (settled || forced !== undefined || reason === undefined) return
      forced = reason
      if (process.platform !== "win32" && child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL")
        } catch {
          child.kill("SIGKILL")
        }
      } else child.kill("SIGKILL")
      child.stdin?.destroy()
      child.stdout?.destroy()
      child.stderr?.destroy()
    }
    const abort = (): void => stop("aborted")
    const collect = (channel: "stdout" | "stderr", chunk: Buffer): void => {
      if (forced !== undefined) return
      const used = stdoutBytes + stderrBytes
      const remaining = Math.max(0, request.outputLimitBytes - used)
      const accepted =
        remaining >= chunk.byteLength ? chunk : Buffer.from(chunk.subarray(0, remaining))
      if (accepted.byteLength > 0) {
        if (channel === "stdout") {
          if (request.discardStdout !== true) stdoutChunks.push(accepted)
          stdoutBytes += accepted.byteLength
        } else {
          stderrChunks.push(accepted)
          stderrBytes += accepted.byteLength
        }
      }
      if (channel === "stdout" && accepted.byteLength > 0 && request.onStdoutChunk !== undefined) {
        try {
          request.onStdoutChunk(
            Uint8Array.from(accepted),
            String(wallClockAnchor + (process.hrtime.bigint() - monotonicAnchor)),
          )
        } catch {
          stop("aborted")
          return
        }
      }
      if (accepted.byteLength < chunk.byteLength) stop("output_limit")
    }

    try {
      child = spawn(request.executable, [...request.argv], {
        env: createDockerChildEnvironment(request.environment, forcedContext),
        shell: false,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
      })
    } catch (cause) {
      finish({ kind: "spawn_error", code: safeErrorCode(cause), ...NO_OUTPUT })
      return
    }
    child.stdout?.on("data", (chunk: Buffer) => collect("stdout", chunk))
    child.stderr?.on("data", (chunk: Buffer) => collect("stderr", chunk))
    child.once("spawn", () => {
      if (settled || request.onSpawnSuccess === undefined) return
      try {
        request.onSpawnSuccess()
      } catch {
        stop("aborted")
      }
    })
    child.on("error", (cause) => {
      finish({ kind: "spawn_error", code: safeErrorCode(cause), ...NO_OUTPUT })
    })
    child.on("close", (code) => {
      const output = {
        stdout: CapturedStream.of(
          request.discardStdout === true
            ? Buffer.alloc(0)
            : Buffer.concat(stdoutChunks, stdoutBytes),
        ),
        stderr: CapturedStream.of(Buffer.concat(stderrChunks, stderrBytes)),
      }
      if (forced !== undefined) finish({ kind: forced, ...output })
      else finish({ kind: "completed", exitCode: code ?? 125, ...output })
    })
    let sourceFailed = false
    // A streamed stdin's pipeline owns its errors, so a child's early exit is not a stdin failure.
    child.stdin?.on("error", () => {
      if (typeof request.stdin !== "object") stop("stdin_error")
    })
    timer = setTimeout(() => stop("timeout"), request.timeoutMs)
    request.signal?.addEventListener("abort", abort, { once: true })
    if (request.signal?.aborted) abort()
    if (request.stdin === undefined || request.stdin === "") child.stdin?.end()
    else if (typeof request.stdin === "string") child.stdin?.end(request.stdin)
    else if (child.stdin !== null) {
      const source = request.stdin[Symbol.asyncIterator]()
      // Only the source's own failure counts: the pipeline also throws a closed child's error in.
      const observed = (async function* () {
        try {
          for (;;) {
            let next: IteratorResult<Uint8Array>
            try {
              next = await source.next()
            } catch (cause) {
              sourceFailed = true
              throw cause
            }
            if (next.done === true) return
            yield next.value
          }
        } finally {
          await source.return?.()
        }
      })()
      pipeline(Readable.from(observed, { objectMode: false }), child.stdin).catch(() => {
        if (sourceFailed) stop("stdin_error")
      })
    }
  })
}

async function readDockerEngineId(
  input: Readonly<{
    executable: string
    contextName: string
    timeoutMs: number
    signal?: AbortSignal
  }>,
): Promise<string | "aborted" | null> {
  const result = await runDockerCliRaw(
    {
      executable: input.executable,
      argv: ["info", "--format", "{{json .ID}}"],
      timeoutMs: input.timeoutMs,
      outputLimitBytes: 4 * 1024,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    },
    input.contextName,
  )
  if (result.kind === "aborted") return "aborted"
  if (result.kind !== "completed" || result.exitCode !== 0) return null
  const text = result.stdout.exactText()
  if (text === null) return null
  try {
    return boundedIdentifier(JSON.parse(text.trim()) as unknown, DOCKER_ENGINE_ID_MAX_LENGTH)
  } catch {
    return null
  }
}

function boundedIdentifier(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  return isDockerDaemonIdentifier(trimmed, maxLength) ? trimmed : null
}

const DOCKER_DAEMON_SELECTION_NAMES = [
  "DOCKER_HOST",
  "DOCKER_CONTEXT",
  "DOCKER_TLS_VERIFY",
  "DOCKER_CERT_PATH",
] as const

function selectedDockerHost(environment: NodeJS.ProcessEnv = process.env): string | null {
  const host = environment["DOCKER_HOST"]
  return host && !environment["DOCKER_CONTEXT"] ? host : null
}

export function createDockerChildEnvironment(
  workload: Readonly<Record<string, string>> | undefined,
  forcedContext?: string,
  host: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {}
  for (const name of ["DOCKER_CONFIG", "HOME", "PATH", "TMPDIR"] as const) {
    const value = host[name]
    if (value !== undefined) environment[name] = value
  }
  if (workload !== undefined) Object.assign(environment, workload)
  for (const name of DOCKER_DAEMON_SELECTION_NAMES) {
    const value = host[name]
    if (value === undefined) delete environment[name]
    else environment[name] = value
  }
  if (forcedContext !== undefined && selectedDockerHost(host) === null)
    environment["DOCKER_CONTEXT"] = forcedContext
  return environment
}

function safeErrorCode(cause: unknown): string {
  if (
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    typeof cause.code === "string"
  )
    return cause.code
  return "DOCKER_CLI_SPAWN_FAILED"
}
