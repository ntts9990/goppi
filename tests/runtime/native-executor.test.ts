import { createHash } from "node:crypto"
import {
  access,
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest"
import {
  calculateAnyNativeRequestDigest,
  type NativeErrorCode,
  type NativeProcessRequest,
  type NativeProcessRequestV2,
  sealNativeProcessReceipt,
  verifyNativeProcessReceipt,
} from "../../src/runtime/native-contracts.js"
import {
  classifyNativeInvocationStart,
  createLocalNativeExecutor,
  type NativeInvocationStart,
} from "../../src/runtime/native-executor.js"
import { inspectNativeExecutable, readNativeExecutable } from "../../src/runtime/native-material.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import {
  HOMEBREW_NODE_COMMANDS,
  machOExecutable,
  OFFICIAL_NODE_COMMANDS,
} from "../support/mach-o-fixture.js"

const digest = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`
async function fixture(onValidate?: () => void) {
  const root = await mkdtemp(join(tmpdir(), "goppi-native-executor-"))
  const relative = `.goppi/workspaces/${"a".repeat(64)}/baseline`
  const sourcePath = join(root, relative)
  await mkdir(sourcePath, { recursive: true })
  for (const part of [".goppi", ".goppi/workspaces", `.goppi/workspaces/${"a".repeat(64)}`])
    await chmod(join(root, part), 0o700)
  const executable = process.execPath
  const request: NativeProcessRequest = {
    schema: "goppi.native_process_request.v1",
    attempt_id: "attempt",
    operation: "runner",
    profile_identity_digest: digest(Buffer.from("profile")),
    executable: {
      path: executable,
      content_digest: (await inspectNativeExecutable(executable)).contentDigest,
    },
    argv: [
      "-e",
      "process.stdin.on('data',b=>process.stdout.write(b));process.stderr.write(process.env.PRIVATE_TOKEN||'missing')",
    ],
    harness_snapshot: {
      source_leaf_relative: relative,
      source_digest: digest(Buffer.from("snapshot")),
    },
    working_directory_relative: ".",
    stdin: { content: "secret-stdin", max_bytes: 1024 },
    environment: {},
    private_environment_names: ["PRIVATE_TOKEN"],
    limits: {
      workload_timeout_ms: 10000,
      termination_grace_ms: 20,
      stdout_bytes: 1024,
      stderr_bytes: 1024,
    },
  }
  const executor = createLocalNativeExecutor({
    projectRoot: root,
    snapshotValidator: async () => {
      onValidate?.()
      return { sourcePath }
    },
  })
  return { root, request, executor }
}
describe("durable native executor", () => {
  afterEach(() => {
    vi.doUnmock("node:os")
    vi.doUnmock("node:fs/promises")
    vi.doUnmock("../../src/runtime/native-cache.js")
    vi.doUnmock("../../src/runtime/native-material.js")
    vi.doUnmock("../../src/runtime/native-run-directory.js")
    vi.resetModules()
  })
  it.each<readonly [NativeErrorCode, NativeInvocationStart]>([
    ["INVALID_REQUEST", "observed_not_started"],
    ["INPUT_LIMIT", "observed_not_started"],
    ["NATIVE_PLATFORM_UNSUPPORTED", "observed_not_started"],
    ["EXECUTABLE_IDENTITY_MISMATCH", "observed_not_started"],
    ["ATTEMPT_CONFLICT", "observed_not_started"],
    ["ATTEMPT_IN_PROGRESS", "observed_not_started"],
    ["ABORTED", "observed_not_started"],
    ["PRIVATE_ENVIRONMENT_INVALID", "observed_not_started"],
    ["EXECUTABLE_LOCATION_DEPENDENT", "observed_not_started"],
    ["RUN_DIRECTORY_UNAVAILABLE", "observed_not_started"],
    ["STATE_TOO_LARGE", "unresolved"],
    ["STORAGE_FAILED", "unresolved"],
  ])("classifies unavailable %s for this call", (code, expected) => {
    expect(classifyNativeInvocationStart({ kind: "unavailable", code, retryable: true })).toBe(
      expected,
    )
  })
  it("classifies this call's start without confusing stored or contradictory receipts", async () => {
    const { root, request, executor } = await fixture()
    try {
      const observed = await executor.execute(request, {
        privateEnvironment: () => ({ PRIVATE_TOKEN: "fixture" }),
      })
      expect(observed.kind).toBe("observed")
      if (observed.kind !== "observed") return
      expect(classifyNativeInvocationStart(observed)).toBe("observed")

      const recorded = await executor.execute(request)
      expect(recorded.kind).toBe("recorded")
      expect(classifyNativeInvocationStart(recorded)).toBe("observed_not_started")
      expect(
        classifyNativeInvocationStart({ kind: "unavailable", code: "ABORTED", retryable: false }),
      ).toBe("observed_not_started")
      expect(
        classifyNativeInvocationStart({
          kind: "unavailable",
          code: "ATTEMPT_IN_PROGRESS",
          retryable: true,
        }),
      ).toBe("observed_not_started")
      expect(
        classifyNativeInvocationStart({
          kind: "unavailable",
          code: "STORAGE_FAILED",
          retryable: true,
        }),
      ).toBe("unresolved")

      const { content_digest: _digest, ...payload } = observed.receipt
      const noStartReceipt = sealNativeProcessReceipt({
        ...payload,
        observed_started_at: null,
        process_instance_id: null,
        observed_pid: null,
        observed_pgid: null,
        termination_reason: "start_failed",
        exit_code: null,
        output_available: false,
        stdout: { bytes: 0, digest: null, truncated: false },
        stderr: { bytes: 0, digest: null, truncated: false },
      })
      const failedBeforeStart = {
        ...observed,
        process: {
          kind: "spawn_error" as const,
          code: "ENOENT",
          stdout: "" as const,
          stderr: "" as const,
        },
        receipt: noStartReceipt,
      }
      expect(classifyNativeInvocationStart(failedBeforeStart)).toBe("observed_not_started")
      expect(
        classifyNativeInvocationStart({
          ...failedBeforeStart,
          process: { ...failedBeforeStart.process, code: "SUPERVISOR_FAILED" },
          cleanup: "pending",
        }),
      ).toBe("unresolved")
      const contradictory = sealNativeProcessReceipt({
        ...payload,
        observed_started_at: null,
        process_instance_id: null,
        observed_pid: null,
        observed_pgid: null,
        termination_reason: "start_failed",
        exit_code: null,
      })
      expect(classifyNativeInvocationStart({ ...observed, receipt: contradictory })).toBe(
        "unresolved",
      )

      const startedButUnsettledReceipt = sealNativeProcessReceipt({
        ...payload,
        termination_reason: "outcome_unknown_after_start",
        exit_code: null,
        output_available: false,
        stdout: { bytes: 0, digest: null, truncated: false },
        stderr: { bytes: 0, digest: null, truncated: false },
      })
      expect(
        classifyNativeInvocationStart({
          ...failedBeforeStart,
          receipt: startedButUnsettledReceipt,
          cleanup: "pending",
        }),
      ).toBe("observed")

      for (const kind of ["timeout", "output_limit"] as const) {
        const terminalReceipt = sealNativeProcessReceipt({
          ...payload,
          termination_reason: kind,
          exit_code: null,
          stdout: {
            bytes: 1,
            digest: digest(Buffer.from("x")),
            truncated: kind === "output_limit",
          },
          stderr: { bytes: 0, digest: digest(Buffer.alloc(0)), truncated: false },
        })
        expect(
          classifyNativeInvocationStart({
            ...observed,
            process: { kind, stdout: "x", stderr: "" },
            receipt: terminalReceipt,
          }),
        ).toBe("observed")
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it("executes once and never persists private values or raw output", async () => {
    // Given
    const { root, request, executor } = await fixture()
    try {
      // When
      const result = await executor.execute(request, {
        privateEnvironment: () => ({ PRIVATE_TOKEN: "secret-environment" }),
      })
      // Then
      expect(result.kind).toBe("observed")
      if (result.kind === "observed") {
        expect(result.process).toMatchObject({
          kind: "completed",
          exitCode: 0,
          stdout: "secret-stdin",
          stderr: "secret-environment",
        })
        expect(result.receipt.backend).toBe("native")
        expect(result.cleanup).toBe("complete")
        expect(verifyNativeProcessReceipt(result.receipt).content_digest).toBe(
          result.receipt.content_digest,
        )
      }
      const again = await executor.execute(request, {
        privateEnvironment: () => {
          throw new Error("must not resolve twice")
        },
      })
      expect(again.kind).toBe("recorded")
      const freshExecutor = createLocalNativeExecutor({
        projectRoot: root,
        snapshotValidator: async () => {
          throw new Error("recorded evidence must recover before validation or dispatch")
        },
      })
      await expect(
        freshExecutor.execute(request, {
          privateEnvironment: () => {
            throw new Error("recorded evidence must recover before private input resolution")
          },
        }),
      ).resolves.toMatchObject({
        kind: "recorded",
        receipt: result.kind === "observed" ? result.receipt : undefined,
      })
      const files = await readdir(join(root, ".goppi/native-attempts/attempt"))
      for (const file of files.filter((name) => name.endsWith(".json"))) {
        const content = await readFile(join(root, ".goppi/native-attempts/attempt", file), "utf8")
        expect(content).not.toContain("secret-stdin")
        expect(content).not.toContain("secret-environment")
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it("checks a final admission hook at the native spawn boundary", async () => {
    const { root, request } = await fixture()
    const marker = join(root, "spawned-after-revocation")
    let checks = 0
    try {
      const executor = createLocalNativeExecutor({
        projectRoot: root,
        snapshotValidator: async () => ({
          sourcePath: join(root, request.harness_snapshot.source_leaf_relative),
        }),
        beforeSpawn: async () => {
          checks += 1
          throw new Error("final admission revoked")
        },
      })
      await expect(
        executor.execute({
          ...request,
          argv: ["-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`],
          private_environment_names: [],
        }),
      ).rejects.toThrow("final admission revoked")
      expect(checks).toBe(1)
      await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  async function repeatedLaunch() {
    const { root, request } = await fixture()
    const base = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-source-io-"))
    onTestFinished(async () => {
      await rm(base, { recursive: true, force: true })
      await rm(root, { recursive: true, force: true })
    })
    const second = join(base, "other")
    const bases = [join(base, "first"), second]
    for (const directory of bases) await mkdir(directory)
    const path = join(await realpath(root), "runner")
    const bytes = Buffer.from('#!/bin/sh\nprintf "%s" "$0"\n')
    await writeFile(path, bytes, { mode: 0o700 })
    const bound = {
      ...request,
      executable: { path, content_digest: digest(bytes) },
      argv: [],
      private_environment_names: [],
    }
    const faults = { reads: new Set<string>(), noRunRoot: false }
    vi.resetModules()
    vi.doMock("node:fs/promises", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:fs/promises")>()
      return {
        ...actual,
        open: async (...args: Parameters<typeof actual.open>) => {
          const handle = await actual.open(...args)
          if (faults.reads.delete(String(args[0]))) {
            vi.spyOn(handle, "read").mockRejectedValueOnce(
              Object.assign(new Error("EIO"), { code: "EIO" }),
            )
          }
          return handle
        },
      }
    })
    vi.doMock("../../src/runtime/native-run-directory.js", async (importOriginal) => {
      const actual =
        await importOriginal<typeof import("../../src/runtime/native-run-directory.js")>()
      return {
        ...actual,
        locateNativeRunRoot: (project: string) =>
          actual.locateNativeRunRoot(project, faults.noRunRoot ? [project] : undefined),
      }
    })
    // Keep both real snapshot bases private to this test, including the copy we remove.
    vi.doMock("../../src/runtime/native-cache.js", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../../src/runtime/native-cache.js")>()
      const place: typeof actual.placeNativeExecutable = (project, input) =>
        actual.placeNativeExecutable(project, input, bases)
      const reuse: typeof actual.reuseNativeExecutable = (project, input, limit, unlisted) =>
        actual.reuseNativeExecutable(project, input, limit, unlisted, bases)
      return { ...actual, placeNativeExecutable: place, reuseNativeExecutable: reuse }
    })
    const { createLocalNativeExecutor: create } = await import(
      "../../src/runtime/native-executor.js"
    )
    const fresh = () =>
      create({
        projectRoot: root,
        snapshotValidator: async () => ({ sourcePath: root }),
      })
    const executor = fresh()
    const first = await executor.execute(bound)
    if (first.kind !== "observed") throw new Error("Expected a successful first launch")
    expect(first.process).toMatchObject({ kind: "completed", exitCode: 0 })
    const snapshot = first.process.stdout
    expect(snapshot.startsWith(join(base, "first", "/"))).toBe(true)
    expect(snapshot.endsWith("/0/bin/runner")).toBe(true)
    return { root, path, snapshot, bases, second, bytes, bound, fresh, executor, faults }
  }

  // Source verification precedes placement in a fresh executor. A repeated launch
  // must give the same answer even when both sides of the paired read fail.
  describe.each(["normal", "fallback", "last read fails", "no bases", "no run root"])(
    "snapshot placement: %s",
    (placement) => {
      it.each(["valid", "mismatch", "ENOENT", "EIO"])(
        "preserves source priority for %s",
        async (source) => {
          const { root, path, snapshot, bases, second, bytes, bound, fresh, executor, faults } =
            await repeatedLaunch()
          const readFailure = placement === "fallback" || placement === "last read fails"
          if (placement === "last read fails") bases.pop()
          if (placement === "no bases") bases.fill(root)
          faults.noRunRoot = placement === "no run root"
          if (source === "ENOENT") await rm(path)
          if (source === "mismatch") await writeFile(path, bytes.toString().replace("$0", "$1"))
          expect(await readdir(second)).toEqual([])
          for (const attempt_id of ["reused", "fresh"]) {
            if (readFailure) faults.reads.add(snapshot)
            if (source === "EIO") faults.reads.add(path)
            const current = attempt_id === "fresh" ? fresh() : executor
            const result = await current.execute({ ...bound, attempt_id })
            expect(faults.reads.has(path)).toBe(false)
            if (source === "valid" && (placement === "normal" || placement === "fallback")) {
              expect(faults.reads.size).toBe(0)
              expect(result).toMatchObject({
                kind: "observed",
                process: { kind: "completed", exitCode: 0 },
              })
              if (result.kind !== "observed") throw new Error("Expected a working snapshot")
              expect(classifyNativeInvocationStart(result)).toBe("observed")
              if (placement === "normal") expect(result.process.stdout).toBe(snapshot)
              else expect(result.process.stdout.startsWith(join(second, "/"))).toBe(true)
              expect(await readFile(result.process.stdout)).toEqual(bytes)
            } else {
              const retryable = source === "ENOENT" || source === "EIO"
              const code = retryable
                ? "STORAGE_FAILED"
                : source === "mismatch"
                  ? "EXECUTABLE_IDENTITY_MISMATCH"
                  : "RUN_DIRECTORY_UNAVAILABLE"
              expect(result, attempt_id).toEqual({ kind: "unavailable", code, retryable })
              expect(classifyNativeInvocationStart(result)).toBe(
                retryable ? "unresolved" : "observed_not_started",
              )
              await expect(
                access(join(root, ".goppi/native-attempts", attempt_id)),
              ).rejects.toMatchObject({ code: "ENOENT" })
              expect(await readdir(second)).toEqual([])
            }
            expect(await readFile(snapshot)).toEqual(bytes)
          }
        },
      )
    },
  )

  it.each(["ENOENT", "EIO"])("keeps source %s retryable with a missing snapshot", async (code) => {
    const { root, path, snapshot, second, bound, executor, faults } = await repeatedLaunch()
    await rm(snapshot)
    if (code === "ENOENT") await rm(path)
    else faults.reads.add(path)
    const result = await executor.execute({ ...bound, attempt_id: "removed" })
    expect(faults.reads.size).toBe(0)
    expect(result).toEqual({ kind: "unavailable", code: "STORAGE_FAILED", retryable: true })
    expect(classifyNativeInvocationStart(result)).toBe("unresolved")
    await expect(access(join(root, ".goppi/native-attempts/removed"))).rejects.toMatchObject({
      code: "ENOENT",
    })
    await expect(access(snapshot)).rejects.toMatchObject({ code: "ENOENT" })
    expect(await readdir(second)).toEqual([])
  })
  // A copied Homebrew node may need libraries next to it. Use the standalone Linux binary
  // for the live rewrite, and test the same comparison with portable fixtures in native-cache.
  it.runIf(process.platform === "linux")(
    "refuses the next launch when a running Node rewrites its source and restores both times",
    async () => {
      const { root, request, executor } = await fixture()
      const path = join(root, "node")
      const marker = join(root, "unexpected-launch")
      try {
        await copyFile(process.execPath, path)
        await chmod(path, 0o700)
        await utimes(path, 2_100_000_000, 2_000_000_000)
        const before = await lstat(path, { bigint: true })
        const bound = {
          ...request,
          executable: { path, content_digest: request.executable.content_digest },
          private_environment_names: [],
        }
        // The child runs the private snapshot. Change a byte in the final chunk of the
        // original, preserving the inode, length and even the access and modification times.
        const rewrite = `
          const fs = require("node:fs")
          const path = ${JSON.stringify(path)}
          const fd = fs.openSync(path, "r+")
          const offset = fs.fstatSync(fd).size - 1
          const byte = Buffer.alloc(1)
          fs.readSync(fd, byte, 0, 1, offset)
          byte[0] ^= 1
          fs.writeSync(fd, byte, 0, 1, offset)
          fs.futimesSync(fd, 2100000000, 2000000000)
          fs.closeSync(fd)
        `
        await expect(executor.execute({ ...bound, argv: ["-e", rewrite] })).resolves.toMatchObject({
          kind: "observed",
          process: { kind: "completed", exitCode: 0 },
        })
        expect(await lstat(path, { bigint: true })).toMatchObject({
          ino: before.ino,
          size: before.size,
          atimeNs: before.atimeNs,
          mtimeNs: before.mtimeNs,
        })
        await expect(
          executor.execute({
            ...bound,
            attempt_id: "next",
            argv: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran")`],
          }),
        ).resolves.toMatchObject({ kind: "unavailable", code: "EXECUTABLE_IDENTITY_MISMATCH" })
        await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" })
        await expect(access(join(root, ".goppi/native-attempts/next"))).rejects.toMatchObject({
          code: "ENOENT",
        })
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    30_000,
  )
  it("refuses changed executable content before any spawn", async () => {
    // Given
    const { root, request, executor } = await fixture()
    try {
      const executable = join(root, "script")
      await writeFile(executable, "#!/bin/sh\nprintf forbidden\n")
      await chmod(executable, 0o700)
      // When
      const result = await executor.execute({
        ...request,
        executable: { path: executable, content_digest: request.executable.content_digest },
      })
      // Then
      expect(result).toMatchObject({ kind: "unavailable", code: "EXECUTABLE_IDENTITY_MISMATCH" })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  // Homebrew's node loads @rpath/libnode.<abi>.dylib through @loader_path/../lib, so its private
  // copy could not start (dyld aborted it) or would load other code than the original.
  it("refuses an executable that loads libraries next to itself before any copy or spawn", async () => {
    // Given
    const { root, request, executor } = await fixture()
    try {
      const dependent = join(root, "node")
      const bytes = machOExecutable(HOMEBREW_NODE_COMMANDS)
      await writeFile(dependent, bytes, { mode: 0o700 })
      // When
      const result = await executor.execute({
        ...request,
        executable: { path: dependent, content_digest: digest(bytes) },
        argv: [],
        private_environment_names: [],
      })
      // Then
      expect(result).toEqual({
        kind: "unavailable",
        code: "EXECUTABLE_LOCATION_DEPENDENT",
        retryable: false,
      })
      for (const written of [".goppi/native-runtime", ".goppi/native-attempts/attempt"])
        await expect(access(join(root, written))).rejects.toMatchObject({ code: "ENOENT" })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it("still copies and starts a Mach-O executable that loads only absolute libraries", async () => {
    // Given: not runnable as a program, so the start fails after the copy, on any platform
    const { root, request, executor } = await fixture()
    try {
      const official = join(root, "node")
      const bytes = machOExecutable(OFFICIAL_NODE_COMMANDS)
      await writeFile(official, bytes, { mode: 0o700 })
      // When
      const result = await executor.execute({
        ...request,
        executable: { path: official, content_digest: digest(bytes) },
        argv: [],
        private_environment_names: [],
      })
      // Then
      expect(result).toMatchObject({
        kind: "observed",
        cleanup: "complete",
        receipt: { executable_source: "private_content_snapshot" },
      })
      // The copy stands outside the project.
      await expect(access(join(root, ".goppi/native-runtime"))).rejects.toMatchObject({
        code: "ENOENT",
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  // After a file, macOS realpath(3) resolves / and /. to the file and /.. to its directory, and
  // answers ENOTDIR for a name, as Linux realpath(3) does for all four. stat(2) and exec(2) answer
  // ENOTDIR on both, so both platforms refuse them alike.
  it.each(["/", "/.", "/..", "/name"])(
    "refuses a file path followed by %s, which exec cannot run",
    async (suffix) => {
      // Given
      const { root, request, executor } = await fixture()
      const marker = join(root, "spawned")
      try {
        const executable = join(root, "tool")
        await writeFile(executable, `#!/bin/sh\nprintf ran > ${JSON.stringify(marker)}\n`, {
          mode: 0o700,
        })
        // When
        const result = await executor.execute({
          ...request,
          executable: {
            path: `${executable}${suffix}`,
            content_digest: digest(await readFile(executable)),
          },
          argv: [],
          private_environment_names: [],
        })
        // Then
        expect(result).toEqual({
          kind: "unavailable",
          code: "EXECUTABLE_IDENTITY_MISMATCH",
          retryable: false,
        })
        await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" })
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )
  it("stops when the reread at the spawn boundary would no longer run the file in place", async () => {
    // Given: the first read runs the file in place and the reread before spawn would copy it
    const { root, request } = await fixture()
    const marker = join(root, "spawned")
    let reads = 0
    try {
      const executable = join(root, "tool")
      await writeFile(executable, `#!/bin/sh\nprintf ran > ${JSON.stringify(marker)}\n`, {
        mode: 0o700,
      })
      vi.resetModules()
      vi.doMock("../../src/runtime/native-material.js", async (importOriginal) => {
        const actual = await importOriginal<typeof import("../../src/runtime/native-material.js")>()
        return {
          ...actual,
          readNativeExecutable: async (
            input: Parameters<typeof actual.readNativeExecutable>[0],
          ): ReturnType<typeof actual.readNativeExecutable> => {
            reads += 1
            const material = await actual.readNativeExecutable(input)
            return {
              ...material,
              executionSource:
                reads === 1 ? "verified_host_system_path" : "private_content_snapshot",
            }
          },
        }
      })
      const { createLocalNativeExecutor: createRereadingExecutor } = await import(
        "../../src/runtime/native-executor.js"
      )
      const executor = createRereadingExecutor({
        projectRoot: root,
        snapshotValidator: async () => ({ sourcePath: root }),
      })
      // When
      const result = await executor.execute({
        ...request,
        executable: { path: executable, content_digest: digest(await readFile(executable)) },
        argv: [],
        private_environment_names: [],
      })
      // Then
      expect(result).toEqual({
        kind: "unavailable",
        code: "EXECUTABLE_IDENTITY_MISMATCH",
        retryable: false,
      })
      expect(reads).toBe(2)
      await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it("refuses an oversized authenticated reservation before process dispatch", async () => {
    const { root, request } = await fixture()
    const marker = join(root, "process-dispatched")
    try {
      vi.resetModules()
      vi.doMock("node:os", async (importOriginal) => ({
        ...(await importOriginal<typeof import("node:os")>()),
        hostname: () => "한".repeat(44_000),
      }))
      const { createLocalNativeExecutor: createBoundedExecutor } = await import(
        "../../src/runtime/native-executor.js"
      )
      const executor = createBoundedExecutor({
        projectRoot: root,
        snapshotValidator: async () => ({ sourcePath: root }),
      })
      const result = await executor.execute({
        ...request,
        argv: ["-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`],
        private_environment_names: [],
      })
      expect(result).toEqual({ kind: "unavailable", code: "STATE_TOO_LARGE", retryable: false })
      await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" })
      await expect(
        access(join(root, ".goppi/native-attempts/attempt/reservation.json")),
      ).rejects.toMatchObject({ code: "ENOENT" })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it.each([
    ["is outside the project", false],
    ["permits execution", true],
  ])("reserves no attempt when no directory for the run %s", async (_label, noexec) => {
    // Given: the one place for run directories is the project itself, or access(2) refuses to
    // execute there, but not in the directory of the executable copies
    const { root, request, executor: ordinary } = await fixture()
    const marker = join(root, "process-dispatched")
    const argv = ["-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`]
    try {
      vi.resetModules()
      vi.doMock("../../src/runtime/native-run-directory.js", async (importOriginal) => {
        const actual =
          await importOriginal<typeof import("../../src/runtime/native-run-directory.js")>()
        return {
          ...actual,
          locateNativeRunRoot: (projectRoot: string) =>
            actual.locateNativeRunRoot(projectRoot, [noexec ? tmpdir() : projectRoot]),
        }
      })
      if (noexec)
        vi.doMock("node:fs/promises", async (importOriginal) => {
          const actual = await importOriginal<typeof import("node:fs/promises")>()
          return {
            ...actual,
            access: async (path: string, mode: number) => {
              if (/\/goppi-\d+\/probe-/u.test(path))
                throw Object.assign(new Error("EACCES"), { code: "EACCES" })
              return actual.access(path, mode)
            },
          }
        })
      const { createLocalNativeExecutor: createConfinedExecutor } = await import(
        "../../src/runtime/native-executor.js"
      )
      const executor = createConfinedExecutor({
        projectRoot: root,
        snapshotValidator: async () => ({ sourcePath: root }),
      })
      // When
      const result = await executor.execute({ ...request, argv, private_environment_names: [] })
      // Then: nothing ran in the project, and the attempt is still free for a later run
      expect(result).toEqual({
        kind: "unavailable",
        code: "RUN_DIRECTORY_UNAVAILABLE",
        retryable: false,
      })
      await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" })
      await expect(access(join(root, ".goppi/native-attempts/attempt"))).rejects.toMatchObject({
        code: "ENOENT",
      })
      expect((await readdir(root)).filter((name) => name.startsWith("goppi-"))).toEqual([])
      await expect(
        ordinary.execute({ ...request, argv, private_environment_names: [] }),
      ).resolves.toMatchObject({ kind: "observed", cleanup: "complete" })
      expect(await readFile(marker, "utf8")).toBe("ran")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it("names the place of the run when a process fails and writes that no space is left", async () => {
    const { root, request, executor } = await fixture()
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined)
    const run = (attempt_id: string, code: string) =>
      executor.execute({
        ...request,
        attempt_id,
        argv: ["-e", `process.stderr.write("ENOSPC: no space left");process.exitCode=${code}`],
        private_environment_names: [],
      })
    try {
      expect(await run("passed", "0")).toMatchObject({ kind: "observed", cleanup: "complete" })
      expect(warn).not.toHaveBeenCalled()
      expect(await run("failed", "1")).toMatchObject({
        kind: "observed",
        process: { kind: "completed", exitCode: 1 },
        cleanup: "complete",
      })
      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0]?.[0])).toContain(
        join(tmpdir(), `goppi-${process.geteuid?.()}`),
      )
    } finally {
      warn.mockRestore()
      await rm(root, { recursive: true, force: true })
    }
  })
  it("gives the process the package type of the project, and nothing else of its package.json", async () => {
    const { root, request, executor } = await fixture()
    try {
      await writeFile(join(root, "package.json"), '{"name":"secret-project","type":"module"}')
      const observed = await executor.execute({
        ...request,
        argv: ["-e", "process.stdout.write(require('node:fs').readFileSync('../package.json'))"],
        private_environment_names: [],
      })
      expect(observed).toMatchObject({
        kind: "observed",
        process: { exitCode: 0, stdout: '{"type":"module"}\n' },
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it("keeps ordinary storage initialization failures retryable", async () => {
    const { root, request } = await fixture()
    try {
      const executor = createLocalNativeExecutor({
        projectRoot: join(root, "missing-project-root"),
        snapshotValidator: async () => ({ sourcePath: root }),
      })
      await expect(
        executor.execute({ ...request, private_environment_names: [] }),
      ).resolves.toEqual({ kind: "unavailable", code: "STORAGE_FAILED", retryable: true })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it("executes a v2 request and binds its receipt to the library closure", async () => {
    let validations = 0
    const { root, request, executor } = await fixture(() => {
      validations += 1
    })
    try {
      const v2: NativeProcessRequestV2 = {
        ...request,
        schema: "goppi.native_process_request.v2",
        private_environment_names: [],
        harness_snapshot: {
          schema: "goppi.native_harness_snapshot_bind.v2",
          source_leaf_relative: `.goppi/cache/workspaces-v2/${request.harness_snapshot.source_digest.slice(7)}`,
          source_digest: request.harness_snapshot.source_digest,
          graph_digest: digest(Buffer.from("graph")),
          materialization_binding_digest: digest(Buffer.from("binding")),
          data_identity_digest: digest(Buffer.from("data-identity")),
        },
      }
      const material = await readNativeExecutable(v2)
      const result = await executor.execute(v2)
      expect(result.kind).toBe("observed")
      if (result.kind === "observed") {
        expect(result.receipt).toMatchObject({
          schema: material.libraryClosureDigest
            ? "goppi.native_process_receipt.v2"
            : "goppi.native_process_receipt.v1",
          request_digest: calculateAnyNativeRequestDigest(v2),
          snapshot_digest: v2.harness_snapshot.source_digest,
          ...(material.libraryClosureDigest === undefined
            ? {}
            : { library_closure_digest: material.libraryClosureDigest }),
        })
      }
      expect(validations).toBe(2)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it("records spontaneous termination as a signal with no invented exit code", async () => {
    // Given
    const { root, request, executor } = await fixture()
    try {
      // When
      const result = await executor.execute({
        ...request,
        argv: ["-e", "process.kill(process.pid,'SIGTERM')"],
        private_environment_names: [],
      })
      // Then
      expect(result.kind).toBe("observed")
      if (result.kind === "observed")
        expect(result.receipt).toMatchObject({
          termination_reason: "signaled",
          exit_code: null,
          exit_signal: "SIGTERM",
        })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it.each(["/bin/echo", "/bin/sh"])(
    "executes protected system command %s through an honestly identified source",
    async (executable) => {
      // Given
      const { root, request, executor } = await fixture()
      try {
        const bound = {
          ...request,
          executable: {
            path: executable,
            content_digest: (await inspectNativeExecutable(executable)).contentDigest,
          },
          argv: executable === "/bin/sh" ? ["-c", "printf native"] : ["native"],
          private_environment_names: [],
        }
        // When
        const result = await executor.execute(bound)
        // Then
        expect(result.kind).toBe("observed")
        if (result.kind === "observed") {
          expect(result.process).toMatchObject({ kind: "completed", exitCode: 0 })
          expect(result.process.stdout.trim()).toBe("native")
          expect(result.receipt.executable_source).toBe(
            process.platform === "darwin"
              ? "verified_host_system_path"
              : "private_content_snapshot",
          )
          expect(result.cleanup).toBe("complete")
        }
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )
  it("runs a snapshot under its requested name so a multi-call executable finds its function", async () => {
    // Given: like BusyBox, the script picks its function by the name it runs under, and is
    // requested through a link whose name differs from its target's
    const { root, request, executor } = await fixture()
    try {
      const target = join(root, "multicall")
      await writeFile(
        target,
        `#!/bin/sh\ncase "\${0##*/}" in\ngreet) printf native ;;\n*) printf "%s: applet not found" "\${0##*/}" >&2; exit 127 ;;\nesac\n`,
        { mode: 0o700 },
      )
      const requested = join(root, "greet")
      await symlink("multicall", requested)
      // When
      const result = await executor.execute({
        ...request,
        executable: { path: requested, content_digest: digest(await readFile(target)) },
        argv: [],
        private_environment_names: [],
      })
      // Then
      expect(result).toMatchObject({
        kind: "observed",
        process: { kind: "completed", exitCode: 0, stdout: "native", stderr: "" },
        receipt: { executable_source: "private_content_snapshot" },
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  // Only macOS runs a protected system command in place, and these fixtures are macOS system
  // files. Linux copies every executable, which the multi-call fixture above covers everywhere.
  describe.skipIf(process.platform !== "darwin")("protected system paths", () => {
    // /usr/bin/bzcmp links to bzdiff, a script that answers as the name it runs under.
    const bzcmpUsage = "Usage: bzcmp [cmp_options] file [file]\n"
    const run = async (path: string) => {
      const { root, request, executor } = await fixture()
      try {
        return await executor.execute({
          ...request,
          executable: { path, content_digest: digest(await readFile(path)) },
          argv: [],
          private_environment_names: [],
        })
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    }
    it("runs a protected system link in place under its own name", async () => {
      // When
      const result = await run("/usr/bin/bzcmp")
      // Then
      expect(result).toMatchObject({
        kind: "observed",
        process: { kind: "completed", exitCode: 1, stdout: bzcmpUsage },
        receipt: { executable_source: "verified_host_system_path" },
      })
    })
    it.each([
      ["its own directory", (directory: string) => directory],
      // The Data volume's mount point spells every writable path under /System.
      ["the Data volume's mount point", (directory: string) => `/System/Volumes/Data${directory}`],
      // APFS matches names case-insensitively, by Unicode case folding.
      ["that mount point in lower case", (directory: string) => `/System/volumes/Data${directory}`],
      [
        "that mount point with a long s",
        (directory: string) => `/System/Volume\u017f/Data${directory}`,
      ],
    ])(
      "copies a link outside the protected paths, spelled through %s, although it reaches a protected file",
      async (_spelling, spell) => {
        // Given: a link its directory's owner can retarget, named bzcmp, to the protected bzdiff
        const directory = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-native-outside-link-"))
        try {
          await symlink("/usr/bin/bzdiff", join(directory, "bzcmp"))
          // When
          const result = await run(join(spell(directory), "bzcmp"))
          // Then
          expect(result).toMatchObject({
            kind: "observed",
            process: { kind: "completed", exitCode: 1, stdout: bzcmpUsage },
            receipt: { executable_source: "private_content_snapshot" },
          })
        } finally {
          await rm(directory, { recursive: true, force: true })
        }
      },
    )
  })
})
