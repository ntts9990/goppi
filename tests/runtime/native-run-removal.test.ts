import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises"
import { dirname, join } from "node:path"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import type { NativeProcessRequest } from "../../src/runtime/native-contracts.js"
import { createLocalNativeExecutor } from "../../src/runtime/native-executor.js"
import { inspectNativeExecutable } from "../../src/runtime/native-material.js"
import { shortTemporaryDirectory } from "../support/native-temporary-root.js"

const DIGEST = `sha256:${"a".repeat(64)}`
const originalExecPath = process.execPath
const created: string[] = []
// These tests move and damage run directories, and their root. No other run may use the same root:
// `scripts/test-storage-linux.mjs` keeps the caller's TMPDIR, which real runs of Goppi use too.
let base: string
beforeAll(async () => {
  base = await shortTemporaryDirectory()
  vi.stubEnv("TMPDIR", base)
})
afterAll(async () => {
  vi.unstubAllEnvs()
  for (const name of ["", "-executables/verifiers"])
    await chmod(join(base, `goppi-${process.geteuid?.()}${name}`), 0o700).catch(() => undefined)
  await rm(base, { recursive: true, force: true })
})
afterEach(async () => {
  process.execPath = originalExecPath
  for (const path of created.splice(0)) {
    await chmod(path, 0o700).catch(() => undefined)
    await rm(path, { recursive: true, force: true })
  }
})
/** Beside the run root, because rename(2) works only in one file system. */
async function directory(name: string): Promise<string> {
  const path = await mkdtemp(join(base, `goppi-native-removal-${name}-`))
  created.push(path)
  return path
}
const missing = async (path: string) =>
  lstat(path).then(
    () => false,
    (cause: NodeJS.ErrnoException) => {
      if (cause.code === "ENOENT") return true
      throw cause
    },
  )

/** A process that writes the path of its run directory to `witness`, runs `body`, and ends. */
async function nativeRun(body: string, limits: Partial<NativeProcessRequest["limits"]> = {}) {
  const project = await directory("project")
  const outside = await directory("outside")
  const witness = join(outside, "witness")
  const script = `
    const fs = require("node:fs"), path = require("node:path")
    const run = path.dirname(process.cwd()), outside = ${JSON.stringify(outside)}
    fs.writeFileSync(outside + "/partial", run)
    fs.renameSync(outside + "/partial", ${JSON.stringify(witness)})
    const waitFor = (file) => { while (!fs.existsSync(file)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10) }
    ${body}
    process.stdout.write("answer")`
  const request: NativeProcessRequest = {
    schema: "goppi.native_process_request.v1",
    attempt_id: "attempt",
    operation: "runner",
    profile_identity_digest: DIGEST,
    executable: {
      path: originalExecPath,
      content_digest: (await inspectNativeExecutable(originalExecPath)).contentDigest,
    },
    argv: ["-e", script],
    harness_snapshot: {
      source_leaf_relative: `.goppi/workspaces/${"a".repeat(64)}/baseline`,
      source_digest: DIGEST,
    },
    working_directory_relative: ".",
    stdin: { content: "", max_bytes: 1024 },
    environment: {},
    private_environment_names: [],
    limits: {
      workload_timeout_ms: 20_000,
      termination_grace_ms: 50,
      stdout_bytes: 1024 * 1024,
      stderr_bytes: 1024 * 1024,
      ...limits,
    },
  }
  const executor = createLocalNativeExecutor({
    projectRoot: project,
    snapshotValidator: async () => ({ sourcePath: project }),
  })
  return {
    project,
    outside,
    request,
    executor,
    runDirectory: async () => {
      await vi.waitFor(() => stat(witness), { timeout: 15_000 })
      const path = await readFile(witness, "utf8")
      created.push(path)
      return path
    },
  }
}

