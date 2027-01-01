import { execFile, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { createLocalNativeExecutor } from "../../src/runtime/native-executor.js"
import {
  createNativeRunDirectory,
  locateNativeRunRoot,
} from "../../src/runtime/native-run-directory.js"
import { createNativeAttemptStore } from "../../src/runtime/native-store.js"
import type { NativeWorkload } from "../../src/runtime/native-workload.js"
import {
  type AbandonedRun,
  abandonNativeRun,
  endAbandonedProgram,
  nodeRequest,
  waitForEnd,
} from "../support/abandoned-native-run.js"
import { shortTemporaryDirectory } from "../support/native-temporary-root.js"

const TIMEOUT = 60_000
const exec = promisify(execFile)
const runs: AbandonedRun[] = []
let base: string
beforeAll(async () => {
  base = await shortTemporaryDirectory()
  vi.stubEnv("TMPDIR", base)
})
afterEach(async () => {
  vi.restoreAllMocks()
  for (const run of runs.splice(0)) await endAbandonedProgram(run)
})
afterAll(async () => {
  vi.unstubAllEnvs()
  for (const name of ["", "-executables/verifiers"])
    await chmod(join(base, `goppi-${process.geteuid?.()}${name}`), 0o700).catch(() => undefined)
  await rm(base, { recursive: true, force: true })
})

/** A project for runs. None falls back to the directory that real runs of Goppi use. */
async function newProject() {
  const project = await mkdtemp(join(base, "goppi-abandoned-project-"))
  const root = await locateNativeRunRoot(project)
  if (dirname(root) !== (await realpath(tmpdir()))) throw new Error(`runs would use ${root}`)
  return project
}

/** One attempt whose Goppi and supervisor were killed while its program ran. */
async function abandoned(environment: NodeJS.ProcessEnv = {}) {
  const project = await newProject()
  const outside = await mkdtemp(join(base, "goppi-abandoned-outside-"))
  const run = await abandonNativeRun(project, outside, "dead", environment)
  runs.push(run)
  const records = join(project, ".goppi/native-attempts/dead")
  const store = await createNativeAttemptStore(project)
  let next = 0
  return {
    project,
    run,
    records,
    store,
    record: join(records, "workload.json"),
    recorded: async () => (await store.readWorkload("dead")) as NativeWorkload,
    /** Replaces the authentic record, as a run in another place or time would have written it. */
    change: async (change: Partial<NativeWorkload>) => {
      const record = (await store.readWorkload("dead")) as NativeWorkload
      await rm(join(records, "workload.json"))
      await store.persistWorkload("dead", { ...record, ...change })
    },
    /** The next Goppi process: a new executor that runs another attempt. Gives its warnings. */
    nextRun: async () => {
      const warnings: string[] = []
      const spy = vi.spyOn(process, "emitWarning").mockImplementation((text) => {
        warnings.push(String(text))
      })
      next += 1
      const observed = await createLocalNativeExecutor({
        projectRoot: project,
        snapshotValidator: async () => ({ sourcePath: project }),
      }).execute(await nodeRequest(`next-${next}`, ""))
      spy.mockRestore()
      expect(observed).toMatchObject({ kind: "observed", cleanup: "complete" })
      return warnings
    },
  }
}
const there = (path: string) =>
  lstat(path).then(
    () => true,
    (cause: NodeJS.ErrnoException) => {
      if (cause.code === "ENOENT") return false
      throw cause
    },
  )
const FINISHED = ["cleanup.json", "reservation.json"]

describe("a program that outlives Goppi and its supervisor", () => {
  it(
    "keeps its run directory while a process of its group runs, and loses it after that",
    async () => {
      // Given: both were killed. The program and a child of it run.
      const dead = await abandoned()
      // Then: the next run changes nothing
      expect(await dead.nextRun()).toEqual([])
      expect(await there(join(dead.run.runDirectory, "w"))).toBe(true)
      expect((await dead.store.inspect("dead"))?.cleanup).toBe("pending")
      // When: only the first process of the group ends
      process.kill(dead.run.program, "SIGKILL")
      await waitForEnd(dead.run.program)
      expect(await dead.nextRun()).toEqual([])
      expect(await there(join(dead.run.runDirectory, "w"))).toBe(true)
      // When: the whole group ended
      await endAbandonedProgram(dead.run)
      expect(await dead.nextRun()).toEqual([])
      // Then
      expect(await there(dead.run.runDirectory)).toBe(false)
      expect((await dead.store.inspect("dead"))?.cleanup).toBe("complete")
      expect((await readdir(dead.records)).sort()).toEqual(FINISHED)
    },
    TIMEOUT,
  )

  // No test can make the system give a number again, so these change the record. Another process
  // with the number is then a process whose recorded start time is not its own.
  it(
    "is not mistaken for another process that got its number",
    async () => {
      const dead = await abandoned()
      const started = (await dead.recorded()).started
      await dead.change({
        started: process.platform === "linux" ? `${started}0` : "Thu Jan  1 00:00:00 1970",
      })
      expect(await dead.nextRun()).toEqual([])
      expect(await there(dead.run.runDirectory)).toBe(false)
    },
    TIMEOUT,
  )

  it(
    "ended when the computer started again",
    async () => {
      const dead = await abandoned()
      await endAbandonedProgram(dead.run)
      await dead.change({ boot_id: "00000000-0000-4000-8000-000000000000" })
      expect(await dead.nextRun()).toEqual([])
      expect(await there(dead.run.runDirectory)).toBe(false)
    },
    TIMEOUT,
  )

  it(
    "keeps its directory when only the time zone of the two runs of Goppi differs",
    async () => {
      const dead = await abandoned({ TZ: "Asia/Seoul" })
      vi.stubEnv("TZ", "America/New_York")
      try {
        expect(await dead.nextRun()).toEqual([])
      } finally {
        vi.stubEnv("TZ", undefined)
      }
      expect(await there(dead.run.runDirectory)).toBe(true)
    },
    TIMEOUT,
  )

  it(
    "keeps its directory when another boot ID is recorded and its first process runs",
    async () => {
      const dead = await abandoned()
      await dead.change({ boot_id: "00000000-0000-4000-8000-000000000000" })
      expect(await dead.nextRun()).toEqual([])
      expect(await there(dead.run.runDirectory)).toBe(true)
      expect((await dead.store.inspect("dead"))?.cleanup).toBe("pending")
    },
    TIMEOUT,
  )

  it(
    "keeps its directory when the two runs of Goppi have other languages and time zones",
    async () => {
      const dead = await abandoned({ LC_ALL: "ko_KR.UTF-8", LANG: "ko_KR.UTF-8", TZ: "Asia/Seoul" })
      vi.stubEnv("LC_ALL", "de_DE.UTF-8")
      vi.stubEnv("TZ", "America/New_York")
      try {
        expect(await dead.nextRun()).toEqual([])
      } finally {
        vi.stubEnv("LC_ALL", undefined)
        vi.stubEnv("TZ", undefined)
      }
      expect(await there(dead.run.runDirectory)).toBe(true)
    },
    TIMEOUT,
  )
})

describe("a run directory whose program cannot be judged", () => {
  it.each([
    [
      "is missing, as after Goppi 0.0.6",
      "no record names their programs",
      async (p: string) => rm(p),
    ],
    ["is damaged", "record of their programs is damaged", async (p: string) => writeFile(p, "{")],
    [
      "was changed",
      "record of their programs is damaged",
      async (p: string) =>
        writeFile(
          p,
          (await readFile(p, "utf8")).replace(/"process_group":\d+/u, '"process_group":1'),
        ),
    ],
  ])(
    "stays and is named when the record %s",
    async (_label, reason, change) => {
      // Given: the program ended, but only the record could tell
      const dead = await abandoned()
      await endAbandonedProgram(dead.run)
      await change(dead.record)
      // When
      const warnings = await dead.nextRun()
      // Then
      expect(await there(dead.run.runDirectory)).toBe(true)
      expect((await dead.store.inspect("dead"))?.cleanup).toBe("pending")
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toContain(dead.run.runDirectory)
      expect(warnings[0]).toContain(reason)
      expect(warnings[0]).toContain("When no program of those runs is left")
      // The command that the warning names works.
      await exec("chmod", ["-R", "u+rwX", dead.run.runDirectory])
      await exec("rm", ["-rf", dead.run.runDirectory])
      expect(await there(dead.run.runDirectory)).toBe(false)
      expect(await dead.nextRun()).toEqual([])
      expect((await dead.store.inspect("dead"))?.cleanup).toBe("pending")
    },
    TIMEOUT,
  )

  it(
    "is named so that a shell removes only this directory",
    async () => {
      // Given: a TMPDIR with a space and a quotation mark. Its path must be short.
      const first = process.env["TMPDIR"]
      const odd = join(dirname(base), `r '${randomUUID().slice(0, 2)}`)
      await mkdir(odd, { mode: 0o700 })
      vi.stubEnv("TMPDIR", odd)
      try {
        const dead = await abandoned()
        await endAbandonedProgram(dead.run)
        await rm(dead.record)
        // When: the path goes from the warning into a shell
        const [warning = ""] = await dead.nextRun()
        const path = /kept their directories: (.*?)\. It cannot tell/u.exec(warning)?.[1]
        const { stdout } = await exec("sh", ["-c", `printf '%s|' ${path}`])
        // Then
        expect(stdout).toBe(`${dead.run.runDirectory}|`)
      } finally {
        vi.stubEnv("TMPDIR", first)
        await exec("sh", ["-c", 'chmod -R u+rwX "$1"; rm -rf "$1"', "sh", odd])
      }
    },
    TIMEOUT,
  )

  it.runIf(process.platform === "linux")(
    "stays when the record is of another namespace, whose boot ID and numbers say nothing",
    async () => {
      const dead = await abandoned()
      await endAbandonedProgram(dead.run)
      for (const change of [
        { pid_namespace: "pid:[1]" },
        { pid_namespace: null },
        { boot_id: "00000000-0000-4000-8000-000000000000" },
      ]) {
        await dead.change(change)
        const warnings = await dead.nextRun()
        expect(await there(dead.run.runDirectory)).toBe(true)
        expect(warnings[0]).toContain("another container or namespace")
      }
    },
    TIMEOUT,
  )
})

describe("a cleanup that was cut off", () => {
  /** Records the cleanup in a process that ends itself with SIGKILL at the rename number `at`. */
  async function killedAtRename(project: string, at: number, when: "before" | "after") {
    const store = new URL("../../src/runtime/native-store.ts", import.meta.url).href
    const code = `
      import fs from "node:fs/promises"
      import { syncBuiltinESMExports } from "node:module"
      const real = fs.rename
      let count = 0
      const end = () => { process.kill(process.pid, "SIGKILL"); return new Promise(() => {}) }
      fs.rename = async (...paths) => {
        count += 1
        if (count === ${at} && ${JSON.stringify(when)} === "before") await end()
        await real(...paths)
        if (count === ${at}) await end()
      }
      syncBuiltinESMExports()
      const { createNativeAttemptStore } = await import(${JSON.stringify(store)})
      await (await createNativeAttemptStore(${JSON.stringify(project)})).persistCleanup("dead")`
    await expect(
      exec(process.execPath, [
        "--import",
        import.meta.resolve("tsx"),
        "--input-type=module",
        "-e",
        code,
      ]),
    ).rejects.toMatchObject({ signal: "SIGKILL" })
  }

  it.each([
    // The new content stands beside the record, in a temporary file.
    [1, "before", (files: string[]) => files.some((name) => name.endsWith(".tmp"))],
    // The record has the content of the cleanup, under its own name.
    [1, "after", (files: string[]) => files.includes("workload.json")],
    [2, "before", (files: string[]) => files.includes("workload.json")],
    [2, "after", (files: string[]) => files.includes("cleanup.json")],
  ] as const)(
    "is finished by the next run after a kill at rename %i, %s it",
    async (at, when, left) => {
      // Given
      const dead = await abandoned()
      await endAbandonedProgram(dead.run)
      await rm(dead.run.runDirectory, { recursive: true })
      await killedAtRename(dead.project, at, when)
      expect(left(await readdir(dead.records))).toBe(true)
      // When
      expect(await dead.nextRun()).toEqual([])
      // Then
      expect((await dead.store.inspect("dead"))?.cleanup).toBe("complete")
      expect((await readdir(dead.records)).sort()).toEqual(FINISHED)
    },
    TIMEOUT,
  )

  it.each([
    ["the record of the program", "workload.json"],
    ["the cleanup", "cleanup.json"],
  ])(
    "leaves no temporary file of %s when the cleanup was already recorded",
    async (_label, name) => {
      // Given: the writer was killed before it removed its temporary file
      const dead = await abandoned()
      await endAbandonedProgram(dead.run)
      await dead.store.persistCleanup("dead")
      const temporary = join(dead.records, `.${name}.${dead.run.supervisor}.${randomUUID()}.tmp`)
      await writeFile(temporary, await readFile(join(dead.records, "cleanup.json")), {
        mode: 0o600,
      })
      // When
      await dead.nextRun()
      // Then
      expect((await readdir(dead.records)).sort()).toEqual(FINISHED)
    },
    TIMEOUT,
  )

  it(
    "leaves no temporary file when the supervisor and then the cleanup were killed",
    async () => {
      const dead = await abandoned()
      await link(
        dead.record,
        join(dead.records, `.workload.json.${dead.run.supervisor}.${randomUUID()}.tmp`),
      )
      await endAbandonedProgram(dead.run)
      await rm(dead.run.runDirectory, { recursive: true })
      await killedAtRename(dead.project, 2, "after")
      expect((await readdir(dead.records)).some((name) => name.endsWith(".tmp"))).toBe(true)
      await dead.nextRun()
      expect((await readdir(dead.records)).sort()).toEqual(FINISHED)
    },
    TIMEOUT,
  )

  it(
    "is finished when the run directory is gone and the record is as before",
    async () => {
      const dead = await abandoned()
      await endAbandonedProgram(dead.run)
      await rm(dead.run.runDirectory, { recursive: true })
      expect(await dead.nextRun()).toEqual([])
      expect((await readdir(dead.records)).sort()).toEqual(FINISHED)
    },
    TIMEOUT,
  )

  it(
    "stays pending when only the TMPDIR changed, and when the program still runs",
    async () => {
      // Given: the directory is below the TMPDIR of the killed run
      const dead = await abandoned()
      const first = process.env["TMPDIR"]
      const other = await shortTemporaryDirectory()
      try {
        vi.stubEnv("TMPDIR", other)
        await endAbandonedProgram(dead.run)
        expect(await dead.nextRun()).toEqual([])
        expect((await dead.store.inspect("dead"))?.cleanup).toBe("pending")
        // The per-user root is away with the directory, as a file system that is not mounted.
        const root = join(dead.run.runDirectory, "..")
        await rename(root, `${root}-away`)
        await dead.nextRun()
        await rename(`${root}-away`, root)
        expect((await dead.store.inspect("dead"))?.cleanup).toBe("pending")
        expect(await there(dead.record)).toBe(true)
      } finally {
        vi.stubEnv("TMPDIR", first)
        await exec("sh", ["-c", 'chmod -R u+rwX "$1"; rm -rf "$1"', "sh", other])
      }
      // When: the TMPDIR of the killed run is back
      await dead.nextRun()
      expect((await dead.store.inspect("dead"))?.cleanup).toBe("complete")

      const running = await abandoned()
      await rm(running.run.runDirectory, { recursive: true })
      await running.nextRun()
      expect((await running.store.inspect("dead"))?.cleanup).toBe("pending")
    },
    TIMEOUT,
  )

  it(
    "keeps the record when the run directory cannot be removed",
    async () => {
      const dead = await abandoned()
      await endAbandonedProgram(dead.run)
      const before = await readFile(dead.record, "utf8")
      await writeFile(join(dead.run.runDirectory, "owner.json"), "{")
      await dead.nextRun()
      expect(await there(dead.run.runDirectory)).toBe(true)
      expect(await readFile(dead.record, "utf8")).toBe(before)
    },
    TIMEOUT,
  )

  it.each([
    ["writes nonsense in it", (file: string) => `fs.writeFileSync(${file}, "{")`],
    ["puts a directory there", (file: string) => `fs.rmSync(${file}); fs.mkdirSync(${file})`],
    [
      "puts a link there",
      (file: string) => `fs.rmSync(${file}); fs.symlinkSync(process.execPath, ${file})`,
    ],
  ])(
    "does not depend on the record when the program %s",
    async (_label, change) => {
      const project = await newProject()
      const attempt = join(project, ".goppi/native-attempts/changed")
      const file = JSON.stringify(join(attempt, "workload.json"))
      const script = `const fs = require("node:fs")
        while (!fs.existsSync(${file})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300)
        ${change(file)}`
      const observed = await createLocalNativeExecutor({
        projectRoot: project,
        snapshotValidator: async () => ({ sourcePath: project }),
      }).execute(await nodeRequest("changed", script))
      expect(observed).toMatchObject({
        kind: "observed",
        cleanup: "complete",
        process: { kind: "completed", exitCode: 0 },
      })
      expect((await readdir(attempt)).sort()).toEqual([
        "cleanup.json",
        "receipt.json",
        "reservation.json",
      ])
      expect((await lstat(process.execPath)).isFile()).toBe(true)
    },
    TIMEOUT,
  )

  it(
    "is finished when the supervisor was killed as it published the record",
    async () => {
      // Given: the record has a second name, that of its temporary file
      const dead = await abandoned()
      await link(
        dead.record,
        join(dead.records, `.workload.json.${dead.run.supervisor}.${randomUUID()}.tmp`),
      )
      await endAbandonedProgram(dead.run)
      expect(await dead.nextRun()).toEqual([])
      expect(await there(dead.run.runDirectory)).toBe(false)
      expect((await readdir(dead.records)).sort()).toEqual(FINISHED)
    },
    TIMEOUT,
  )

  it(
    "stays pending when the record is of another boot and the directory is not here",
    async () => {
      // Another computer can have the same host name and share the project.
      const dead = await abandoned()
      await endAbandonedProgram(dead.run)
      await rm(dead.run.runDirectory, { recursive: true })
      await dead.change({ boot_id: "00000000-0000-4000-8000-000000000000" })
      await dead.nextRun()
      expect((await dead.store.inspect("dead"))?.cleanup).toBe("pending")
    },
    TIMEOUT,
  )

  it(
    "never replaces a cleanup that is already recorded",
    async () => {
      const dead = await abandoned()
      await endAbandonedProgram(dead.run)
      const cleanup = join(dead.records, "cleanup.json")
      const record = await readFile(dead.record, "utf8")
      await dead.store.persistCleanup("dead")
      const recorded = await lstat(cleanup, { bigint: true })
      // The same cleanup again, with a record of the program beside it
      await writeFile(dead.record, record, { mode: 0o600 })
      await dead.store.persistCleanup("dead")
      expect((await lstat(cleanup, { bigint: true })).ino).toBe(recorded.ino)
      expect((await readdir(dead.records)).sort()).toEqual(FINISHED)
      // Another content stays, and so does the record.
      await writeFile(dead.record, record, { mode: 0o600 })
      await writeFile(cleanup, '{"other":true}\n')
      await expect(dead.store.persistCleanup("dead")).rejects.toThrow()
      expect(await readFile(cleanup, "utf8")).toBe('{"other":true}\n')
      expect(await there(dead.record)).toBe(true)
    },
    TIMEOUT,
  )
})

describe("a supervisor whose Goppi does nothing", () => {
  /** Runs a program with only a supervisor, which loads the code `preload` first. */
  async function supervise(preload: string, script: string, timeout_ms: number) {
    const project = await newProject()
    const store = await createNativeAttemptStore(project)
    const run = await createNativeRunDirectory(store, await locateNativeRunRoot(project), "alone")
    const digest = `sha256:${"a".repeat(64)}`
    await store.reserve({
      attempt_id: "alone",
      request_digest: digest,
      executable_digest: digest,
      executable_source: "private_content_snapshot",
      profile_identity_digest: digest,
      snapshot_digest: digest,
    })
    const supervisor = spawn(
      process.execPath,
      [
        "--import",
        `data:text/javascript,${encodeURIComponent(preload)}`,
        "--import",
        import.meta.resolve("tsx"),
        fileURLToPath(new URL("../../src/runtime/native-supervisor.ts", import.meta.url)),
      ],
      { env: {}, stdio: ["ignore", "ignore", "ignore", "ipc"] },
    )
    const ended = new Promise((done) => supervisor.once("exit", done))
    const { dev, ino } = run.owned.identity
    supervisor.send({
      executable: process.execPath,
      argv: ["-e", script],
      cwd: run.work,
      environment: {},
      timeout_ms,
      grace_ms: 50,
      durable_attempt: {
        project_root: project,
        attempt_id: "alone",
        request_digest: digest,
        run_directory: { path: run.root, dev: String(dev), ino: String(ino) },
      },
    })
    expect(await ended).toBe(0)
    return (await readdir(join(project, ".goppi/native-attempts/alone"))).sort()
  }

  it(
    "records the cleanup after a slow record of a program that ended at once",
    async () => {
      const slow = `import fs from "node:fs/promises"
        import { syncBuiltinESMExports } from "node:module"
        const { open } = fs
        fs.open = async (path, ...rest) => {
          if (path.includes("/.workload.json.")) await new Promise((done) => setTimeout(done, 1_000))
          return open(path, ...rest)
        }
        syncBuiltinESMExports()`
      expect(await supervise(slow, "", 60_000)).toEqual(FINISHED)
    },
    TIMEOUT,
  )

  it(
    "starts the time limit of the program before it asks the system about the program",
    async () => {
      // Given: the system answers after two seconds, and the program can run for three
      const slow = `import fs from "node:fs"
        import child from "node:child_process"
        import { syncBuiltinESMExports } from "node:module"
        let waited = false
        const slow = (real) => (...input) => {
          if (!waited && /^\\/(?:proc|bin|usr)\\//.test(input[0])) {
            waited = true
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2_000)
          }
          return real(...input)
        }
        fs.readlinkSync = slow(fs.readlinkSync)
        child.execFileSync = slow(child.execFileSync)
        syncBuiltinESMExports()`
      const lived = join(base, "lived")
      const program = `const start = performance.now()
        setInterval(() => require("node:fs").writeFileSync(${JSON.stringify(lived)}, String(performance.now() - start)), 50)`
      expect(await supervise(slow, program, 3_000)).toEqual(FINISHED)
      expect(Number(await readFile(lived, "utf8"))).toBeLessThan(4_000)
    },
    TIMEOUT,
  )
})
