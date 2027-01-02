import { spawnSync } from "node:child_process"
import { EventEmitter } from "node:events"
import {
  chmod,
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { join } from "node:path"

import { describe, expect, it, onTestFinished, vi } from "vitest"

import { runTry as runTryImplementation, type TryDependencies } from "../../src/cli/try.js"

const runTry: typeof runTryImplementation = (argv, context, dependencies) =>
  runTryImplementation(
    argv.includes("--help") ? argv : ["--backend", "docker", ...argv],
    context,
    dependencies,
  )

import { claimTryDirectory, TRY_MARKER } from "../../src/cli/try-directory.js"
import { probeTryProcessState, TRY_LOCK } from "../../src/cli/try-lock.js"
import {
  capture,
  completedTry,
  context,
  deadPid,
  directory,
  isRunning,
  fakeDockerWithPreparedPreflight as preparedDocker,
  recordingService,
  refused,
  runView,
  slowPreflight,
  waitForPidOrCompletion,
} from "./try-fixtures.js"

const EXAMPLE = ".goppi/examples/local/better"

function completedTryWithPreparedPreflight(cwd: string): Promise<void> {
  return completedTry(cwd, preparedDocker(cwd, recordingService()))
}

function failPidProbe(pid: number, code: string): void {
  const original = process.kill.bind(process)
  const mocked = vi.spyOn(process, "kill").mockImplementation((target, signal) => {
    if (target === pid && signal === 0)
      throw Object.assign(new Error("probe unavailable"), { code })
    return original(target, signal)
  })
  onTestFinished(() => mocked.mockRestore())
}

/** Something planted at the requested path while the Docker preflight runs. */
type PreflightRace = Readonly<{
  failureCode: string
  prepare: (cwd: string) => Promise<void>
  plant: (cwd: string) => Promise<void>
  /** Asserts that what was there before the plant is as it was. */
  untouched: (cwd: string) => Promise<void>
}>

/** A change to the claimed path after its entries were read and before the marker. */
type ClaimRace = Readonly<{
  beforeMarker: (cwd: string) => Promise<void>
  untouched: (cwd: string) => Promise<void>
}>

describe("goppi try: the directory changes while it waits for Docker", { timeout: 30_000 }, () => {
  it.each<[string, PreflightRace]>([
    [
      "a symbolic link to somebody else's directory planted",
      {
        failureCode: "PATH_SYMLINK_REJECTED",
        prepare: async (cwd) => {
          await mkdir(join(cwd, "victim"))
          await writeFile(join(cwd, "victim", "notes.txt"), "mine\n")
        },
        plant: (cwd) => symlink(join(cwd, "victim"), join(cwd, "target")),
        untouched: async (cwd) => {
          expect(await readdir(join(cwd, "victim"))).toEqual(["notes.txt"])
        },
      },
    ],
    [
      "a directory somebody else filled",
      {
        failureCode: "TRY_DIRECTORY_NOT_OWNED",
        prepare: async () => {},
        plant: async (cwd) => {
          await mkdir(join(cwd, "target"))
          await writeFile(join(cwd, "target", "theirs.txt"), "theirs\n")
        },
        untouched: async (cwd) => {
          expect(await readdir(join(cwd, "target"))).toEqual(["theirs.txt"])
        },
      },
    ],
    [
      "a symbolic link to an existing goppi project planted",
      {
        failureCode: "PATH_SYMLINK_REJECTED",
        prepare: async (cwd) => {
          await mkdir(join(cwd, "project", ".goppi"), { recursive: true })
          await writeFile(join(cwd, "project", "harness.mjs"), "// theirs\n")
        },
        plant: (cwd) => symlink(join(cwd, "project"), join(cwd, "target")),
        untouched: async (cwd) => {
          expect((await readdir(join(cwd, "project"))).sort()).toEqual([".goppi", "harness.mjs"])
          expect(await readdir(join(cwd, "project", ".goppi"))).toEqual([])
        },
      },
    ],
  ])(
    "refuses %s during the preflight",
    async (_planted, { failureCode, prepare, plant, untouched }) => {
      const cwd = await directory()
      await prepare(cwd)
      const output = capture()

      const exitCode = await runTry(
        ["--dir", "target", "--json"],
        context(output, cwd),
        slowPreflight(cwd, () => plant(cwd)),
      )

      expect(exitCode).toBe(3)
      expect(JSON.parse(output.stdout)).toMatchObject({
        failure_code: failureCode,
        exit_code: 3,
        commands: [],
      })
      await untouched(cwd)
    },
  )
})

describe("goppi try: the directory changes while it is being claimed", { timeout: 30_000 }, () => {
  it.each<[string, ClaimRace]>([
    [
      "the directory became a link",
      {
        beforeMarker: async (cwd) => {
          await mkdir(join(cwd, "victim"))
          await rename(join(cwd, "target"), join(cwd, "moved"))
          await symlink(join(cwd, "victim"), join(cwd, "target"))
        },
        untouched: async (cwd) => {
          expect(await readdir(join(cwd, "victim"))).toEqual([])
          // The lock went with the directory that was moved away, where goppi try cannot reach it.
          expect(await readdir(join(cwd, "moved"))).toEqual([TRY_LOCK])
        },
      },
    ],
    [
      "somebody else's directory took its place",
      {
        beforeMarker: async (cwd) => {
          await rm(join(cwd, "target"), { recursive: true })
          await mkdir(join(cwd, "target"))
          await writeFile(join(cwd, "target", "theirs.txt"), "theirs\n")
        },
        untouched: async (cwd) => {
          expect(await readdir(join(cwd, "target"))).toEqual(["theirs.txt"])
        },
      },
    ],
  ])(
    "leaves no marker and refuses when %s before the marker landed",
    async (_change, { beforeMarker, untouched }) => {
      const cwd = await directory()
      await mkdir(join(cwd, "target"))
      const output = capture()

      const exitCode = await runTry(["--dir", "target", "--json"], context(output, cwd), {
        ...preparedDocker(cwd, recordingService()),
        claimHooks: { beforeMarker: () => beforeMarker(cwd) },
      })

      expect(exitCode).toBe(3)
      expect(JSON.parse(output.stdout)).toMatchObject({
        failure_code: "TRY_DIRECTORY_CHANGED",
        exit_code: 3,
        commands: [],
        remediation: expect.stringContaining(`could not remove the lock ${TRY_LOCK}`),
      })
      expect(JSON.parse(output.stdout).remediation).not.toContain("Nothing was written")
      await untouched(cwd)
    },
  )

  it("says which directory it created when it stops before claiming it", async () => {
    const cwd = await directory()
    const output = capture()

    const exitCode = await runTry(["--dir", "new/try", "--human"], context(output, cwd), {
      ...preparedDocker(cwd, recordingService()),
      claimHooks: {
        beforeMarker: () => writeFile(join(cwd, "new", "try", "theirs.txt"), "theirs\n"),
      },
    })

    expect(exitCode).toBe(3)
    expect(output.stdout).toMatch(/^goppi try: refused \(TRY_DIRECTORY_CHANGED\)\n/u)
    expect(output.stdout).not.toContain("Nothing was written")
    expect(output.stdout).toContain(
      `goppi try created ${join(await realpath(cwd), "new")}; remove that directory if you do not want it.`,
    )
    expect(await readdir(join(cwd, "new", "try"))).toEqual(["theirs.txt"])
  })

  it("stops before the next step when its directory is replaced after the claim", async () => {
    const cwd = await directory()
    const project = join(cwd, "goppi-try")
    const run = recordingService({}, async (request) => {
      if (request.command === "init" && request.args[0] === "--target") {
        await rename(project, join(cwd, "moved"))
        await mkdir(project)
      }
    })
    const output = capture()

    const exitCode = await runTry(["--json"], context(output, cwd), preparedDocker(cwd, run))

    expect(exitCode).toBe(3)
    expect(JSON.parse(output.stdout)).toMatchObject({ failure_code: "TRY_DIRECTORY_CHANGED" })
    expect(run.requests.map((request) => request.command)).toEqual(["init"])
    expect(await readdir(project)).toEqual([])
  })
})

describe("goppi try: signals outside the cycle", { timeout: 30_000 }, () => {
  it.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const)(
    "lets a step finish on %s, stops before the next one and exits %i with its result",
    async (signal, expected) => {
      const cwd = await directory()
      const source = new EventEmitter()
      const run = recordingService({}, (request) => {
        if (request.command === "evalset" && request.args[0] === "draft") source.emit(signal)
      })
      const output = capture()

      const exitCode = await runTry(
        ["--json"],
        { ...context(output, cwd), signalSource: source },
        preparedDocker(cwd, run),
      )

      expect(exitCode).toBe(expected)
      const result = JSON.parse(output.stdout)
      expect(result).toMatchObject({
        status: "refused",
        exit_code: expected,
        failure_code: "TRY_INTERRUPTED",
        remediation: expect.stringContaining("Run the same goppi try again to continue"),
      })
      expect(result.commands.at(-1).argv.slice(0, 2)).toEqual(["evalset", "draft"])
      expect(run.requests.at(-1)?.command).toBe("evalset")
      expect(run.requests).toHaveLength(3)
      expect(output.stdout.trimEnd().split("\n")).toHaveLength(1)
      expect(source.listenerCount("SIGINT")).toBe(0)
      expect(source.listenerCount("SIGTERM")).toBe(0)
      expect(await readdir(join(cwd, "goppi-try"))).not.toContain(TRY_LOCK)

      // The step it let finish is whole, so the same goppi try carries on from there.
      const resumed = recordingService()
      expect(await runTry(["--json"], context(capture(), cwd), preparedDocker(cwd, resumed))).toBe(
        0,
      )
      expect(resumed.requests.map((request) => request.command)).toContain("cycle")
    },
  )

  it("reports an image inspection timeout before writing or recommending a pull", async () => {
    const cwd = await directory()
    const output = capture()

    const exitCode = await runTry(["--json"], context(output, cwd), {
      ...preparedDocker(cwd),
      inspectDocker: async () => {
        throw Object.assign(new Error("DOCKER_IMAGE_INSPECTION_TIMEOUT"), {
          code: "DOCKER_IMAGE_INSPECTION_TIMEOUT",
        })
      },
    })

    expect(exitCode).toBe(3)
    const result = JSON.parse(output.stdout)
    expect(result).toMatchObject({
      status: "refused",
      exit_code: 3,
      failure_code: "DOCKER_IMAGE_INSPECTION_TIMEOUT",
      commands: [],
    })
    expect(result.remediation).toContain("docker info")
    expect(result.remediation).not.toContain("docker pull")
    expect(await readdir(cwd)).toEqual([])
  })

  it("stops the preflight on SIGTERM, writes nothing and still prints its result", async () => {
    const cwd = await directory()
    const source = new EventEmitter()
    let aborted = false
    const output = capture()

    const exitCode = await runTry(
      ["--json"],
      { ...context(output, cwd), signalSource: source },
      {
        ...preparedDocker(cwd),
        inspectDocker: async (_images, _executable, signal) => {
          source.emit("SIGTERM")
          aborted = signal?.aborted === true
          throw Object.assign(new Error("DOCKER_IMAGE_INSPECTION_FAILED"), {
            code: "DOCKER_IMAGE_INSPECTION_FAILED",
          })
        },
      },
    )

    expect(exitCode).toBe(143)
    expect(aborted).toBe(true)
    expect(JSON.parse(output.stdout)).toMatchObject({
      status: "refused",
      exit_code: 143,
      failure_code: "TRY_INTERRUPTED",
      remediation: expect.stringContaining("Nothing was written."),
      commands: [],
    })
    expect(await readdir(cwd)).toEqual([])
  })

  it("says so in human mode when a signal stops it", async () => {
    const cwd = await directory()
    const source = new EventEmitter()
    const run = recordingService({}, (request) => {
      if (request.command === "propose") source.emit("SIGINT")
    })
    const output = capture()

    const exitCode = await runTry(
      ["--human"],
      { ...context(output, cwd), signalSource: source },
      preparedDocker(cwd, run),
    )

    expect(exitCode).toBe(130)
    expect(output.stderr).toContain(
      "goppi try: SIGINT received; stopping after the current step.\n",
    )
    expect(output.stdout).toContain(
      "goppi try: refused (TRY_INTERRUPTED)\nRemediation: goppi try stopped on SIGINT after `goppi propose import",
    )
    expect(output.stderr).toContain("[5/8]")
    expect(output.stderr).not.toContain("[6/8]")
  })

  it("kills the preflight's Docker CLI when a signal arrives", async () => {
    const cwd = await directory()
    const docker = join(cwd, "..", `${cwd.split("/").at(-1)}-slow-docker`)
    const pidFile = `${docker}.pid`
    onTestFinished(async () => {
      const removals = await Promise.allSettled([
        rm(docker, { force: true }),
        rm(pidFile, { force: true }),
      ])
      const failures = removals.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      )
      if (failures.length > 0) throw new AggregateError(failures, "slow Docker cleanup failed")
    })
    await writeFile(docker, `#!/bin/sh\necho $$ > '${pidFile}'\nexec sleep 30\n`)
    await chmod(docker, 0o700)
    const source = new EventEmitter()
    const output = capture()

    const pending = runTry(
      ["--json"],
      { ...context(output, cwd, { GOPPI_DOCKER_EXECUTABLE: docker }), signalSource: source },
      { createService: recordingService().createService },
    )
    try {
      const observed = await waitForPidOrCompletion(pidFile, pending)
      if (observed.kind === "completed") {
        throw new Error(
          `goppi try exited with ${observed.result} before the fake Docker CLI started: ${output.stdout}${output.stderr}`,
        )
      }
      if (observed.kind === "rejected") throw observed.reason
      if (observed.kind === "timed_out") {
        throw new Error(
          `the fake Docker CLI did not start and goppi try did not finish within ${observed.timeoutMs}ms`,
        )
      }
      source.emit("SIGINT")

      expect(await pending).toBe(130)
      expect(JSON.parse(output.stdout)).toMatchObject({
        exit_code: 130,
        failure_code: "TRY_INTERRUPTED",
      })
      expect(isRunning(observed.pid)).toBe(false)
    } finally {
      source.emit("SIGINT")
      await Promise.allSettled([pending])
    }
  })
})

