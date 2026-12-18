import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { describe, expect, it, vi } from "vitest"

import {
  captureDockerDaemonSession,
  createDockerChildEnvironment,
  readDockerContextEndpoint,
  resolveDockerExecutable,
  resumeDockerDaemonSession,
  runDockerCli,
  withDockerDaemonSession,
} from "../../src/runtime/docker-cli.js"
import { outputBytes } from "./captured-output.js"

describe("Docker executable resolution", () => {
  it("rejects an absolute directory even when it is searchable", () => {
    // Given
    const root = mkdtempSync(join(tmpdir(), "goppi-docker-directory-"))
    try {
      // When
      const result = resolveDockerExecutable(root, "")
      // Then
      expect(result).toBeNull()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("continues PATH search past a directory to an executable symlink", () => {
    // Given
    const root = mkdtempSync(join(tmpdir(), "goppi-docker-path-"))
    try {
      mkdirSync(join(root, "first", "docker"), { recursive: true })
      mkdirSync(join(root, "second"))
      symlinkSync(process.execPath, join(root, "second", "docker"))
      const path = [join(root, "first"), join(root, "second")].join(delimiter)
      // When
      const result = resolveDockerExecutable("docker", path)
      // Then
      expect(result).toBe(realpathSync(process.execPath))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("bounded Docker CLI subprocess", () => {
  it("refuses a recovered session on another selected daemon before a workload command", async () => {
    const root = mkdtempSync(join(tmpdir(), "goppi-docker-recovery-selection-"))
    const executable = join(root, "docker.mjs")
    const marker = join(root, "marker")
    try {
      writeFileSync(
        executable,
        [
          `#!${process.execPath}`,
          `import { writeFileSync } from "node:fs"`,
          `const [command] = process.argv.slice(2)`,
          `if (command === "context") { process.stdout.write("default\\n"); process.exit(0) }`,
          `if (command === "info") { process.stdout.write(JSON.stringify(process.env.DOCKER_HOST?.endsWith("a.sock") ? "engine-a" : "engine-b") + "\\n"); process.exit(0) }`,
          `if (command === "touch") { writeFileSync(${JSON.stringify(marker)}, "touched"); process.exit(0) }`,
        ].join("\n"),
      )
      chmodSync(executable, 0o700)
      vi.stubEnv("DOCKER_CONTEXT", undefined)
      vi.stubEnv("DOCKER_HOST", "unix:///run/user/1001/a.sock")
      const captured = await captureDockerDaemonSession({ executable, timeoutMs: 2_000 })
      expect(captured).toMatchObject({
        kind: "ready",
        session: { binding: { engine_id: "engine-a" } },
      })
      if (captured.kind !== "ready") return
      vi.stubEnv("DOCKER_HOST", "unix:///run/user/1001/b.sock")
      const recovered = resumeDockerDaemonSession(executable, captured.session.binding)
      const result = await withDockerDaemonSession(recovered, () =>
        runDockerCli({ executable, argv: ["touch"], timeoutMs: 2_000, outputLimitBytes: 1_024 }),
      )
      expect(result).toMatchObject({ kind: "spawn_error", code: "DOCKER_DAEMON_BINDING_MISMATCH" })
      expect(existsSync(marker)).toBe(false)
    } finally {
      vi.unstubAllEnvs()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("uses the host daemon selection ahead of a workload and preserves context precedence", async () => {
    const host = {
      PATH: "/usr/bin",
      DOCKER_HOST: "unix:///run/user/1001/docker.sock",
      DOCKER_TLS_VERIFY: "1",
      DOCKER_CERT_PATH: "/private/certs",
    }
    expect(
      createDockerChildEnvironment(
        { DOCKER_HOST: "unix:///wrong.sock", DOCKER_CONTEXT: "wrong" },
        "captured-context",
        host,
      ),
    ).toEqual(host)
    expect(
      createDockerChildEnvironment(undefined, "captured-context", {
        ...host,
        DOCKER_CONTEXT: "selected-context",
      }),
    ).toMatchObject({ DOCKER_CONTEXT: "captured-context", DOCKER_HOST: host.DOCKER_HOST })
    vi.stubEnv("DOCKER_HOST", host.DOCKER_HOST)
    vi.stubEnv("DOCKER_CONTEXT", undefined)
    try {
      expect(
        await readDockerContextEndpoint({
          session: {
            executable: "unused",
            binding: { context_name: "default", engine_id: "engine-a" },
          },
          timeoutMs: 1_000,
        }),
      ).toBe(host.DOCKER_HOST)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("reports start issuance only from the child spawn event", async () => {
    let spawned = 0
    const success = await runDockerCli({
      executable: process.execPath,
      argv: ["-e", "setTimeout(() => {}, 10)"],
      timeoutMs: 2_000,
      outputLimitBytes: 1_024,
      onSpawnSuccess: () => {
        spawned += 1
      },
    })
    expect(success).toMatchObject({ kind: "completed", exitCode: 0 })
    expect(spawned).toBe(1)

    for (const request of [
      { executable: join(tmpdir(), "goppi-does-not-exist"), signal: undefined },
      { executable: "\0", signal: undefined },
      { executable: process.execPath, signal: AbortSignal.abort() },
    ]) {
      let refused = 0
      await runDockerCli({
        executable: request.executable,
        argv: ["-e", ""],
        timeoutMs: 2_000,
        outputLimitBytes: 1_024,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
        onSpawnSuccess: () => {
          refused += 1
        },
      })
      expect(refused).toBe(0)
    }
  })

  it("pins context and rejects engine retargets before and after a daemon call", async () => {
    const root = mkdtempSync(join(tmpdir(), "goppi-docker-session-"))
    try {
      vi.stubEnv("DOCKER_HOST", undefined)
      vi.stubEnv("DOCKER_CONTEXT", undefined)
      const executable = join(root, "docker.mjs")
      const engine = join(root, "engine")
      const marker = join(root, "marker")
      writeFileSync(engine, "engine-a")
      writeFileSync(
        executable,
        [
          `#!${process.execPath}`,
          `import { readFileSync, writeFileSync } from "node:fs"`,
          `const [command] = process.argv.slice(2)`,
          `if (command === "context") { process.stdout.write("context-a\\n"); process.exit(0) }`,
          `if (command === "info") { process.stdout.write(JSON.stringify(readFileSync(${JSON.stringify(engine)}, "utf8")) + "\\n"); process.exit(0) }`,
          `if (command === "touch") { writeFileSync(${JSON.stringify(marker)}, process.env.DOCKER_CONTEXT ?? ""); process.exit(0) }`,
          `if (command === "retarget") { writeFileSync(${JSON.stringify(engine)}, "engine-b"); process.stderr.write("No such container\\n"); process.exit(1) }`,
        ].join("\n"),
      )
      chmodSync(executable, 0o700)
      const captured = await captureDockerDaemonSession({ executable, timeoutMs: 2_000 })
      expect(captured).toMatchObject({
        kind: "ready",
        session: { binding: { context_name: "context-a", engine_id: "engine-a" } },
      })
      if (captured.kind !== "ready") return
      const touched = await withDockerDaemonSession(captured.session, () =>
        runDockerCli({
          executable,
          argv: ["touch"],
          timeoutMs: 2_000,
          outputLimitBytes: 1_024,
          environment: { DOCKER_CONTEXT: "context-b" },
        }),
      )
      expect(touched).toMatchObject({ kind: "completed", exitCode: 0 })
      expect(readFileSync(marker, "utf8")).toBe("context-a")

      writeFileSync(engine, "engine-b")
      rmSync(marker)
      const rejectedBefore = await withDockerDaemonSession(captured.session, () =>
        runDockerCli({ executable, argv: ["touch"], timeoutMs: 2_000, outputLimitBytes: 1_024 }),
      )
      expect(rejectedBefore).toMatchObject({
        kind: "spawn_error",
        code: "DOCKER_DAEMON_BINDING_MISMATCH",
      })
      expect(existsSync(marker)).toBe(false)

      writeFileSync(engine, "engine-a")
      const recaptured = await captureDockerDaemonSession({ executable, timeoutMs: 2_000 })
      expect(recaptured.kind).toBe("ready")
      if (recaptured.kind !== "ready") return
      const rejectedAfter = await withDockerDaemonSession(recaptured.session, () =>
        runDockerCli({
          executable,
          argv: ["retarget"],
          timeoutMs: 2_000,
          outputLimitBytes: 1_024,
        }),
      )
      expect(rejectedAfter).toMatchObject({
        kind: "spawn_error",
        code: "DOCKER_DAEMON_BINDING_MISMATCH",
      })
      writeFileSync(engine, "engine-a")
      const poisoned = await withDockerDaemonSession(recaptured.session, () =>
        runDockerCli({ executable, argv: ["touch"], timeoutMs: 2_000, outputLimitBytes: 1_024 }),
      )
      expect(poisoned).toMatchObject({
        kind: "spawn_error",
        code: "DOCKER_DAEMON_BINDING_MISMATCH",
      })
      expect(existsSync(marker)).toBe(false)
    } finally {
      vi.unstubAllEnvs()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("rechecks an unavailable post-call engine ID and leaves cleanup recoverable", async () => {
    for (const scenario of [
      {
        label: "one transient unavailable probe",
        engineReads: ["engine-a", "engine-a", null, "engine-a"],
        outcome: "completed",
      },
      {
        label: "two unavailable probes before cleanup",
        engineReads: ["engine-a", "engine-a", null, null, "engine-a", "engine-a"],
        outcome: "unavailable",
      },
      {
        label: "unavailable probe followed by a different engine",
        engineReads: ["engine-a", "engine-a", null, "engine-b"],
        outcome: "mismatch",
      },
    ] as const) {
      const root = mkdtempSync(join(tmpdir(), "goppi-docker-session-unavailable-"))
      try {
        const executable = join(root, "docker.mjs")
        const reads = join(root, "reads.json")
        const count = join(root, "count")
        const marker = join(root, "marker")
        writeFileSync(reads, JSON.stringify(scenario.engineReads))
        writeFileSync(count, "0")
        writeFileSync(
          executable,
          [
            `#!${process.execPath}`,
            `import { appendFileSync, readFileSync, writeFileSync } from "node:fs"`,
            `const [command] = process.argv.slice(2)`,
            `if (command === "context") { process.stdout.write("context-a\\n"); process.exit(0) }`,
            `if (command === "info") { const index = Number(readFileSync(${JSON.stringify(count)}, "utf8")); writeFileSync(${JSON.stringify(count)}, String(index + 1)); const value = JSON.parse(readFileSync(${JSON.stringify(reads)}, "utf8"))[index]; if (value === null) process.exit(1); process.stdout.write(JSON.stringify(value) + "\\n"); process.exit(0) }`,
            `if (command === "start" || command === "cleanup") { appendFileSync(${JSON.stringify(marker)}, command + "\\n"); process.exit(0) }`,
          ].join("\n"),
        )
        chmodSync(executable, 0o700)
        const captured = await captureDockerDaemonSession({ executable, timeoutMs: 2_000 })
        expect(captured.kind, scenario.label).toBe("ready")
        if (captured.kind !== "ready") continue

        const started = await withDockerDaemonSession(captured.session, () =>
          runDockerCli({
            executable,
            argv: ["start"],
            timeoutMs: 2_000,
            outputLimitBytes: 1_024,
          }),
        )
        if (scenario.outcome === "completed") {
          expect(started, scenario.label).toMatchObject({ kind: "completed", exitCode: 0 })
          expect(readFileSync(marker, "utf8")).toBe("start\n")
          continue
        }
        expect(started, scenario.label).toMatchObject({
          kind: "spawn_error",
          code:
            scenario.outcome === "mismatch"
              ? "DOCKER_DAEMON_BINDING_MISMATCH"
              : "DOCKER_DAEMON_BINDING_UNAVAILABLE",
        })
        const cleaned = await withDockerDaemonSession(captured.session, () =>
          runDockerCli({
            executable,
            argv: ["cleanup"],
            timeoutMs: 2_000,
            outputLimitBytes: 1_024,
          }),
        )
        if (scenario.outcome === "mismatch") {
          expect(cleaned, scenario.label).toMatchObject({
            kind: "spawn_error",
            code: "DOCKER_DAEMON_BINDING_MISMATCH",
          })
          expect(readFileSync(marker, "utf8")).toBe("start\n")
          expect(readFileSync(count, "utf8")).toBe("4")
        } else {
          expect(cleaned, scenario.label).toMatchObject({ kind: "completed", exitCode: 0 })
          expect(readFileSync(marker, "utf8")).toBe("start\ncleanup\n")
        }
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    }
  })

  it("copies fragmented child output only within a linear byte budget", async () => {
    const concat = vi.spyOn(Buffer, "concat")
    try {
      const result = await runDockerCli({
        executable: process.execPath,
        argv: [
          "-e",
          "let n=0;const timer=setInterval(()=>{process.stdout.write(Buffer.alloc(1024,120));if(++n===128)clearInterval(timer)},1)",
        ],
        timeoutMs: 3_000,
        outputLimitBytes: 128 * 1_024,
      })

      expect(result).toMatchObject({ kind: "completed", exitCode: 0 })
      expect(result.stdout.byteLength).toBe(128 * 1_024)
      const copiedBytes = concat.mock.calls.reduce(
        (sum, [chunks]) => sum + chunks.reduce((length, chunk) => length + chunk.byteLength, 0),
        0,
      )
      expect(copiedBytes).toBeLessThanOrEqual(2 * 128 * 1_024)
    } finally {
      concat.mockRestore()
    }
  })
  it.each([undefined, ""])("accepts fast process exits with empty stdin (%s)", async (stdin) => {
    // Fast non-reading commands can close their pipe before a zero-byte write
    // reaches it on Linux. Closing without a payload must retain their success.
    for (let attempt = 0; attempt < 64; attempt += 1) {
      const result = await runDockerCli({
        executable: "/bin/sh",
        argv: ["-c", "printf ready"],
        timeoutMs: 2_000,
        outputLimitBytes: 1_024,
        ...(stdin === undefined ? {} : { stdin }),
      })
      expect(result).toMatchObject({ kind: "completed", exitCode: 0 })
      expect(outputBytes(result)).toEqual({ stdout: Buffer.from("ready"), stderr: Buffer.alloc(0) })
    }
  })
  it("allows output exactly at the inclusive byte limit", async () => {
    const result = await runDockerCli({
      executable: process.execPath,
      argv: ["-e", "process.stdout.write('x'.repeat(1024))"],
      timeoutMs: 2_000,
      outputLimitBytes: 1_024,
    })

    expect(result).toMatchObject({ kind: "completed", exitCode: 0 })
    expect(result.stdout.byteLength).toBe(1_024)
  })

  it("kills a subprocess after the first byte beyond the output limit", async () => {
    const result = await runDockerCli({
      executable: process.execPath,
      argv: ["-e", "process.stdout.write('x'.repeat(1025));setInterval(()=>{},1000)"],
      timeoutMs: 2_000,
      outputLimitBytes: 1_024,
    })

    expect(result.kind).toBe("output_limit")
    expect(result.stdout.byteLength + result.stderr.byteLength).toBe(1_024)
  })

  it("captures output as the bytes the process wrote, UTF-8 or not", async () => {
    const result = await runDockerCli({
      executable: process.execPath,
      argv: ["-e", "process.stdout.write(Buffer.alloc(400, 0xff))"],
      timeoutMs: 2_000,
      outputLimitBytes: 1_024,
    })

    expect(result).toMatchObject({ kind: "completed", exitCode: 0 })
    expect(outputBytes(result)).toEqual({
      stdout: Buffer.alloc(400, 0xff),
      stderr: Buffer.alloc(0),
    })
    // The stream has no lossy text: it is exact UTF-8 or none, and never becomes text implicitly.
    expect(result.stdout.exactText()).toBeNull()
    expect(() => `${result.stdout}`).toThrow("CAPTURED_STREAM_TEXT_IMPLICIT")
  })

  it("shares the byte limit across channels and reports only accepted stdout bytes", async () => {
    const acceptedChunks: Uint8Array[] = []
    const result = await runDockerCli({
      executable: process.execPath,
      argv: [
        "-e",
        "process.stdout.write('😀');setTimeout(()=>process.stderr.write('!'),30);setTimeout(()=>process.stdout.write('é'),60);setInterval(()=>{},1000)",
      ],
      timeoutMs: 2_000,
      outputLimitBytes: 6,
      onStdoutChunk(chunk) {
        acceptedChunks.push(chunk)
      },
    })

    // Six bytes in all; the cap cuts `é` after its first byte, which is kept as written.
    expect(result.kind).toBe("output_limit")
    expect(outputBytes(result)).toEqual({
      stdout: Buffer.from("😀é").subarray(0, 5),
      stderr: Buffer.from("!"),
    })
    expect(Buffer.concat(acceptedChunks).equals(Buffer.from("😀é").subarray(0, 5))).toBe(true)
  })

  it("honors a signal that was aborted before spawn", async () => {
    const controller = new AbortController()
    controller.abort()

    await expect(
      runDockerCli({
        executable: "/must/not/run",
        argv: [],
        timeoutMs: 2_000,
        outputLimitBytes: 1_024,
        signal: controller.signal,
      }),
    ).resolves.toMatchObject({
      kind: "aborted",
      stdout: expect.objectContaining({ byteLength: 0 }),
      stderr: expect.objectContaining({ byteLength: 0 }),
    })
  })

  it("retains accepted output when an active signal aborts the subprocess", async () => {
    const controller = new AbortController()
    const result = await runDockerCli({
      executable: process.execPath,
      argv: ["-e", "process.stdout.write('ready');setInterval(()=>{},1000)"],
      timeoutMs: 2_000,
      outputLimitBytes: 1_024,
      signal: controller.signal,
      onStdoutChunk() {
        controller.abort()
      },
    })

    expect(result.kind).toBe("aborted")
    expect(outputBytes(result)).toEqual({ stdout: Buffer.from("ready"), stderr: Buffer.alloc(0) })
  })

  it.each(["aborted", "timeout"] as const)(
    "promptly closes inherited pipes and stops owned descendants on %s",
    async (reason) => {
      if (process.platform === "win32") return
      const controller = new AbortController()
      let observed = ""
      const started = performance.now()
      const result = await runDockerCli({
        executable: process.execPath,
        argv: [
          "-e",
          "const {spawn}=require('node:child_process');const grandchild=spawn(process.execPath,['-e','setTimeout(()=>{},3000)'],{stdio:'inherit'});process.stdout.write('pid:'+grandchild.pid+'\\nready\\n');setInterval(()=>{},1000)",
        ],
        timeoutMs: reason === "timeout" ? 250 : 3_500,
        outputLimitBytes: 1_024,
        signal: controller.signal,
        onStdoutChunk(chunk) {
          observed += Buffer.from(chunk).toString("utf8")
          if (reason === "aborted" && observed.includes("ready\n")) controller.abort()
        },
      })
      const elapsedMs = performance.now() - started
      const grandchildPid = Number(result.stdout.exactText()?.match(/^pid:(\d+)\n/)?.[1])

      expect(result.kind).toBe(reason)
      expect(Number.isSafeInteger(grandchildPid)).toBe(true)
      expect(elapsedMs).toBeLessThan(1_500)
      await vi.waitFor(() => expect(processIsRunning(grandchildPid)).toBe(false), {
        timeout: 500,
        interval: 25,
      })
    },
  )

  it("terminates a client that closes stdin before accepting the input", async () => {
    const result = await runDockerCli({
      executable: process.execPath,
      argv: ["-e", "require('node:fs').closeSync(0);setInterval(()=>{},1000)"],
      stdin: "x".repeat(1_048_576),
      timeoutMs: 2_000,
      outputLimitBytes: 1_024,
    })

    expect(result.kind).toBe("stdin_error")
  })

  it("streams iterable stdin with backpressure and keeps a discarded stdout out of capture", async () => {
    // Given 8 MiB of stdin from an iterable and a child that echoes it
    async function* input() {
      for (let index = 0; index < 128; index += 1) yield Buffer.alloc(64 * 1_024, index)
    }
    let delivered = 0
    // When stdout is discarded but observed
    const result = await runDockerCli({
      executable: process.execPath,
      argv: ["-e", "process.stdin.pipe(process.stdout)"],
      stdin: input(),
      timeoutMs: 10_000,
      outputLimitBytes: 8 * 1_048_576,
      discardStdout: true,
      onStdoutChunk: (chunk) => {
        delivered += chunk.byteLength
      },
    })
    // Then every byte arrives through the callback, counted but not captured
    expect(result).toMatchObject({ kind: "completed", exitCode: 0 })
    expect(delivered).toBe(8 * 1_048_576)
    expect(result.stdout.byteLength).toBe(0)

    // A discarded stdout still counts toward the output limit
    const limited = await runDockerCli({
      executable: process.execPath,
      argv: ["-e", "process.stdout.write('x'.repeat(2048))"],
      timeoutMs: 2_000,
      outputLimitBytes: 1_024,
      discardStdout: true,
      onStdoutChunk: () => {},
    })
    expect(limited.kind).toBe("output_limit")
  })

  it("reports a child that stops reading a streamed stdin by its own exit and output", async () => {
    async function* input() {
      for (let index = 0; index < 256; index += 1) yield Buffer.alloc(64 * 1_024, index)
    }
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const result = await runDockerCli({
        executable: process.execPath,
        argv: ["-e", "process.stdout.write('diagnostic');process.exit(3)"],
        stdin: input(),
        timeoutMs: 5_000,
        outputLimitBytes: 1_024,
      })
      expect(result).toMatchObject({ kind: "completed", exitCode: 3 })
      expect(result.stdout.exactText()).toBe("diagnostic")
    }
  })

  it("stops the child when an iterable stdin fails", async () => {
    async function* input() {
      yield Buffer.from("partial")
      throw new Error("source changed")
    }
    const result = await runDockerCli({
      executable: process.execPath,
      argv: ["-e", "setInterval(()=>{},1000)"],
      stdin: input(),
      timeoutMs: 5_000,
      outputLimitBytes: 1_024,
    })
    expect(result.kind).toBe("stdin_error")
  })

  it("reports only accepted stdout bytes with monotonic host-derived timestamps", async () => {
    const captures: { chunk: string; timestamp: bigint }[] = []
    const result = await runDockerCli({
      executable: process.execPath,
      argv: [
        "-e",
        "process.stdout.write('first\\n');setTimeout(()=>process.stdout.write('second\\n'),20)",
      ],
      timeoutMs: 2_000,
      outputLimitBytes: 1_024,
      onStdoutChunk(chunk, observedAtUnixNano) {
        captures.push({
          chunk: Buffer.from(chunk).toString("utf8"),
          timestamp: BigInt(observedAtUnixNano),
        })
      },
    })

    expect(result).toMatchObject({ kind: "completed", exitCode: 0 })
    expect(captures.map((capture) => capture.chunk).join("")).toBe("first\nsecond\n")
    expect(captures.length).toBeGreaterThanOrEqual(1)
    expect(
      captures.every((capture, index) => {
        const previous = captures[index - 1]
        return previous === undefined || capture.timestamp >= previous.timestamp
      }),
    ).toBe(true)
  })

  it("turns a stdout callback exception into a bounded abort", async () => {
    const result = await runDockerCli({
      executable: process.execPath,
      argv: ["-e", "process.stdout.write('event');setInterval(()=>{},1000)"],
      timeoutMs: 2_000,
      outputLimitBytes: 1_024,
      onStdoutChunk() {
        throw new Error("controller rejected stream")
      },
    })

    expect(result.kind).toBe("aborted")
    expect(result.stdout.exactText()).toBe("event")
  })
})

function processIsRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  if (process.platform === "linux") {
    try {
      const status = readFileSync(`/proc/${pid}/stat`, "utf8")
      return !/^\d+ \(.+\) Z /.test(status)
    } catch {
      return false
    }
  }
  return true
}
