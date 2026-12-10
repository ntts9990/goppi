import { spawn } from "node:child_process"
import { once } from "node:events"
import { tmpdir } from "node:os"
import { describe, expect, it, vi } from "vitest"

function running(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
describe("native parent loss supervisor", () => {
  it("stops the real workload and its descendant after controller SIGKILL", async () => {
    // Given
    const module = new URL("../../src/runtime/native-kernel.ts", import.meta.url).href
    const argv = [
      "-e",
      "const {spawn}=require('node:child_process');const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'});process.stdout.write(process.pid+':'+child.pid+'\\n');setInterval(()=>{},1000)",
    ]
    const request = {
      executable: process.execPath,
      argv,
      cwd: tmpdir(),
      environment: {},
      stdin: "",
      limits: {
        workload_timeout_ms: 5000,
        termination_grace_ms: 30,
        stdout_bytes: 1024,
        stderr_bytes: 1024,
      },
    }
    const controller = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `const {runNativeProcess}=await import(${JSON.stringify(module)});await runNativeProcess({...${JSON.stringify(request)},onStdoutChunk:b=>process.stdout.write(b)});`,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    )
    const sentinel = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
      stdio: "ignore",
    })
    let observed = ""
    controller.stdout.on("data", (chunk) => {
      observed += String(chunk)
    })
    let owned: readonly number[] = []
    try {
      await vi.waitFor(() => expect(observed).toMatch(/^\d+:\d+\n/), { timeout: 3000 })
      owned = observed.trim().split(":").map(Number)
      expect(owned.every(running)).toBe(true)
      // When
      controller.kill("SIGKILL")
      await once(controller, "exit")
      // Then
      await vi.waitFor(() => expect(owned.map(running)).toEqual([false, false]), { timeout: 1500 })
      const pid = sentinel.pid
      if (pid !== undefined) expect(running(pid)).toBe(true)
    } finally {
      controller.kill("SIGKILL")
      sentinel.kill("SIGKILL")
      for (const pid of owned) {
        try {
          process.kill(pid, "SIGKILL")
        } catch {
          /* Test cleanup of already exited process. */
        }
      }
    }
  })
})