describe("goppi try: what a rerun finds", { timeout: 30_000 }, () => {
  it.each([
    ["ESRCH", "dead"],
    ["EPERM", "live"],
    ["EIO", "unknown"],
  ] as const)("classifies %s PID probes as %s", (code, state) => {
    failPidProbe(process.pid, code)
    expect(probeTryProcessState(process.pid)).toBe(state)
  })

  it("names a temporary file a killed goppi process left, instead of stopping on it again", async () => {
    const cwd = await directory()
    await completedTryWithPreparedPreflight(cwd)
    // In a shape the private writers refuse (others may read it), so the next write stops on it.
    const leftover = join(
      await realpath(cwd),
      "goppi-try",
      EXAMPLE,
      `.evalset-approval.json.${deadPid()}.2b541edf-05c1-47bc-8f80-5ffa818f0f80.tmp`,
    )
    await writeFile(leftover, "{}", { mode: 0o600 })
    await chmod(leftover, 0o644)
    const rerun = recordingService()
    const output = capture()

    const exitCode = await runTry(["--json"], context(output, cwd), preparedDocker(cwd, rerun))

    expect(exitCode).toBe(3)
    const result = JSON.parse(output.stdout)
    expect(result).toMatchObject({ failure_code: "TRY_CRASH_LEFTOVER" })
    expect(result.remediation).toContain(leftover)
    expect(result.remediation).toContain("remove that file")
    expect(rerun.requests).toEqual([])
    expect(await readdir(join(cwd, "goppi-try", EXAMPLE))).toContain(leftover.split("/").at(-1))
  })

  it("passes over a temporary the private writers resolve themselves", async () => {
    const cwd = await directory()
    await completedTryWithPreparedPreflight(cwd)
    // A private writer killed before its link: one link, so nothing was published from it.
    const leftover = join(
      await realpath(cwd),
      "goppi-try",
      EXAMPLE,
      `.evalset-approval.json.${deadPid()}.2b541edf-05c1-47bc-8f80-5ffa818f0f80.tmp`,
    )
    await writeFile(leftover, "{}", { mode: 0o600 })
    const output = capture()

    expect(
      await runTry(["--json"], context(output, cwd), preparedDocker(cwd, recordingService())),
    ).toBe(0)
    expect(JSON.parse(output.stdout)).toMatchObject({ status: "success", exit_code: 0 })
  })

  it("names the task runner's temporary a goppi process killed after linking it left", async () => {
    const cwd = await directory()
    await completedTryWithPreparedPreflight(cwd)
    const project = join(await realpath(cwd), "goppi-try")
    const runner = join(project, "harness/tools/task-runner.mjs")
    const leftover = join(
      project,
      ".goppi/examples",
      `.task-runner.mjs.${deadPid()}.2b541edf-05c1-47bc-8f80-5ffa818f0f80.tmp`,
    )
    await link(runner, leftover)
    const rerun = recordingService()
    const output = capture()

    expect(await runTry(["--json"], context(output, cwd), preparedDocker(cwd, rerun))).toBe(3)
    const result = JSON.parse(output.stdout)
    expect(result).toMatchObject({ failure_code: "TRY_CRASH_LEFTOVER" })
    expect(result.remediation).toContain(leftover)
    expect(rerun.requests).toEqual([])
    expect((await lstat(runner)).nlink).toBe(2)
  })

  it("refuses while another goppi try holds the directory", async () => {
    const cwd = await directory()
    await completedTryWithPreparedPreflight(cwd)
    const lock = join(cwd, "goppi-try", TRY_LOCK)
    await writeFile(
      lock,
      `${JSON.stringify({ pid: process.pid, schema: "goppi.try_lock.v1" })}\n`,
      {
        mode: 0o600,
      },
    )
    const second = recordingService()
    const output = capture()

    expect(await runTry(["--json"], context(output, cwd), preparedDocker(cwd, second))).toBe(3)
    expect(JSON.parse(output.stdout)).toMatchObject({
      failure_code: "TRY_DIRECTORY_BUSY",
      remediation: expect.stringContaining(`process ${process.pid}`),
    })
    expect(second.requests).toEqual([])
    expect(await readdir(join(cwd, "goppi-try"))).toContain(TRY_LOCK)
  })

  it("names the lock a killed goppi try left, and does not remove it itself", async () => {
    const cwd = await directory()
    await completedTryWithPreparedPreflight(cwd)
    const lock = join(await realpath(cwd), "goppi-try", TRY_LOCK)
    await writeFile(lock, `${JSON.stringify({ pid: deadPid(), schema: "goppi.try_lock.v1" })}\n`, {
      mode: 0o600,
    })
    const output = capture()

    expect(await runTry(["--json"], context(output, cwd), preparedDocker(cwd))).toBe(3)
    expect(JSON.parse(output.stdout)).toMatchObject({
      failure_code: "TRY_LOCK_STALE",
      remediation: expect.stringContaining(lock),
    })
    expect(await readdir(join(cwd, "goppi-try"))).toContain(TRY_LOCK)
  })

  it("does not call a lock stale when its process status cannot be checked", async () => {
    const cwd = await directory()
    await completedTryWithPreparedPreflight(cwd)
    const lock = join(await realpath(cwd), "goppi-try", TRY_LOCK)
    await writeFile(
      lock,
      `${JSON.stringify({ pid: process.pid, schema: "goppi.try_lock.v1" })}\n`,
      {
        mode: 0o600,
      },
    )
    failPidProbe(process.pid, "EIO")
    const output = capture()
    const service = recordingService()

    expect(await runTry(["--json"], context(output, cwd), preparedDocker(cwd, service))).toBe(3)
    const result = JSON.parse(output.stdout)
    expect(result).toMatchObject({ failure_code: "TRY_LOCK_UNCONFIRMED" })
    expect(result.remediation).toContain("process status could not be verified")
    expect(result.remediation).not.toContain("no longer running")
    expect(service.requests).toEqual([])
    expect(await readdir(join(cwd, "goppi-try"))).toContain(TRY_LOCK)
  })

  it("does not call a temporary's writer dead when its process status is unknown", async () => {
    const cwd = await directory()
    await completedTryWithPreparedPreflight(cwd)
    const leftover = join(
      await realpath(cwd),
      "goppi-try",
      EXAMPLE,
      `.evalset-approval.json.${process.pid}.2b541edf-05c1-47bc-8f80-5ffa818f0f80.tmp`,
    )
    await writeFile(leftover, "{}", { mode: 0o600 })
    failPidProbe(process.pid, "EIO")
    const output = capture()
    const service = recordingService()

    expect(await runTry(["--json"], context(output, cwd), preparedDocker(cwd, service))).toBe(3)
    const result = JSON.parse(output.stdout)
    expect(result).toMatchObject({ failure_code: "TRY_CRASH_LEFTOVER" })
    expect(result.remediation).toContain("status could not be verified")
    expect(result.remediation).not.toContain("no longer runs")
    expect(service.requests).toEqual([])
    expect(await readdir(join(cwd, "goppi-try", EXAMPLE))).toContain(leftover.split("/").at(-1))
  })

  it.each([
    ["STORAGE_CORRUPT", "start fresh with goppi try --dir <path>"],
    ["EXECUTION_BUSY", "Another goppi command appears to be writing in this directory"],
    // An unsettled Docker create: wait, then the same goppi try, which resumes its alias.
    [
      "EXECUTION_RECOVERY_REQUIRED",
      "Wait for any goppi command still using this directory to finish, then run the same goppi try again",
    ],
    [
      "LOCAL_EVALUATION_ALREADY_RUNNING",
      "Another goppi command appears to be writing in this directory",
    ],
    [
      "PUBLICATION_SCAN_BUDGET_EXHAUSTED",
      "goppi stopped waiting for a write in this directory that another process had not finished",
    ],
  ])("does not send %s back to the same goppi try blindly", async (code, advice) => {
    const cwd = await directory()
    const run = recordingService({ cycle: refused(code, "Inspect the store.") })
    const output = capture()

    expect(await runTry(["--json"], context(output, cwd), preparedDocker(cwd, run))).toBe(3)
    const result = JSON.parse(output.stdout)
    expect(result.failure_code).toBe(code)
    expect(result.remediation).toContain(advice)
    expect(result.remediation).not.toContain("fix the cause, and run the same goppi try again")
  })

  it("does not hang on a FIFO where its marker should be", async () => {
    const cwd = await directory()
    const project = join(cwd, "goppi-try")
    await mkdir(project)
    expect(spawnSync("mkfifo", [join(project, TRY_MARKER)]).status).toBe(0)
    const output = capture()

    expect(await runTry(["--json"], context(output, cwd), preparedDocker(cwd))).toBe(3)
    expect(JSON.parse(output.stdout)).toMatchObject({ failure_code: "TRY_DIRECTORY_NOT_OWNED" })
  })

  it("reports a marker it cannot read as a permission problem", async () => {
    const cwd = await directory()
    await completedTryWithPreparedPreflight(cwd)
    const marker = join(cwd, "goppi-try", TRY_MARKER)
    await chmod(marker, 0o000)
    const output = capture()

    try {
      expect(await runTry(["--json"], context(output, cwd), preparedDocker(cwd))).toBe(3)
      const result = JSON.parse(output.stdout)
      expect(result).toMatchObject({
        failure_code: "TRY_MARKER_UNREADABLE",
        remediation: expect.stringContaining("chmod 600"),
      })
      expect(result.remediation).toContain("pass --dir <path> naming a new or empty directory")
    } finally {
      await chmod(marker, 0o600)
    }
  })

  it("refuses a task runner that became a hard link after it was generated, instead of crashing", async () => {
    const cwd = await directory()
    const runner = join(cwd, "goppi-try", "harness/tools/task-runner.mjs")
    // Linked once `init example` has written it, so only the check before the draft sees it.
    const run = recordingService({}, async (request) => {
      if (request.command === "init" && request.args[0] === "example") {
        await link(runner, join(cwd, "extra-link.mjs"))
      }
    })
    const output = capture()

    expect(await runTry(["--json"], context(output, cwd), preparedDocker(cwd, run))).toBe(3)
    expect(JSON.parse(output.stdout)).toMatchObject({
      failure_code: "HARNESS_PATH_INVALID",
      remediation: expect.stringContaining("not the synthetic example"),
    })
    expect(run.requests.map((request) => request.command)).toEqual(["init", "init"])
  })

  it("refuses a file added to the harness as a changed example", async () => {
    const cwd = await directory()
    await completedTryWithPreparedPreflight(cwd)
    await writeFile(join(cwd, "goppi-try", "harness", "notes.md"), "mine\n")
    const output = capture()

    expect(
      await runTry(["--json"], context(output, cwd), preparedDocker(cwd, recordingService())),
    ).toBe(3)
    expect(JSON.parse(output.stdout)).toMatchObject({ failure_code: "EXAMPLE_TEMPLATE_CHANGED" })
  })

  it("does not run the cycle on a runner edited while the plan was being sealed", async () => {
    const cwd = await directory()
    const runner = join(cwd, "goppi-try", "harness/tools/task-runner.mjs")
    const run = recordingService({}, async (request) => {
      if (request.command === "config")
        await writeFile(runner, `${await readFile(runner, "utf8")}//\n`)
    })
    const output = capture()

    expect(await runTry(["--json"], context(output, cwd), preparedDocker(cwd, run))).toBe(3)
    expect(JSON.parse(output.stdout)).toMatchObject({ failure_code: "EXAMPLE_TEMPLATE_CHANGED" })
    expect(run.requests.map((request) => request.command)).not.toContain("cycle")
  })
})