describe("run directory after a native process ended", () => {
  it.each(["removed", "moved"])(
    "is removed when the project was %s during the run",
    async (how) => {
      // Given
      const run = await nativeRun(`waitFor(outside + "/go")`)
      const result = run.executor.execute(run.request)
      const path = await run.runDirectory()
      // When
      if (how === "removed") await rm(run.project, { recursive: true })
      else await rename(run.project, join(run.outside, "moved"))
      await writeFile(join(run.outside, "go"), "")
      // Then: the records are gone, so the result is not usable, and nothing stays outside
      expect(await result).toMatchObject({ kind: "unavailable", code: "STORAGE_FAILED" })
      expect(await missing(path)).toBe(true)
    },
  )

  it.each([
    ["is missing", `fs.unlinkSync(run + "/owner.json")`],
    ["is damaged", `fs.writeFileSync(run + "/owner.json", "{")`],
    ["cannot be read", `fs.chmodSync(run + "/owner.json", 0)`],
    ["is too large", `fs.appendFileSync(run + "/owner.json", " ".repeat(4096))`],
    [
      "is a link to a copy of itself",
      `fs.renameSync(run + "/owner.json", run + "/copy"); fs.symlinkSync(run + "/copy", run + "/owner.json")`,
    ],
    [
      "names another attempt",
      `fs.writeFileSync(run + "/owner.json", fs.readFileSync(run + "/owner.json", "utf8").replace('"attempt"', '"another"'))`,
    ],
  ])("stays, with its cleanup pending, when the owner file %s", async (_name, change) => {
    // Given
    const run = await nativeRun(change)
    // When
    const result = await run.executor.execute(run.request)
    // Then: the answer of the finished run is kept, and nothing says that the cleanup is complete
    const path = await run.runDirectory()
    expect(result).toMatchObject({
      kind: "observed",
      cleanup: "pending",
      process: { kind: "completed", exitCode: 0, stdout: "answer" },
    })
    expect((await lstat(join(path, "w"))).isDirectory()).toBe(true)
    expect(await missing(join(run.project, ".goppi/native-attempts/attempt/cleanup.json"))).toBe(
      true,
    )
    // A run directory that stays does not stop the next run.
    expect(
      await run.executor.execute({ ...run.request, attempt_id: "next", argv: ["-e", ""] }),
    ).toMatchObject({ kind: "observed", cleanup: "complete" })
  })

  it.each([
    [
      "a link",
      `fs.renameSync(run, outside + "/away"); fs.symlinkSync(outside + "/target", run)`,
      "target",
    ],
    [
      "another directory with a copy of the owner file",
      `fs.copyFileSync(run + "/owner.json", outside + "/target/owner.json"); fs.renameSync(run, outside + "/away"); fs.renameSync(outside + "/target", run)`,
      undefined,
    ],
  ])("stays when its place holds %s", async (_name, change, target) => {
    // Given: a directory of another owner, which the process puts in the place of its own. The
    // temporary directory must be on the file system of the run directory for rename(2).
    const run = await nativeRun(
      `try { ${change} } catch (cause) { if (cause.code === "EXDEV") process.exit(7); throw cause }`,
    )
    await mkdir(join(run.outside, "target"))
    await writeFile(join(run.outside, "target/kept"), "kept")
    // When
    const result = await run.executor.execute(run.request)
    const path = await run.runDirectory()
    if (
      result.kind === "observed" &&
      result.process.kind === "completed" &&
      result.process.exitCode === 7
    )
      return
    // Then
    expect(result).toMatchObject({ kind: "observed", cleanup: "pending" })
    expect(
      await readFile(join(target === undefined ? path : join(run.outside, target), "kept"), "utf8"),
    ).toBe("kept")
    if (target !== undefined) await rm(path)
  })

  it("is removed without a change to what its links lead to", async () => {
    // Given: links to a file and a directory outside, next to a directory that must be opened first
    const run = await nativeRun(`
      fs.symlinkSync(outside + "/target", "to-directory")
      fs.symlinkSync(outside + "/target/file", "to-file")
      fs.mkdirSync("closed")
      fs.symlinkSync(outside + "/target", "closed/to-directory")
      fs.writeFileSync("closed/file", "")
      fs.chmodSync("closed", 0)`)
    const target = join(run.outside, "target")
    await mkdir(target)
    await writeFile(join(target, "file"), "kept")
    await chmod(join(target, "file"), 0o640)
    await chmod(target, 0o510)
    try {
      // When
      const result = await run.executor.execute(run.request)
      // Then
      expect(result).toMatchObject({ kind: "observed", cleanup: "complete" })
      expect(await missing(await run.runDirectory())).toBe(true)
      expect(await readFile(join(target, "file"), "utf8")).toBe("kept")
      expect((await stat(join(target, "file"))).mode & 0o777).toBe(0o640)
      expect((await stat(target)).mode & 0o777).toBe(0o510)
    } finally {
      await chmod(target, 0o700)
    }
  })

  it.each([
    ["mode 000", 0],
    ["read-only, as a Go module cache is", 0o555],
  ])("is removed with a directory of %s in it, and keeps the result", async (_name, mode) => {
    // Given
    const run = await nativeRun(`
      fs.mkdirSync("a/b", { recursive: true })
      fs.writeFileSync("a/b/file", "")
      fs.chmodSync("a/b", ${mode})
      fs.chmodSync("a", ${mode})`)
    // When
    const result = await run.executor.execute(run.request)
    // Then
    expect(result).toMatchObject({
      kind: "observed",
      cleanup: "complete",
      process: { kind: "completed", exitCode: 0, stdout: "answer" },
    })
    expect(await missing(await run.runDirectory())).toBe(true)
  })

  it.each([
    ["the working directory without write permission", ["w"], 0o500],
    ["the closed working directory", ["w"], 0],
    ["each directory in it closed", ["w", "h", "t", "s"], 0],
    ["its own write permission removed", ["."], 0o500],
    ["its own read permission removed", ["."], 0o300],
    ["itself closed", ["."], 0],
    ["itself and each directory in it closed", ["w", "h", "t", "s", "."], 0],
  ])("is removed with %s, and leaves what a link leads to", async (_name, names, mode) => {
    // Given
    const run = await nativeRun(`
      fs.writeFileSync("file", "")
      fs.symlinkSync(outside, "link")
      for (const name of ${JSON.stringify(names)}) fs.chmodSync(path.join(run, name), ${mode})`)
    await chmod(run.outside, 0o750)
    // When
    const result = await run.executor.execute(run.request)
    // Then
    expect(result).toMatchObject({ kind: "observed", cleanup: "complete" })
    const path = await run.runDirectory()
    expect(await missing(path)).toBe(true)
    expect(await readFile(join(run.outside, "witness"), "utf8")).toBe(path)
    expect((await stat(run.outside)).mode & 0o777).toBe(0o750)
  })

  it("has its root again when that was removed between two runs of one executor", async () => {
    // Given
    const run = await nativeRun("")
    const first = await run.executor.execute(run.request)
    const root = dirname(await run.runDirectory())
    await rename(root, join(run.outside, "removed"))
    created.push(join(run.outside, "removed"))
    // When
    const second = await run.executor.execute({ ...run.request, attempt_id: "second" })
    // Then
    for (const result of [first, second])
      expect(result).toMatchObject({ kind: "observed", cleanup: "complete" })
  })

  it("leaves the run directory of a neighbor and the executable copies", async () => {
    // Given
    const run = await nativeRun("")
    const neighbor = await nativeRun(`waitFor(outside + "/go")`)
    const running = neighbor.executor.execute(neighbor.request)
    const path = await neighbor.runDirectory()
    // When
    expect(await run.executor.execute(run.request)).toMatchObject({ cleanup: "complete" })
    // Then
    expect(dirname(await run.runDirectory())).toBe(dirname(path))
    expect((await readdir(path)).sort()).toEqual(["h", "owner.json", "package.json", "s", "t", "w"])
    await writeFile(join(neighbor.outside, "go"), "")
    expect(await running).toMatchObject({ kind: "observed", cleanup: "complete" })
  })
})

