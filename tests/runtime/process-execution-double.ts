import { spawn } from "node:child_process"

import type { ProcessRequest, ProcessResult } from "../../src/runtime/process-executor.js"

const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1_000
const MAX_OUTPUT_LIMIT_BYTES = 64 * 1_024 * 1_024

export async function executeProcessDouble(request: ProcessRequest): Promise<ProcessResult> {
  if (
    !Number.isSafeInteger(request.timeoutMs) ||
    request.timeoutMs <= 0 ||
    request.timeoutMs > MAX_TIMEOUT_MS
  ) {
    return { kind: "invalid_request", code: "INVALID_TIMEOUT", stdout: "", stderr: "" }
  }
  if (
    !Number.isSafeInteger(request.outputLimitBytes) ||
    request.outputLimitBytes <= 0 ||
    request.outputLimitBytes > MAX_OUTPUT_LIMIT_BYTES
  ) {
    return { kind: "invalid_request", code: "INVALID_OUTPUT_LIMIT", stdout: "", stderr: "" }
  }
  if (
    request.stdin !== undefined &&
    (!Number.isSafeInteger(request.stdin.maxBytes) ||
      request.stdin.maxBytes < 0 ||
      Buffer.byteLength(request.stdin.content, "utf8") > request.stdin.maxBytes)
  ) {
    return { kind: "input_limit", stdout: "", stderr: "" }
  }
  if (request.signal?.aborted === true) {
    return { kind: "aborted", stdout: "", stderr: "" }
  }

  const environment = Object.fromEntries(
    request.environmentAllowlist.flatMap((name) => {
      const value = request.environment[name]
      return value === undefined ? [] : [[name, value]]
    }),
  )

  return new Promise((resolve) => {
    const child = spawn(request.executable, [...request.argv], {
      cwd: request.cwd,
      detached: process.platform !== "win32",
      env: environment,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    })
    let termination: "timeout" | "aborted" | "output_limit" | "stdin_error" | undefined
    let collectedBytes = 0
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []

    const terminate = (reason: "timeout" | "aborted" | "output_limit" | "stdin_error"): void => {
      if (termination !== undefined) return
      termination = reason
      if (child.pid === undefined) return
      try {
        if (process.platform === "win32") child.kill("SIGKILL")
        else process.kill(-child.pid, "SIGKILL")
      } catch (error) {
        if (
          error instanceof Error &&
          "code" in error &&
          typeof error.code === "string" &&
          error.code !== "ESRCH"
        ) {
          child.kill("SIGKILL")
        }
      }
    }

    const collect = (target: Buffer[], chunk: Buffer): void => {
      const remaining = request.outputLimitBytes - collectedBytes
      if (remaining <= 0) {
        terminate("output_limit")
        return
      }
      const accepted = chunk.subarray(0, remaining)
      target.push(accepted)
      collectedBytes += accepted.byteLength
      if (accepted.byteLength < chunk.byteLength || collectedBytes === request.outputLimitBytes) {
        terminate("output_limit")
      }
    }

    child.stdout.on("data", (chunk: Buffer) => collect(stdout, chunk))
    child.stderr.on("data", (chunk: Buffer) => collect(stderr, chunk))
    child.stdin.on("error", (error) => {
      if (!("code" in error) || error.code !== "EPIPE") terminate("stdin_error")
    })
    child.stdin.end(request.stdin?.content ?? "", "utf8")
    const timeout = setTimeout(() => terminate("timeout"), request.timeoutMs)
    const abort = (): void => terminate("aborted")
    request.signal?.addEventListener("abort", abort, { once: true })
    if (request.signal?.aborted === true) terminate("aborted")

    child.once("error", (error) => {
      clearTimeout(timeout)
      request.signal?.removeEventListener("abort", abort)
      resolve({
        kind: "spawn_error",
        code: "code" in error && typeof error.code === "string" ? error.code : "UNKNOWN",
        stdout: "",
        stderr: "",
      })
    })
    child.once("close", (exitCode) => {
      clearTimeout(timeout)
      request.signal?.removeEventListener("abort", abort)
      const capturedStdout = Buffer.concat(stdout).toString("utf8")
      const capturedStderr = Buffer.concat(stderr).toString("utf8")
      if (termination !== undefined) {
        resolve({ kind: termination, stdout: capturedStdout, stderr: capturedStderr })
        return
      }
      resolve({
        kind: "completed",
        exitCode: exitCode ?? 1,
        stdout: capturedStdout,
        stderr: capturedStderr,
      })
    })
  })
}