describe("goppi try: a stored run that is not clean", { timeout: 30_000 }, () => {
  const resumed =
    "This run was resumed after an interruption: 5 runner attempts stored before it had no stored answer, so they were replayed as infra missing."

  it("says a resumed, incomplete run is not clean and how to start a fresh one", async () => {
    const view = {
      classification: "incomplete",
      observed_change: "incomplete",
      accounting: {
        paired: 7,
        missing: 5,
        effects: [],
        cost: { status: "not_measured" },
        duration: { status: "not_measured" },
      },
      limitations: [resumed],
    }
    const dir = await directory()
    const run = recordingService({ cycle: runView("cycle", view), report: runView("report", view) })
    const output = capture()

    expect(await runTry(["--json"], context(output, dir), preparedDocker(dir, run))).toBe(0)
    const result = JSON.parse(output.stdout)
    expect(result).toMatchObject({
      status: "success",
      exit_code: 0,
      run_clean: false,
      approved_evalset: {
        alias: "synthetic-local-better-v1",
        draft_digest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
      },
      run_warning: {
        problems: [resumed, expect.stringContaining("7 paired / 5 missing")],
        fresh_command: `goppi try --backend docker --dir goppi-try --run try-2`,
        remediation: expect.stringContaining("goppi try replays that stored run every time"),
      },
    })
    expect(result.next_commands).toContain("goppi try --backend docker --dir goppi-try --run try-2")
  })

  it("uses the invoked source entry for a fresh run after a stored warning", async () => {
    const dir = await directory()
    const output = capture()
    const view = {
      classification: "incomplete",
      accounting: {
        paired: 7,
        missing: 5,
        effects: [],
        cost: { status: "not_measured" },
        duration: { status: "not_measured" },
      },
      limitations: [resumed],
    }
    const run = recordingService({ cycle: runView("cycle", view), report: runView("report", view) })
    const invocation = {
      executable: "/source runtime/node",
      entry: "/source checkout/dist/cli.mjs",
      documentation: "/source checkout/docs/QUICKSTART.md",
    }
    const dependencies = preparedDocker(dir, run)

    expect(await runTry(["--json"], { ...context(output, dir), invocation }, dependencies)).toBe(0)

    const project = await realpath(join(dir, "goppi-try"))
    const fresh = `'/source runtime/node' '/source checkout/dist/cli.mjs' try --backend docker --dir ${project} --run try-2`
    const result = JSON.parse(output.stdout)
    expect(result.run_warning.fresh_command).toBe(fresh)
    expect(result.next_commands).toContain(fresh)

    const human = capture()
    expect(await runTry(["--human"], { ...context(human, dir), invocation }, dependencies)).toBe(0)
    expect(human.stdout).toContain(`A fresh run instead of the stored one: ${fresh}`)
  })

  it("prints the warning and the fresh command in human mode", async () => {
    const view = {
      limitations: [
        "The runner did not yield a usable execution result. Check local Docker daemon access, the configured Docker executable and sealed image availability; runtime or storage failures may also require inspection. After resolving the cause, run a new alias.",
      ],
      classification: "incomplete",
      accounting: {
        paired: 0,
        missing: 0,
        effects: [],
        cost: { status: "not_measured" },
        duration: { status: "not_measured" },
      },
    }
    const dir = await directory()
    const run = recordingService({ cycle: runView("cycle", view), report: runView("report", view) })
    const output = capture()

    expect(
      await runTry(
        ["--scenario", "worse", "--run", "demo", "--human"],
        context(output, dir),
        preparedDocker(dir, run),
      ),
    ).toBe(0)
    expect(output.stdout).toContain("Warning: The run stored as demo is not a clean completed run")
    expect(output.stdout).toContain("Approved synthetic evalset: alias synthetic-local-worse-v1")
    expect(output.stdout).toContain("  - The runner did not yield a usable execution result.")
    expect(output.stdout).toContain(
      "A fresh run instead of the stored one: goppi try --backend docker --dir goppi-try --scenario worse --run demo-2 --human",
    )
  })

  it("accepts the incomplete scenario's own missing unit as its clean result", async () => {
    const view = {
      classification: "incomplete",
      accounting: {
        paired: 33,
        missing: 3,
        effects: [],
        cost: { status: "not_measured" },
        duration: { status: "not_measured" },
      },
    }
    const dir = await directory()
    const run = recordingService({ cycle: runView("cycle", view), report: runView("report", view) })
    const output = capture()

    expect(
      await runTry(
        ["--scenario", "incomplete", "--json"],
        context(output, dir),
        preparedDocker(dir, run),
      ),
    ).toBe(0)
    expect(JSON.parse(output.stdout)).toMatchObject({ run_clean: true })
    expect(JSON.parse(output.stdout).run_warning).toBeUndefined()
  })

  it("does not take an incomplete scenario run with nothing missing as its result", async () => {
    // A runner whose own kill failed to end it answers the case, so the example's missing unit is gone.
    const view = {
      classification: "indeterminate",
      accounting: {
        paired: 36,
        missing: 0,
        effects: [],
        cost: { status: "not_measured" },
        duration: { status: "not_measured" },
      },
    }
    const dir = await directory()
    const run = recordingService({ cycle: runView("cycle", view), report: runView("report", view) })
    const output = capture()

    expect(
      await runTry(
        ["--scenario", "incomplete", "--json"],
        context(output, dir),
        preparedDocker(dir, run),
      ),
    ).toBe(0)
    const printed = JSON.parse(output.stdout)
    expect(printed).toMatchObject({ run_clean: false })
    expect(printed.run_warning.problems).toEqual([
      'The "incomplete" scenario leaves one unit missing, but this run is indeterminate with 36 paired / 0 missing.',
    ])
  })
})

