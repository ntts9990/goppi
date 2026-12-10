import { describe, expect, it } from "vitest"

import { classifyProcessResult } from "../../src/runtime/process-executor.js"
import { executeProcessDouble } from "./process-execution-double.js"

describe("test-only process execution double", () => {
  it("preserves literal argv and only passes allowlisted environment values", async () => {
    // Given
    const script =
      "process.stdout.write(JSON.stringify({argv:process.argv.slice(1),env:process.env}))"

    // When
    const result = await executeProcessDouble({
      executable: process.execPath,
      argv: ["-e", script, "space value", "$(touch never)"],
      cwd: process.cwd(),
      timeoutMs: 2_000,
      outputLimitBytes: 32_000,
      environment: { ALLOWED_VALUE: "visible", BLOCKED_VALUE: "hidden" },
      environmentAllowlist: ["ALLOWED_VALUE"],
    })

    // Then
    expect(result.kind).toBe("completed")
    if (result.kind !== "completed") return
    const observed = JSON.parse(result.stdout) as {
      readonly argv: readonly string[]
      readonly env: Readonly<Record<string, string>>
    }
    expect(observed.argv).toEqual(["space value", "$(touch never)"])
    expect(Object.entries(observed.env)).toContainEqual(["ALLOWED_VALUE", "visible"])
    expect(Object.keys(observed.env)).not.toContain("BLOCKED_VALUE")
  })

  it("terminates the process group when a descendant outlives its parent", async () => {
    // Given
    const script = [
      "const {spawn}=require('node:child_process')",
      `const child=spawn(process.execPath,['-e',${JSON.stringify("setInterval(()=>{},1000)")}],{stdio:'ignore'})`,
      "process.stdout.write(String(child.pid))",
      "setInterval(()=>{},1000)",
    ].join(";")

    // When
    const result = await executeProcessDouble({
      executable: process.execPath,
      argv: ["-e", script],
      cwd: process.cwd(),
      timeoutMs: 1_000,
      outputLimitBytes: 1_024,
      environment: {},
      environmentAllowlist: [],
    })

    // Then
    expect(result.kind).toBe("timeout")
    const descendantPid = Number.parseInt(result.stdout, 10)
    expect(Number.isSafeInteger(descendantPid)).toBe(true)
    await expectProcessExit(descendantPid)
  })

  it("stops an output flood at the configured byte cap", async () => {
    // Given
    const limit = 1_024

    // When
    const result = await executeProcessDouble({
      executable: process.execPath,
      argv: ["-e", "for(;;)process.stdout.write('x'.repeat(4096))"],
      cwd: process.cwd(),
      timeoutMs: 2_000,
      outputLimitBytes: limit,
      environment: {},
      environmentAllowlist: [],
    })

    // Then
    expect(result.kind).toBe("output_limit")
    expect(Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr)).toBe(limit)
  })

  it("honors an already-aborted signal without spawning", async () => {
    // Given
    const controller = new AbortController()
    controller.abort()

    // When
    const result = await executeProcessDouble({
      executable: process.execPath,
      argv: ["-e", "process.exit(99)"],
      cwd: process.cwd(),
      timeoutMs: 2_000,
      outputLimitBytes: 1_024,
      environment: {},
      environmentAllowlist: [],
      signal: controller.signal,
    })

    // Then
    expect(result.kind).toBe("aborted")
  })

  it("delivers bounded literal stdin without placing it in argv", async () => {
    // Given
    const content = JSON.stringify({ private: "confirm-material" })

    // When
    const result = await executeProcessDouble({
      executable: process.execPath,
      argv: [
        "-e",
        "process.stdout.write(JSON.stringify({argv:process.argv.slice(1),stdin:require('node:fs').readFileSync(0,'utf8')}))",
      ],
      cwd: process.cwd(),
      timeoutMs: 2_000,
      outputLimitBytes: 1_024,
      environment: {},
      environmentAllowlist: [],
      stdin: { content, maxBytes: Buffer.byteLength(content) },
    })

    // Then
    expect(result).toMatchObject({ kind: "completed", exitCode: 0 })
    if (result.kind !== "completed") return
    expect(JSON.parse(result.stdout)).toEqual({ argv: [], stdin: content })
  })

  it("rejects oversized stdin before spawning", async () => {
    // Given / When
    const result = await executeProcessDouble({
      executable: "/definitely/missing/should-not-spawn",
      argv: [],
      cwd: process.cwd(),
      timeoutMs: 2_000,
      outputLimitBytes: 1_024,
      environment: {},
      environmentAllowlist: [],
      stdin: { content: "too-large", maxBytes: 2 },
    })

    // Then
    expect(result).toEqual({ kind: "input_limit", stdout: "", stderr: "" })
  })

  it.each([
    ["infinite output", 1_000, Number.POSITIVE_INFINITY, "INVALID_OUTPUT_LIMIT"],
    ["excessive output", 1_000, 64 * 1_024 * 1_024 + 1, "INVALID_OUTPUT_LIMIT"],
    ["NaN timeout", Number.NaN, 1_024, "INVALID_TIMEOUT"],
    ["negative timeout", -1, 1_024, "INVALID_TIMEOUT"],
    ["excessive timeout", 24 * 60 * 60 * 1_000 + 1, 1_024, "INVALID_TIMEOUT"],
  ] as const)(
    "rejects %s limits before spawning",
    async (_label, timeoutMs, outputLimitBytes, code) => {
      const result = await executeProcessDouble({
        executable: "/definitely/missing/should-not-spawn",
        argv: [],
        cwd: process.cwd(),
        timeoutMs,
        outputLimitBytes,
        environment: {},
        environmentAllowlist: [],
      })

      expect(result).toEqual({ kind: "invalid_request", code, stdout: "", stderr: "" })
    },
  )

  it("classifies nonzero exits as verifier failures and runtime stops as infrastructure", () => {
    // Given / When
    const verifier = classifyProcessResult({
      kind: "completed",
      exitCode: 3,
      stdout: "",
      stderr: "",
    })
    const infrastructure = classifyProcessResult({ kind: "timeout", stdout: "", stderr: "" })

    // Then
    expect(verifier).toBe("verifier")
    expect(infrastructure).toBe("infrastructure")
  })
})

async function expectProcessExit(pid: number): Promise<void> {
  const deadline = Date.now() + 1_000
  while (processExists(pid)) {
    if (Date.now() >= deadline) throw new Error(`descendant process ${pid} survived group kill`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      typeof error.code === "string" &&
      error.code === "ESRCH"
    ) {
      return false
    }
    throw error
  }
}