describe("run directory of a native process that never started", () => {
  /** A Node executable that waits before it starts, as a supervisor does on a loaded host. */
  async function slowNode(milliseconds: number): Promise<string> {
    const path = join(await directory("slow"), "node")
    await writeFile(
      path,
      `#!/bin/sh\nsleep ${milliseconds / 1000}\nexec "${originalExecPath}" "$@"\n`,
      { mode: 0o700 },
    )
    return path
  }

  /** Runs `argv` with a supervisor that starts after the controller stopped waiting for it. */
  async function lateSupervisor(argv?: readonly string[]) {
    const run = await nativeRun("", { workload_timeout_ms: 100, termination_grace_ms: 0 })
    process.execPath = await slowNode(2_000)
    let path = ""
    const executor = createLocalNativeExecutor({
      projectRoot: run.project,
      snapshotValidator: async () => ({ sourcePath: run.project }),
      beforeSpawn: async () => {
        path = await onlyRunDirectory(run.project)
        created.push(path)
      },
    })
    const result = await executor.execute({
      ...run.request,
      ...(argv === undefined ? {} : { argv }),
    })
    // A process could still start when the result was given.
    expect(result).toMatchObject({
      kind: "observed",
      cleanup: "pending",
      process: { kind: "timeout" },
    })
    expect(await missing(path)).toBe(false)
    return { project: run.project, path, executor }
  }

  it("is removed after a supervisor that never received its configuration ended", async () => {
    // Given: a configuration that does not fit in a socket buffer is still being sent when the
    // controller lets go of the supervisor, so the supervisor receives only a part of it
    const { path, executor } = await lateSupervisor([
      "-e",
      "",
      ...Array.from({ length: 8 }, () => "x".repeat(120_000)),
    ])
    // Then
    await vi.waitFor(async () => expect(await missing(path)).toBe(true), { timeout: 10_000 })
    await vi.waitFor(
      async () =>
        expect(await executor.recover("attempt")).toMatchObject({
          kind: "recorded",
          cleanup: "complete",
        }),
      { timeout: 5_000 },
    )
  })

  it("stays, and the result with it, when no supervisor started and it is not recognized", async () => {
    // Given
    const run = await nativeRun("")
    process.execPath = join(run.outside, "no-such-node")
    let path = ""
    const executor = createLocalNativeExecutor({
      projectRoot: run.project,
      snapshotValidator: async () => ({ sourcePath: run.project }),
      beforeSpawn: async () => {
        path = await onlyRunDirectory(run.project)
        created.push(path)
        await rm(join(path, "owner.json"))
      },
    })
    // When
    const result = await executor.execute(run.request)
    // Then
    expect(result).toMatchObject({
      kind: "observed",
      cleanup: "pending",
      process: { kind: "spawn_error" },
    })
    expect(await missing(path)).toBe(false)
  })

  it("is removed by a late supervisor when the project is already gone", async () => {
    // Given: the way in which a test that ran out of time left run directories
    const { project, path } = await lateSupervisor()
    // When
    await rm(project, { recursive: true })
    // Then
    await vi.waitFor(async () => expect(await missing(path)).toBe(true), { timeout: 10_000 })
  })
})

async function onlyRunDirectory(project: string): Promise<string> {
  const { createNativeAttemptStore } = await import("../../src/runtime/native-store.js")
  const { locateNativeRunRoot } = await import("../../src/runtime/native-run-directory.js")
  const store = await createNativeAttemptStore(project)
  return join(await locateNativeRunRoot(store.root), store.runDirectoryName("attempt"))
}