describe("goppi try: what it echoes", { timeout: 30_000 }, () => {
  it("escapes control characters from --dir in human output", async () => {
    const cwd = await directory()
    const output = capture()

    expect(
      await runTry(
        ["--dir", "a\u001b[2Jb\nc", "--human"],
        {
          ...context(output, cwd),
          invocation: {
            executable: "/runtime/node",
            entry: "/package/dist/cli.mjs",
            documentation: "/package/docs/QUICKSTART.md",
          },
        },
        preparedDocker(cwd, recordingService()),
      ),
    ).toBe(0)
    expect(output.stdout).not.toContain("\u001b")
    expect(output.stderr).toContain("in a\\u001b[2Jb\\u000ac (Docker")
    expect(output.stdout).toContain("  cd $'")
    expect(output.stdout).toContain("a\\x1b[2Jb\\x0ac'\n")
  })

  it("tells an empty GOPPI_DOCKER_EXECUTABLE apart from a missing Docker", async () => {
    const cwd = await directory()
    const output = capture()

    expect(await runTry(["--json"], context(output, cwd, { GOPPI_DOCKER_EXECUTABLE: "" }))).toBe(3)
    expect(JSON.parse(output.stdout)).toMatchObject({
      failure_code: "DOCKER_EXECUTABLE_UNAVAILABLE",
      remediation: expect.stringContaining("GOPPI_DOCKER_EXECUTABLE is set but empty"),
    })
  })
})

