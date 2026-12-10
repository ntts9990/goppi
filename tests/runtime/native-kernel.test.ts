import { spawn } from "node:child_process"
import { tmpdir } from "node:os"
import { describe, expect, it } from "vitest"
import { runNativeProcess } from "../../src/runtime/native-kernel.js"

const limits = {
  workload_timeout_ms: 2_000,
  termination_grace_ms: 50,
  stdout_bytes: 1024,
  stderr_bytes: 1024,
}
describe("native process kernel", () => {
  it("captures real stdin and independent bounded streams with timestamps", async () => {
    // Given
    const chunks: string[] = []
    // When
    const result = await runNativeProcess({
      executable: process.execPath,
      argv: [
        "-e",
        "process.stdin.on('data',b=>{process.stdout.write(b);process.stderr.write('err')})",
      ],
      cwd: tmpdir(),
      environment: {},
      stdin: "input",
      limits,
      onStdoutChunk: (_, at) => chunks.push(at),
    })
    // Then
    expect(result.process).toEqual({
      kind: "completed",
      exitCode: 0,
      stdout: "input",
      stderr: "err",
    })
    expect(result.stdout.bytes).toBe(5)
    expect(chunks.length).toBeGreaterThan(0)
    expect(chunks.every((value) => /^\d+$/.test(value))).toBe(true)
    expect(result.pid).toBeGreaterThan(0)
  })
  it("truncates an overflowing stdout stream and stops execution", async () => {
    // Given
    const request = {
      executable: process.execPath,
      argv: ["-e", "process.stdout.write('x'.repeat(1025));setInterval(()=>{},1000)"],
      cwd: tmpdir(),
      environment: {},
      stdin: "",
      limits,
    }
    // When
    const result = await runNativeProcess(request)
    // Then
    expect(result.process.kind).toBe("output_limit")
    expect(result.stdout.bytes).toBe(1024)
    expect(result.stdout.truncated).toBe(true)
  })
  it("kills its owned group on abort while an unrelated sentinel survives", async () => {
    // Given
    const sentinel = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
      stdio: "ignore",
    })
    const controller = new AbortController()
    try {
      // When
      const result = await runNativeProcess({
        executable: process.execPath,
        argv: [
          "-e",
          "const {spawn}=require('node:child_process');spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'});process.stdout.write('ready');setInterval(()=>{},1000)",
        ],
        cwd: tmpdir(),
        environment: {},
        stdin: "",
        limits,
        signal: controller.signal,
        onStdoutChunk: () => controller.abort(),
      })
      // Then
      expect(result.process.kind).toBe("aborted")
      expect(sentinel.pid).toBeGreaterThan(0)
      const sentinelPid = sentinel.pid
      if (sentinelPid !== undefined) expect(() => process.kill(sentinelPid, 0)).not.toThrow()
    } finally {
      sentinel.kill("SIGKILL")
    }
  })
  it("stops the workload when a stream callback throws a non-Error value", async () => {
    // Given
    const request = {
      executable: process.execPath,
      argv: ["-e", "process.stdout.write('ready');setInterval(()=>{},1000)"],
      cwd: tmpdir(),
      environment: {},
      stdin: "",
      limits,
      onStdoutChunk: () => {
        throw Object.freeze({ detail: "private-callback-value" })
      },
    }
    // When
    const result = await runNativeProcess(request)
    // Then
    expect(result.process).toMatchObject({ kind: "aborted", stdout: "ready" })
    expect(result.cleanup).toBe("complete")
  })
  it("enforces a real workload deadline independently of output", async () => {
    // Given
    const request = {
      executable: process.execPath,
      argv: ["-e", "setInterval(()=>{},1000)"],
      cwd: tmpdir(),
      environment: {},
      stdin: "",
      limits: { ...limits, workload_timeout_ms: 200 },
    }
    // When
    const result = await runNativeProcess(request)
    // Then
    expect(result.process.kind).toBe("timeout")
    expect(result.cleanup).toBe("complete")
  })
  it("enforces the stderr budget independently of stdout", async () => {
    // Given
    const request = {
      executable: process.execPath,
      argv: ["-e", "process.stderr.write('e'.repeat(1025));setInterval(()=>{},1000)"],
      cwd: tmpdir(),
      environment: {},
      stdin: "",
      limits,
    }
    // When
    const result = await runNativeProcess(request)
    // Then
    expect(result.process.kind).toBe("output_limit")
    expect(result.stderr).toMatchObject({ bytes: 1024, truncated: true })
    expect(result.stdout.bytes).toBe(0)
  })
})
