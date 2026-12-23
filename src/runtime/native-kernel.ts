import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { fileURLToPath } from "node:url"
import { CapturedStream } from "./captured-stream.js"
import {
  type NativeKernelObservation,
  type NativeKernelRequest,
  type NativeStreamObservation,
  SUPERVISOR_NOT_CONFIGURED_EXIT_CODE,
  supervisorMessage,
} from "./native-kernel-contracts.js"
import { createOutputLineFilter } from "./output-line-filter.js"
import type { ProcessResult } from "./process-executor.js"

export type {
  NativeKernelObservation,
  NativeKernelRequest,
  NativeStreamObservation,
} from "./native-kernel-contracts.js"

export async function runNativeProcess(
  request: NativeKernelRequest,
): Promise<NativeKernelObservation> {
  return new Promise((resolve) => {
    const started = performance.now()
    const wallAnchor = BigInt(Date.now()) * 1_000_000n
    const monoAnchor = process.hrtime.bigint()
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    const counts = { stdout: 0, stderr: 0 }
    const truncated = { stdout: false, stderr: false }
    let forced: "timeout" | "aborted" | "output_limit" | "stdin_error" | undefined
    let settled = false
    let workloadPid: number | null = null
    let observedStart: string | null = null
    let exitCode: number | null = null
    let exitSignal: string | null = null
    let spawnError: string | undefined
    let cleanup: "complete" | "pending" = "pending"
    let deadline: ReturnType<typeof setTimeout> | undefined
    let fallback: ReturnType<typeof setTimeout> | undefined
    let supervisor: ReturnType<typeof spawn> | undefined
    const finish = (result: ProcessResult): void => {
      if (settled) return
      settled = true
      if (deadline !== undefined) clearTimeout(deadline)
      if (fallback !== undefined) clearTimeout(fallback)
      request.signal?.removeEventListener("abort", abort)
      const captured = {
        stdout: Buffer.concat(stdout, counts.stdout),
        stderr: Buffer.concat(stderr, counts.stderr),
      }
      const stream = (channel: "stdout" | "stderr"): NativeStreamObservation => ({
        bytes: counts[channel],
        digest: `sha256:${createHash("sha256").update(captured[channel]).digest("hex")}`,
        truncated: truncated[channel],
      })
      resolve({
        process: result,
        output: {
          stdout: CapturedStream.of(captured.stdout),
          stderr: CapturedStream.of(captured.stderr),
        },
        pid: workloadPid,
        pgid: workloadPid,
        signal: exitSignal,
        started_at: observedStart,
        finished_at: new Date().toISOString(),
        duration_ms: Math.max(0, performance.now() - started),
        stdout: stream("stdout"),
        stderr: stream("stderr"),
        cleanup,
      })
    }
    const lines =
      request.dropStdoutLine === undefined
        ? undefined
        : createOutputLineFilter(request.dropStdoutLine)
    const flushStdout = (): void => {
      const rest = lines?.end()
      if (rest !== undefined && rest.length > 0) collect("stdout", rest)
    }
    const stop = (reason: NonNullable<typeof forced>): void => {
      if (forced !== undefined || settled) return
      flushStdout()
      // The rest of the last line can itself be over the limit.
      if (forced !== undefined) return
      forced = reason
      if (supervisor?.connected)
        supervisor.send({ stop: reason }, (error) => {
          if (error !== null && supervisor?.connected) supervisor.disconnect()
        })
      supervisor?.stdin?.destroy()
      fallback = setTimeout(() => {
        if (supervisor?.connected) supervisor.disconnect()
        supervisor?.stdout?.destroy()
        supervisor?.stderr?.destroy()
        finish({
          kind: reason,
          stdout: Buffer.concat(stdout, counts.stdout).toString("utf8"),
          stderr: Buffer.concat(stderr, counts.stderr).toString("utf8"),
        })
      }, request.limits.termination_grace_ms + 1000)
    }
    const abort = (): void => stop("aborted")
    const collect = (channel: "stdout" | "stderr", chunk: Buffer): void => {
      if (forced !== undefined) return
      const limit = channel === "stdout" ? request.limits.stdout_bytes : request.limits.stderr_bytes
      const accepted = Buffer.from(chunk.subarray(0, Math.max(0, limit - counts[channel])))
      if (accepted.length > 0) {
        ;(channel === "stdout" ? stdout : stderr).push(accepted)
        counts[channel] += accepted.length
        if (channel === "stdout") {
          // no-excuse-ok: catch -- caller callback is an untrusted event boundary; every thrown value stops the owned workload.
          try {
            request.onStdoutChunk?.(
              Uint8Array.from(accepted),
              String(wallAnchor + process.hrtime.bigint() - monoAnchor),
            )
          } catch {
            stop("aborted")
            return
          }
        }
      }
      if (accepted.length < chunk.length) {
        truncated[channel] = true
        stop("output_limit")
      }
    }
    if (request.signal?.aborted) {
      cleanup = "complete"
      finish({ kind: "aborted", stdout: "", stderr: "" })
      return
    }
    const helper = fileURLToPath(
      new URL(
        fileURLToPath(import.meta.url).endsWith(".ts")
          ? "./native-supervisor.ts"
          : "./runtime/native-supervisor.mjs",
        import.meta.url,
      ),
    )
    try {
      supervisor = spawn(
        process.execPath,
        fileURLToPath(import.meta.url).endsWith(".ts")
          ? ["--import", import.meta.resolve("tsx"), helper]
          : [helper],
        {
          // The process can look up the working directory of its parent: this one is no project,
          // and it stays when the project is removed during the run.
          cwd: "/",
          env: {},
          shell: false,
          // The supervisor must survive controller-group termination to clean its workload.
          detached: true,
          stdio: ["pipe", "pipe", "pipe", "ipc"],
        },
      )
    } catch (cause) {
      cleanup = "complete"
      finish({ kind: "spawn_error", code: safeCode(cause), stdout: "", stderr: "" })
      return
    }
    supervisor.on("message", (input: unknown) => {
      const parsed = supervisorMessage.safeParse(input)
      if (!parsed.success) {
        stop("aborted")
        return
      }
      const message = parsed.data
      switch (message.kind) {
        case "started":
          workloadPid = message.pid
          observedStart = message.at
          break
        case "forced":
          forced ??= message.reason
          break
        case "spawn_error":
          spawnError = message.code
          break
        case "terminal":
          exitCode = message.code
          exitSignal = message.signal
          cleanup = message.cleanup
          break
        default: {
          const unreachable: never = message
          throw new TypeError(String(unreachable))
        }
      }
    })
    supervisor.stdout?.on("data", (chunk: Buffer) =>
      collect("stdout", lines === undefined ? chunk : lines.push(chunk)),
    )
    supervisor.stderr?.on("data", (chunk: Buffer) => collect("stderr", chunk))
    supervisor.on("error", (cause) => {
      if (supervisor?.pid === undefined) cleanup = "complete"
      finish({ kind: "spawn_error", code: safeCode(cause), stdout: "", stderr: "" })
    })
    supervisor.on("exit", (code) => {
      if (code !== SUPERVISOR_NOT_CONFIGURED_EXIT_CODE) return
      cleanup = "complete"
      // The fallback destroyed the streams, after which no "close" follows.
      if (settled) request.onLateNoStart?.()
    })
    supervisor.on("close", () => {
      flushStdout()
      const output = {
        stdout: Buffer.concat(stdout, counts.stdout).toString("utf8"),
        stderr: Buffer.concat(stderr, counts.stderr).toString("utf8"),
      }
      if (spawnError !== undefined)
        finish({ kind: "spawn_error", code: spawnError, stdout: "", stderr: "" })
      else if (forced !== undefined) finish({ kind: forced, ...output })
      else if (exitCode === null && exitSignal === null)
        finish({
          kind: "spawn_error",
          code: "SUPERVISOR_FAILED",
          stdout: "",
          stderr: "",
        })
      else if (exitSignal !== null) finish({ kind: "signaled", signal: exitSignal, ...output })
      else if (exitCode !== null) finish({ kind: "completed", exitCode, ...output })
    })
    supervisor.stdin?.on("error", () => stop("stdin_error"))
    deadline = setTimeout(() => stop("timeout"), request.limits.workload_timeout_ms)
    request.signal?.addEventListener("abort", abort, { once: true })
    supervisor.send(
      {
        executable: request.executable,
        argv: request.argv,
        cwd: request.cwd,
        environment: request.environment,
        timeout_ms: request.limits.workload_timeout_ms,
        grace_ms: request.limits.termination_grace_ms,
        ...(request.durableAttempt === undefined
          ? {}
          : { durable_attempt: request.durableAttempt }),
      },
      (error) => {
        if (error !== null) stop("aborted")
      },
    )
    if (request.signal?.aborted) abort()
    if (request.stdin.length === 0) supervisor.stdin?.end()
    else supervisor.stdin?.end(request.stdin)
  })
}
function safeCode(cause: unknown): string {
  return typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    typeof cause.code === "string"
    ? cause.code
    : "SPAWN_FAILED"
}
