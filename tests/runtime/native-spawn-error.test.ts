import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { runNativeProcess } from "../../src/runtime/native-kernel.js"

describe("native synchronous spawn failure", () => {
  it("preserves the spawn error of an argument that is too long and completes cleanup", async () => {
    // Given: one argument above ARG_MAX on macOS and above MAX_ARG_STRLEN on Linux (execve(2))
    const root = await mkdtemp(join(tmpdir(), "goppi-native-spawn-error-"))
    try {
      // When
      const result = await runNativeProcess({
        executable: process.execPath,
        argv: ["-e", "", "x".repeat(4 * 1024 * 1024)],
        cwd: root,
        environment: {},
        stdin: "",
        limits: {
          workload_timeout_ms: 5000,
          termination_grace_ms: 30,
          stdout_bytes: 1024,
          stderr_bytes: 1024,
        },
      })
      // Then: no process started, so nothing stays to clean up
      expect(result.process).toEqual({ kind: "spawn_error", code: "E2BIG", stdout: "", stderr: "" })
      expect(result).toMatchObject({ pid: null, pgid: null, started_at: null, cleanup: "complete" })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe("native asynchronous spawn failure", () => {
  it.each(["", "input", "x".repeat(1024 * 1024)])(
    "preserves a missing interpreter spawn error and completes cleanup for stdin case %#",
    async (stdin) => {
      // Given: executable bytes and permission are valid, but its shebang interpreter is absent.
      const root = await mkdtemp(join(tmpdir(), "goppi-native-spawn-error-"))
      const executable = join(root, "script")
      await writeFile(executable, `#!${join(root, "missing-interpreter")}\nprintf forbidden\n`, {
        mode: 0o700,
      })
      const timeoutMs = 1200
      try {
        // When
        const result = await runNativeProcess({
          executable,
          argv: [],
          cwd: root,
          environment: {},
          stdin,
          limits: {
            workload_timeout_ms: timeoutMs,
            termination_grace_ms: 30,
            stdout_bytes: 1024,
            stderr_bytes: 1024,
          },
        })
        // Then
        expect(result.process).toEqual({
          kind: "spawn_error",
          code: "ENOENT",
          stdout: "",
          stderr: "",
        })
        expect(result).toMatchObject({
          pid: null,
          pgid: null,
          started_at: null,
          cleanup: "complete",
        })
        expect(result.duration_ms).toBeLessThan(timeoutMs)
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )
})