describe("goppi try: round-two findings", { timeout: 30_000 }, () => {
  it.each([
    [
      "named for a process that is running now",
      () => `.evalset-approval.json.${process.pid}.2b541edf-05c1-47bc-8f80-5ffa818f0f80.tmp`,
      "which is running now",
    ],
    [
      "with a reserved name that is not a temporary",
      () => ".notes.tmp",
      "a name goppi's writers reserve",
    ],
    [
      "named for a process number no host allocates",
      () => ".evalset-approval.json.3000000000.2b541edf-05c1-47bc-8f80-5ffa818f0f80.tmp",
      "a name goppi's writers reserve",
    ],
  ])("names a temporary %s instead of stopping at a step", async (_kind, name, reason) => {
    const cwd = await directory()
    await completedTryWithPreparedPreflight(cwd)
    const blocker = join(await realpath(cwd), "goppi-try", EXAMPLE, name())
    await writeFile(blocker, "{}", { mode: 0o600 })
    const rerun = recordingService()
    const output = capture()

    expect(await runTry(["--json"], context(output, cwd), preparedDocker(cwd, rerun))).toBe(3)
    const result = JSON.parse(output.stdout)
    expect(result.failure_code).toBe("TRY_CRASH_LEFTOVER")
    expect(result.remediation).toContain(blocker)
    expect(result.remediation).toContain(reason)
    expect(result.remediation).toContain("pass --dir <path> naming a new or empty directory")
    expect(rerun.requests).toEqual([])
  })

  it("reports the project code of a step the command service refused, not COMMAND_FAILED", async () => {
    const cwd = await directory()
    await completedTryWithPreparedPreflight(cwd)
    const config = join(cwd, "goppi-try", ".goppi", "config.json")
    await rename(config, `${config}.moved`)
    await symlink(`${config}.moved`, config)
    const output = capture()

    expect(
      await runTry(["--json"], context(output, cwd), preparedDocker(cwd, recordingService())),
    ).toBe(3)
    const result = JSON.parse(output.stdout)
    expect(result).toMatchObject({
      failure_code: "PATH_SYMLINK_REJECTED",
      failed_command: { argv: ["init", "--target", "harness", "--json"] },
    })
    expect(result.remediation).toContain("start fresh with goppi try --dir <path>")
  })

  it("names the exact commands that replay the held scenario or start the new one elsewhere", async () => {
    const cwd = await directory()
    const first = ["--dir", "demo", "--run", "demo-1", "--json"]
    expect(
      await runTry(first, context(capture(), cwd), preparedDocker(cwd, recordingService())),
    ).toBe(0)
    const output = capture()

    const exitCode = await runTry(
      ["--dir", "demo", "--scenario", "worse", "--run", "demo-1", "--human"],
      context(output, cwd),
      preparedDocker(cwd, recordingService()),
    )

    expect(exitCode).toBe(3)
    expect(output.stdout).toMatch(/^goppi try: refused \(SCENARIO_CONFLICT\)\n/u)
    expect(output.stdout).toContain(
      "To replay it: goppi try --backend docker --dir demo --run demo-1 --human.",
    )
    expect(output.stdout).toContain(
      "goppi try --backend docker --dir <new-directory> --scenario worse --run demo-1 --human",
    )
  })

  it.each([
    ["-x", "  cd ./-x\n"],
    ["-", "  cd ./-\n"],
  ])("does not print --dir %s as an option to cd", async (dir, line) => {
    const cwd = await directory()
    const output = capture()

    expect(
      await runTry(
        ["--dir", dir, "--human"],
        context(output, cwd),
        preparedDocker(cwd, recordingService()),
      ),
    ).toBe(0)
    expect(output.stdout).toContain(line)
  })

  it("escapes line separators and bidirectional controls from --dir in human output", async () => {
    const cwd = await directory()
    const output = capture()

    expect(
      await runTry(
        ["--dir", "a\u202eb\u2028c", "--human"],
        {
          ...context(output, cwd),
          invocation: {
            executable: "/runtime/node",
            entry: "/package/dist/cli.mjs",
            documentation: "/package/docs/QUICKSTART.md",
          },
        },
        preparedDocker(cwd, recordingService()),
      ),
    ).toBe(0)
    expect(output.stdout).not.toMatch(/[\u2028\u202e]/u)
    expect(output.stderr).not.toMatch(/[\u2028\u202e]/u)
    expect(output.stderr).toContain("in a\\u202eb\\u2028c (Docker")
    expect(output.stdout).toContain("  cd $'")
    expect(output.stdout).toContain("a\\xe2\\x80\\xaeb\\xe2\\x80\\xa8c'\n")
  })

  it("gives a marker that lost its private mode the same two ways forward as an unreadable one", async () => {
    const cwd = await directory()
    await completedTryWithPreparedPreflight(cwd)
    const marker = join(cwd, "goppi-try", TRY_MARKER)
    await chmod(marker, 0o644)
    const output = capture()

    expect(await runTry(["--json"], context(output, cwd), preparedDocker(cwd))).toBe(3)
    const result = JSON.parse(output.stdout)
    expect(result.failure_code).toBe("TRY_MARKER_NOT_PRIVATE")
    expect(result.remediation).toContain("its mode is 644")
    expect(result.remediation).toContain("chmod 600")
    expect(result.remediation).toContain("pass --dir <path> naming a new or empty directory")
  })

  it("refuses a stored run whose view it cannot read, and does not call it clean", async () => {
    const cwd = await directory()
    const unreadable = { schema: "goppi.local_run_view.v9" }
    const run = recordingService({
      cycle: runView("cycle", unreadable),
      report: runView("report", unreadable),
    })
    const output = capture()

    expect(await runTry(["--json"], context(output, cwd), preparedDocker(cwd, run))).toBe(3)
    const result = JSON.parse(output.stdout)
    expect(result).toMatchObject({
      status: "refused",
      failure_code: "LOCAL_RUN_VIEW_UNREADABLE",
      failed_command: { argv: ["cycle", ...result.failed_command.argv.slice(1)], exit_code: 3 },
    })
    expect(result).not.toHaveProperty("run_clean")
    expect(result).not.toHaveProperty("report")
  })

  it("writes its marker and lock with mode 600 whatever the umask", async () => {
    const base = await realpath(await directory())
    const dir = join(base, "t")
    await mkdir(dir, { mode: 0o755 })
    const previous = process.umask(0o277)
    let claim: Awaited<ReturnType<typeof claimTryDirectory>>
    try {
      claim = await claimTryDirectory(dir, "better", { created: undefined, changes: [] })
    } finally {
      process.umask(previous)
    }
    try {
      expect((await lstat(join(dir, TRY_MARKER))).mode & 0o777).toBe(0o600)
      expect((await lstat(join(dir, TRY_LOCK))).mode & 0o777).toBe(0o600)
    } finally {
      await claim.releaseLock?.()
    }
  })
})

