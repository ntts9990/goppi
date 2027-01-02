import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import {
  access,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises"
import { hostname, tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import type {
  AnyNativeProcessRequest,
  NativeProcessRequest,
  NativeProcessRequestV2,
} from "../../src/runtime/native-contracts.js"
import { createLocalNativeExecutor } from "../../src/runtime/native-executor.js"
import { inspectNativeExecutable } from "../../src/runtime/native-material.js"
import {
  createNativeRunDirectory,
  locateNativeRunRoot,
} from "../../src/runtime/native-run-directory.js"
import { createNativeAttemptStore } from "../../src/runtime/native-store.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import {
  type NativeProbeReport,
  PROJECT_MARKERS,
  SOCKET_PATH_BYTES,
  writeNativeProbeCli,
  writeProbedProject,
} from "../support/native-probe-cli.js"

const digest = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`
const SNAPSHOT_DIGEST = digest("snapshot")
const V1_SNAPSHOT = `.goppi/workspaces/${"a".repeat(64)}/baseline`
const V2_SNAPSHOT = `.goppi/cache/workspaces-v2/${SNAPSHOT_DIGEST.slice(7)}`
/**
 * The longest name a process can bind under a directory of the promised length: the temporary
 * directory macOS gives each user is 48 bytes long, so a native run leaves a CLI the same room.
 */
const RUN_DIRECTORY_MAX_BYTES = 48
const SOCKET_NAME_BYTES = 104 - 1 - RUN_DIRECTORY_MAX_BYTES - 1

type ProbedProject = Awaited<ReturnType<typeof writeProbedProject>>
type Probe = Readonly<{
  root: string
  report: NativeProbeReport
  cleanup: string
  remove: () => Promise<void>
}>

async function probeRequest(
  cliPath: string,
  snapshotRelative: string,
  attemptId: string,
  argv: readonly string[],
): Promise<AnyNativeProcessRequest> {
  const common = {
    attempt_id: attemptId,
    operation: "runner",
    profile_identity_digest: digest("profile"),
    executable: {
      path: cliPath,
      content_digest: (await inspectNativeExecutable(cliPath)).contentDigest,
    },
    argv,
    working_directory_relative: ".",
    stdin: { content: "", max_bytes: 1024 },
    environment: {
      PROBE_MARKERS: JSON.stringify(PROJECT_MARKERS),
      PROBE_SOCKET_NAME_BYTES: String(SOCKET_NAME_BYTES),
    },
    private_environment_names: [],
    limits: {
      workload_timeout_ms: 20_000,
      termination_grace_ms: 20,
      stdout_bytes: 4 * 1024 * 1024,
      stderr_bytes: 64 * 1024,
    },
  } as const
  return snapshotRelative === V1_SNAPSHOT
    ? ({
        ...common,
        schema: "goppi.native_process_request.v1",
        harness_snapshot: {
          source_leaf_relative: snapshotRelative,
          source_digest: SNAPSHOT_DIGEST,
        },
      } satisfies NativeProcessRequest)
    : ({
        ...common,
        schema: "goppi.native_process_request.v2",
        harness_snapshot: {
          schema: "goppi.native_harness_snapshot_bind.v2",
          source_leaf_relative: snapshotRelative,
          source_digest: SNAPSHOT_DIGEST,
          graph_digest: digest("graph"),
          materialization_binding_digest: digest("binding"),
          data_identity_digest: digest("data-identity"),
        },
      } satisfies NativeProcessRequestV2)
}

function probeExecutor(project: ProbedProject) {
  return createLocalNativeExecutor({
    projectRoot: project.root,
    snapshotValidator: async () => ({ sourcePath: project.snapshot }),
  })
}

async function probe(
  snapshotRelative: string,
  argv: (paths: Readonly<{ prompt: string; extension: string }>) => readonly string[],
): Promise<Probe> {
  const cli = await writeNativeProbeCli()
  const project = await writeProbedProject(snapshotRelative)
  const remove = async () => {
    await rm(project.root, { recursive: true, force: true })
    await rm(cli.directory, { recursive: true, force: true })
  }
  const hostPath = process.env["PATH"]
  try {
    // A package manager that runs Goppi in the project puts the project's bin directory on PATH.
    process.env["PATH"] = `${join(project.root, "node_modules/.bin")}:${hostPath ?? ""}`
    const result = await probeExecutor(project).execute(
      await probeRequest(cli.path, snapshotRelative, "probe", argv(project)),
    )
    if (result.kind !== "observed") throw new Error(`probe was not observed: ${result.kind}`)
    if (result.process.kind !== "completed" || result.process.exitCode !== 0)
      throw new Error(`probe failed: ${JSON.stringify(result.process).slice(0, 2000)}`)
    return {
      root: project.root,
      report: JSON.parse(result.process.stdout) as NativeProbeReport,
      cleanup: result.cleanup,
      remove,
    }
  } catch (cause) {
    await remove()
    throw cause
  } finally {
    if (hostPath === undefined) delete process.env["PATH"]
    else process.env["PATH"] = hostPath
  }
}

/**
 * Every spelling under which a process can meet the project: the canonical one, `TMPDIR`'s, and
 * each of them as the path of a file URL.
 */
function projectSpellings(root: string): readonly string[] {
  const names = [root, root.replace(HOST_TEMPORARY_ROOT, tmpdir())]
  return [...new Set([...names, ...names.map((name) => pathToFileURL(name).pathname)])]
}

const claudeLikeArgv = (paths: Readonly<{ prompt: string }>) => [
  "-p",
  "--system-prompt-file",
  paths.prompt,
  "--tools",
  "",
]
/** The verifier of an answer assessment gets this form, and its stored requests hold it. */
const assessmentLikeArgv = (paths: Readonly<{ prompt: string }>) => [
  "--system-prompt-file",
  `../../../${paths.prompt.slice(paths.prompt.indexOf("/.goppi/") + "/.goppi/".length)}`,
]
const conformanceLikeArgv = (paths: Readonly<{ prompt: string }>) => [
  "--program",
  JSON.stringify(pathToFileURL(paths.prompt).href),
]
const piLikeArgv = (paths: Readonly<{ prompt: string; extension: string }>) => [
  "--material",
  JSON.stringify({ systemPromptPaths: [paths.prompt], extensionPaths: [paths.extension] }),
]

// The same tests run on macOS and Linux: both are native platforms, and the directory an
// evaluated CLI starts in differs between them only by where the system keeps temporary files.
describe.each([
  ["a v1 harness snapshot", V1_SNAPSHOT],
  ["a v2 harness snapshot", V2_SNAPSHOT],
])("native run location with %s", (_name, snapshotRelative) => {
  describe.each([
    ["a file path argument", claudeLikeArgv, 1],
    ["file paths inside a JSON argument", piLikeArgv, 2],
    ["a file URL in program text", conformanceLikeArgv, 1],
    ["a path relative to the working directory in the project", assessmentLikeArgv, 1],
  ])("and %s", (_form, argv, harnessFiles) => {
    let probed: Probe
    beforeAll(async () => {
      probed = await probe(snapshotRelative, argv)
    })
    afterAll(async () => {
      await probed?.remove()
    })

    it("lets no climb from the working directory, HOME or a temporary directory reach the project", () => {
      const { root, report } = probed
      for (const name of ["cwd", "HOME", "TMPDIR", "TMP", "TEMP", "executable"]) {
        const climb = report.climbs[name]
        expect(climb, name).not.toBeNull()
        expect(climb?.visited.at(-1), name).toBe("/")
        expect(climb?.found, name).toEqual([])
        expect(climb?.visited, name).not.toContain(root)
      }
      expect(report.cwd.startsWith(`${root}/`)).toBe(false)
    })

    it("passes no project path in arguments or environment", () => {
      const { root, report } = probed
      const received = [
        ...report.argv,
        report.exec_path,
        ...Object.entries(report.env).map(([name, value]) => `${name}=${value}`),
      ]
      for (const spelling of projectSpellings(root))
        expect(received.filter((value) => value.includes(spelling))).toEqual([])
    })

    it("still serves the harness files that the arguments name", async () => {
      const { root, report } = probed
      const served = Object.entries(report.files)
      expect(served).toHaveLength(harnessFiles)
      for (const [path, content] of served) {
        expect(path.startsWith(`${root}/`)).toBe(false)
        expect(content).toBe(
          await readFile(
            join(
              root,
              snapshotRelative,
              path.endsWith("system.md") ? "prompts/system.md" : "extensions/tool/index.mjs",
            ),
            "utf8",
          ),
        )
        expect(report.climbs[`argument:${path}`]?.found).toEqual([])
      }
    })

    it("keeps a socket under HOME and TMPDIR within the socket path limit", () => {
      const { report } = probed
      for (const name of ["HOME", "TMPDIR"]) {
        const directory = report.env[name] ?? ""
        expect(Buffer.byteLength(directory), name).toBeLessThanOrEqual(RUN_DIRECTORY_MAX_BYTES)
        expect(Buffer.byteLength(directory) + 1 + SOCKET_NAME_BYTES + 1, name).toBeLessThanOrEqual(
          SOCKET_PATH_BYTES,
        )
        expect(report.sockets[name], name).toBe("bound")
      }
      expect(report.env["TMP"]).toBe(report.env["TMPDIR"])
      expect(report.env["TEMP"]).toBe(report.env["TMPDIR"])
    })

    it("removes the directories of a finished run", async () => {
      const { report, cleanup } = probed
      expect(cleanup).toBe("complete")
      for (const directory of [report.cwd, report.env["HOME"], report.env["TMPDIR"]])
        await expect(access(directory ?? "")).rejects.toMatchObject({ code: "ENOENT" })
    })
  })
})

const NEIGHBOR_MARKER = "planted-by-neighbor"

describe.skipIf(process.geteuid?.() === 0)("native runs beside each other", () => {
  /**
   * A probe that lists each parent of its working directory, while two runs of its own project and
   * one of another project have files in every place where a runner or a verifier can write. They
   * have their own temporary directory: a run of another test file would close a shared run root.
   */
  async function probeBesideNeighbors(beforeSpawn?: (runRoot: string) => Promise<void>) {
    const cli = await writeNativeProbeCli()
    const project = await writeProbedProject(V1_SNAPSHOT)
    const other = await writeProbedProject(V1_SNAPSHOT)
    const base = await realpath(await mkdtemp("/tmp/"))
    vi.stubEnv("TMPDIR", base)
    try {
      const own = await createNativeAttemptStore(project.root)
      const foreign = await createNativeAttemptStore(other.root)
      const runRoot = await locateNativeRunRoot(own.root)
      for (const [store, attemptId] of [
        [own, "baseline-runner"],
        [own, "verifier"],
        [foreign, "runner"],
      ] as const) {
        const run = await createNativeRunDirectory(store, runRoot, attemptId)
        // The harness and grader code, the output, a grader's scratch answers, and saved sessions.
        for (const directory of [run.snapshot, run.work, run.tmp, run.home])
          await writeFile(join(directory, NEIGHBOR_MARKER), "hidden")
      }
      // A verifier that is itself a script ran earlier. Its copy, with the answer, stays.
      const grader = join(cli.directory, NEIGHBOR_MARKER)
      await writeFile(grader, "#!/bin/sh\n# the answer is 42\n", { mode: 0o700 })
      const graded = await probeExecutor(other).execute({
        ...(await probeRequest(grader, V1_SNAPSHOT, "grade", [])),
        operation: "verifier",
      })
      expect(graded).toMatchObject({ kind: "observed", cleanup: "complete" })
      await rm(grader)
      const request = await probeRequest(cli.path, V1_SNAPSHOT, "probe", claudeLikeArgv(project))
      const result = await createLocalNativeExecutor({
        projectRoot: project.root,
        snapshotValidator: async () => ({ sourcePath: project.snapshot }),
        ...(beforeSpawn === undefined ? {} : { beforeSpawn: () => beforeSpawn(runRoot) }),
      }).execute({
        ...request,
        environment: { ...request.environment, PROBE_NEIGHBOR_MARKER: NEIGHBOR_MARKER },
      })
      if (result.kind !== "observed" || result.process.kind !== "completed")
        throw new Error(`probe failed: ${JSON.stringify(result).slice(0, 2000)}`)
      return { runRoot, report: JSON.parse(result.process.stdout) as NativeProbeReport }
    } finally {
      vi.unstubAllEnvs()
      await chmod(join(base, `goppi-${process.geteuid?.()}`), 0o700)
      await chmod(join(base, `goppi-${process.geteuid?.()}-executables`, "verifiers"), 0o700)
      for (const path of [base, project.root, other.root, cli.directory])
        await rm(path, { recursive: true, force: true })
    }
  }

  it("shows no other run to a process that lists each parent directory", async () => {
    // When
    const { runRoot, report } = await probeBesideNeighbors()
    // Then: the climb passes the directory that holds all runs, and cannot list it
    expect(report.climbs["cwd"]?.visited).toContain(runRoot)
    expect(report.listings[runRoot]).toBe("error:EACCES")
    expect([...(report.listings[join(report.cwd, "..")] ?? [])].sort()).toEqual([
      "h",
      "owner.json",
      "package.json",
      "s",
      "t",
      "w",
    ])
    expect(report.neighbors).toEqual([])
  })

  it("would show them in a directory that can be listed", async () => {
    // Given: the same probe, so that the test above cannot pass because the probe finds nothing
    const { report } = await probeBesideNeighbors(async (runRoot) => {
      await chmod(runRoot, 0o700)
      await chmod(join(`${runRoot}-executables`, "verifiers"), 0o700)
    })
    // Then: four places of three runs, and the copy of the verifier script
    expect(new Set(report.neighbors).size).toBe(13)
  })
})

const exec = promisify(execFile)
const RESERVATION = {
  request_digest: digest("request"),
  executable_digest: digest("executable"),
  executable_source: "private_content_snapshot",
  profile_identity_digest: digest("profile"),
  snapshot_digest: SNAPSHOT_DIGEST,
} as const

/**
 * Reserves an attempt and makes its run directory in a separate process that then ends, as a run
 * does that dies with its supervisor before either can remove the directory. `host` is the name of
 * the computer that the reservation records.
 */
async function leaveDeadRun(
  projectRoot: string,
  attemptId: string,
  host = hostname(),
): Promise<string> {
  const modules = Object.fromEntries(
    ["native-store", "native-run-directory", "native-workload"].map((name) => [
      name,
      new URL(`../../src/runtime/${name}.ts`, import.meta.url).href,
    ]),
  )
  const code = `
    const os = await import("node:os")
    os.default.hostname = () => ${JSON.stringify(host)}
    ;(await import("node:module")).syncBuiltinESMExports()
    const { createNativeAttemptStore } = await import(${JSON.stringify(modules["native-store"])})
    const { createNativeRunDirectory, locateNativeRunRoot } = await import(${JSON.stringify(modules["native-run-directory"])})
    const { writeFile } = await import("node:fs/promises")
    const store = await createNativeAttemptStore(${JSON.stringify(projectRoot)})
    await store.reserve(${JSON.stringify({ ...RESERVATION, attempt_id: attemptId })})
    const run = await createNativeRunDirectory(store, await locateNativeRunRoot(store.root), ${JSON.stringify(attemptId)})
    await writeFile(run.work + "/left-by-dead-run", "left")
    const { observeNativeWorkload } = await import(${JSON.stringify(modules["native-workload"])})
    const program = (await import("node:child_process")).spawn(process.execPath, ["-e", ""], { detached: true, stdio: "ignore" })
    const ended = (await import("node:events")).once(program, "exit")
    await store.persistWorkload(${JSON.stringify(attemptId)}, observeNativeWorkload(program.pid, run.root))
    await ended
    process.stdout.write(run.root)`
  const { stdout } = await exec(process.execPath, [
    "--import",
    import.meta.resolve("tsx"),
    "--input-type=module",
    "-e",
    code,
  ])
  return stdout
}

describe("native run directories after a run died", () => {
  it("lets the next run remove only those whose owner is known to be dead", async () => {
    // Given: three processes that ended. One was on another computer that shares the directory, and
    // the ID of one is now that of a process of another user, which kill(2) answers with EPERM.
    const cli = await writeNativeProbeCli()
    const project = await writeProbedProject(V1_SNAPSHOT)
    const store = await createNativeAttemptStore(project.root)
    const dead = await leaveDeadRun(project.root, "dead")
    const elsewhere = await leaveDeadRun(project.root, "elsewhere", "another-computer")
    const reused = await leaveDeadRun(project.root, "reused")
    const reusedId = (await store.inspect("reused"))?.reservation.owner_pid
    const kill = process.kill.bind(process)
    const spy = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid === reusedId && signal === 0)
        throw Object.assign(new Error("EPERM"), { code: "EPERM" })
      return kill(pid, signal)
    })
    try {
      expect((await store.inspect("elsewhere"))?.reservation.owner_hostname).toBe(
        "another-computer",
      )
      // When
      const result = await probeExecutor(project).execute(
        await probeRequest(cli.path, V1_SNAPSHOT, "next", claudeLikeArgv(project)),
      )
      // Then
      expect(result).toMatchObject({ kind: "observed", cleanup: "complete" })
      await expect(lstat(dead)).rejects.toMatchObject({ code: "ENOENT" })
      for (const kept of [elsewhere, reused])
        expect(await readdir(join(kept, "w"))).toEqual(["left-by-dead-run"])
    } finally {
      spy.mockRestore()
      for (const path of [elsewhere, reused, project.root, cli.directory])
        await rm(path, { recursive: true, force: true })
    }
  }, 60_000)

  it("lets the next run remove the directory of a dead run, and no other directory", async () => {
    // Given: a dead run and a live run of one project, and a dead run of another project
    const cli = await writeNativeProbeCli()
    const project = await writeProbedProject(V1_SNAPSHOT)
    const other = await writeProbedProject(V1_SNAPSHOT)
    const store = await createNativeAttemptStore(project.root)
    await store.reserve({ ...RESERVATION, attempt_id: "live" })
    const live = await createNativeRunDirectory(
      store,
      await locateNativeRunRoot(store.root),
      "live",
    )
    try {
      const dead = await leaveDeadRun(project.root, "dead")
      const foreign = await leaveDeadRun(other.root, "dead")
      expect(await readdir(join(dead, "w"))).toEqual(["left-by-dead-run"])
      // When
      const result = await probeExecutor(project).execute(
        await probeRequest(cli.path, V1_SNAPSHOT, "next", claudeLikeArgv(project)),
      )
      // Then
      expect(result).toMatchObject({ kind: "observed", cleanup: "complete" })
      await expect(lstat(dead)).rejects.toMatchObject({ code: "ENOENT" })
      expect(await readdir(join(live.root, "w"))).toEqual([])
      expect(await readdir(join(foreign, "w"))).toEqual(["left-by-dead-run"])
      // The other project removes its own dead run with its next run.
      await probeExecutor(other).execute(
        await probeRequest(cli.path, V1_SNAPSHOT, "next", claudeLikeArgv(other)),
      )
      await expect(lstat(foreign)).rejects.toMatchObject({ code: "ENOENT" })
    } finally {
      await rm(live.root, { recursive: true, force: true })
      for (const path of [project.root, other.root, cli.directory])
        await rm(path, { recursive: true, force: true })
    }
  }, 60_000)

  it("reads the records of a project whose runs kept their directories in the project", async () => {
    // Given: a finished attempt, then the directories and executable copy of the earlier layout
    const cli = await writeNativeProbeCli()
    const project = await writeProbedProject(V1_SNAPSHOT)
    try {
      const request = await probeRequest(cli.path, V1_SNAPSHOT, "earlier", claudeLikeArgv(project))
      const first = await probeExecutor(project).execute(request)
      if (first.kind !== "observed") throw new Error(`first run was not observed: ${first.kind}`)
      const attempt = join(project.root, ".goppi/native-attempts/earlier")
      const copy = join(project.root, ".goppi/native-runtime/executables", "0".repeat(64), "bin")
      for (const directory of [
        join(attempt, "work"),
        join(attempt, "home"),
        join(attempt, "tmp"),
        copy,
      ])
        await mkdir(directory, { recursive: true, mode: 0o700 })
      await writeFile(join(attempt, "work", "left"), "left")
      await writeFile(join(copy, "probe-cli"), "earlier copy", { mode: 0o500 })
      // When
      const again = await probeExecutor(project).execute(request)
      const recovered = await probeExecutor(project).recover("earlier")
      const conflicting = await probeExecutor(project).execute({ ...request, argv: ["changed"] })
      // Then: the record is read as it is, and nothing of the earlier layout is read or removed
      expect(again).toEqual({
        kind: "recorded",
        receipt: first.receipt,
        output_available: false,
        cleanup: "complete",
      })
      expect(recovered).toEqual(again)
      expect(conflicting).toEqual({
        kind: "unavailable",
        code: "ATTEMPT_CONFLICT",
        retryable: false,
      })
      expect(await readFile(join(attempt, "work", "left"), "utf8")).toBe("left")
      expect(await readFile(join(copy, "probe-cli"), "utf8")).toBe("earlier copy")
      expect((await readdir(attempt)).sort()).toEqual([
        "cleanup.json",
        "home",
        "receipt.json",
        "reservation.json",
        "tmp",
        "work",
      ])
    } finally {
      for (const path of [project.root, cli.directory])
        await rm(path, { recursive: true, force: true })
    }
  }, 60_000)
})