describe("goppi try: the commands it prints read back in the shells operators use", {
  timeout: 30_000,
}, () => {
  it.each(["/bin/bash", "/bin/zsh"])("gives %s the exact --dir it was run with", async (shell) => {
    const cwd = await directory()
    const names = [
      "a b",
      "it's",
      "$(touch PWNED1)",
      "a'$(touch PWNED2)'b",
      "-x",
      "a\nb",
      "rtl\u202eevil",
      "nel\u0085x",
      "e\u001b[31mred",
      "del\u007fx",
      "\u200fx",
      "\ud55c\uae00",
      "back\\slash",
      "q'\n",
    ]
    for (const name of names) {
      await mkdir(join(cwd, name), { recursive: true })
      await writeFile(
        join(cwd, name, TRY_MARKER),
        `${JSON.stringify({ scenario: "worse", schema: "goppi.try_directory.v1" })}\n`,
        { mode: 0o600 },
      )
      const output = capture()
      expect(
        await runTry(["--dir", name, "--json"], context(output, cwd), preparedDocker(cwd)),
      ).toBe(3)
      const replay = /To replay it: (goppi try .*?)\. To run/su.exec(
        JSON.parse(output.stdout).remediation,
      )?.[1]
      expect(replay).toBeDefined()
      const read = spawnSync(shell, ["-c", `goppi() { shift; printf '%s\\0' "$@"; }; ${replay}`], {
        cwd,
        encoding: "utf8",
        env: { ...process.env, LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" },
      })
      expect(read.error, `could not start ${shell}`).toBeUndefined()
      expect(read.status, `${shell} exited unsuccessfully: ${read.stderr}`).toBe(0)
      const args = read.stdout.split("\0")
      const dir = args[args.indexOf("--dir") + 1]
      expect([name, `./${name}`]).toContain(dir)
    }
    expect((await readdir(cwd)).filter((entry) => entry.startsWith("PWNED"))).toEqual([])
  })
})

describe("goppi try: its directory is moved away while a step runs", { timeout: 30_000 }, () => {
  it.each([
    ["an empty directory", (project: string) => mkdir(project)],
    ["a symbolic link", (project: string) => symlink(join(project, "..", "victim"), project)],
  ])(
    "says the directory changed, and where its lock was left, when %s replaces it",
    async (_kind, replace) => {
      const cwd = await directory()
      const project = join(cwd, "goppi-try")
      await mkdir(join(cwd, "victim"))
      const run = recordingService()
      const createService: TryDependencies["createService"] = (options) => {
        const service = run.createService(options)
        return async (request) => {
          if (request.command === "config") {
            await rename(project, join(cwd, "moved"))
            await replace(project)
          }
          return service(request)
        }
      }
      const output = capture()

      expect(
        await runTry(["--json"], context(output, cwd), preparedDocker(cwd, { createService })),
      ).toBe(3)
      const result = JSON.parse(output.stdout)
      expect(result.failure_code).toBe("TRY_DIRECTORY_CHANGED")
      expect(result.remediation).not.toContain("recognised as goppi try's own")
      expect(result.remediation).toContain("may have written into what now sits at that path")
      expect(result.failed_command.argv.slice(0, 3)).toEqual(["config", "docker-plan", "seal"])
      expect(result.remediation).toContain(
        `could not remove its lock ${join(await realpath(cwd), "goppi-try", TRY_LOCK)}`,
      )
      expect(await readdir(join(cwd, "moved"))).toContain(TRY_LOCK)
      expect(await readdir(join(cwd, "victim"))).toEqual([])
    },
  )
})

describe("goppi try: a lock nobody can vouch for", { timeout: 30_000 }, () => {
  it("does not call an empty lock a dead goppi try's, and removes nothing", async () => {
    const cwd = await directory()
    await completedTryWithPreparedPreflight(cwd)
    const lock = join(await realpath(cwd), "goppi-try", TRY_LOCK)
    await writeFile(lock, "", { mode: 0o600 })
    const output = capture()

    expect(await runTry(["--json"], context(output, cwd), preparedDocker(cwd))).toBe(3)
    const result = JSON.parse(output.stdout)
    expect(result.failure_code).toBe("TRY_LOCK_UNCONFIRMED")
    expect(result.remediation).toContain(`${lock} is empty or is not a lock goppi try wrote`)
    expect(result.remediation).toContain("only if no other goppi try is running")
    expect(result.remediation).not.toContain("no longer running")
    expect(await readdir(join(cwd, "goppi-try"))).toContain(TRY_LOCK)
  })
})

describe("goppi try: an ancestor of its directory changes while a step runs", {
  timeout: 30_000,
}, () => {
  it.each([
    [
      "replaced by a file",
      async (parent: string) => {
        await rename(parent, `${parent}.moved`)
        await writeFile(parent, "not a directory\n")
      },
      (parent: string) => join(`${parent}.moved`, "d"),
    ],
    [
      "made unreadable",
      (parent: string) => chmod(parent, 0o000),
      (parent: string) => join(parent, "d"),
    ],
  ])(
    "prints one result, exits 3 and names its lock when the parent is %s",
    async (_kind, change, holder) => {
      const cwd = await directory()
      const parent = join(cwd, "p")
      await mkdir(parent)
      const run = recordingService()
      const createService: TryDependencies["createService"] = (options) => {
        const service = run.createService(options)
        return async (request) => {
          if (request.command === "config") await change(parent)
          return service(request)
        }
      }
      const output = capture()

      let exitCode: number
      try {
        exitCode = await runTry(
          ["--dir", "p/d", "--json"],
          context(output, cwd),
          preparedDocker(cwd, { createService }),
        )
      } finally {
        await chmod(parent, 0o700).catch(() => undefined)
      }

      expect(exitCode).toBe(3)
      expect(output.stdout.trimEnd().split("\n")).toHaveLength(1)
      const result = JSON.parse(output.stdout)
      expect(result).toMatchObject({ status: "refused", exit_code: 3 })
      // Either its lock is gone, or the result names where it was left.
      const left = (await readdir(holder(parent))).includes(TRY_LOCK)
      if (left) {
        expect(result.remediation).toContain(
          `could not remove its lock ${join(await realpath(cwd), "p", "d", TRY_LOCK)}`,
        )
      }
    },
  )
})
