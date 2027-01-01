import { EventEmitter } from "node:events"
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it, vi } from "vitest"
import { refuseLiveCommand } from "../../src/application/live-command.js"
import { LOCAL_EXAMPLE_IMAGE } from "../../src/application/live-execution/example.js"
import { resolveLocalReference } from "../../src/application/live-execution/references.js"
import type { LocalCommandPort } from "../../src/application/local-command.js"
import { createApplicationCommandService } from "../../src/application/orchestration/command-service.js"
import { runCli } from "../../src/cli/run.js"
import { withLocalExecutionSignalHandlers } from "../../src/cli/signal-cancellation.js"
import {
  refuseSyntheticExampleCredential,
  type SyntheticExampleServiceOptions,
  syntheticExampleEnvironment,
} from "../../src/cli/synthetic-example.js"
import { runTry as runTryImplementation } from "../../src/cli/try.js"
import { openNonBlockingNoFollow } from "../../src/project/file-descriptors.js"
import * as nativePlatform from "../../src/runtime/native-platform.js"
import { SUPPORTED_NODE_TEXT } from "../../src/runtime/node-version.js"
import { HOMEBREW_NODE_COMMANDS, machOExecutable } from "../support/mach-o-fixture.js"

// Passes every open through, so a test can make opening one file fail with an injected error.
vi.mock("../../src/project/file-descriptors.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/project/file-descriptors.js")>()
  return { ...actual, openNonBlockingNoFollow: vi.fn(actual.openNonBlockingNoFollow) }
})
const { openNonBlockingNoFollow: realOpenNonBlockingNoFollow } = await vi.importActual<
  typeof import("../../src/project/file-descriptors.js")
>("../../src/project/file-descriptors.js")

const runTry: typeof runTryImplementation = (argv, context, dependencies) =>
  runTryImplementation(
    argv.includes("--help") ? argv : ["--backend", "docker", ...argv],
    context,
    dependencies,
  )

import { TRY_MARKER } from "../../src/cli/try-directory.js"
import { parseTryArguments, TRY_APPROVAL } from "../../src/cli/try-options.js"
import {
  capture,
  completedTry,
  context,
  directory,
  dockerFor,
  examplePort,
  fakeDocker,
  fakeDockerWithPreparedPreflight as preparedDocker,
  recordingService,
  refused,
  refusingDocker,
  runView,
  templateApproval,
} from "./try-fixtures.js"

const APPROVAL = ".goppi/examples/local/better/evalset-approval.json"
const AUTHORING = ".goppi/examples/local/better/evalset-authoring.json"

describe("goppi try: arguments", () => {
  it.each([
    ["native", "25.2.0"],
    ["docker", "25.2.0"],
    ["native", "26.15.0"],
    ["docker", "26.15.0"],
  ] as const)(
    "refuses unsupported Node before %s prerequisites or directory claim (%s)",
    async (backend, version) => {
      const cwd = await directory()
      const output = capture()
      const original = Object.getOwnPropertyDescriptor(process.versions, "node")
      try {
        Object.defineProperty(process.versions, "node", { value: version, configurable: true })
        const exitCode = await runTryImplementation(
          ["--backend", backend, "--json"],
          context(output, cwd),
          refusingDocker(),
        )
        expect(exitCode).toBe(3)
        expect(JSON.parse(output.stdout)).toMatchObject({
          failure_code: "NODE_VERSION_UNSUPPORTED",
          remediation: "Use Node.js 24.x or 26.x (26.15.1 or later). Nothing was written.",
        })
        expect(await readdir(cwd)).toEqual([])
      } finally {
        if (original !== undefined) Object.defineProperty(process.versions, "node", original)
        await rm(cwd, { recursive: true, force: true })
      }
    },
  )

  it("refuses an unsupported native platform before claiming a directory or starting work", async () => {
    const cwd = await directory()
    const output = capture()
    const eligible = vi.spyOn(nativePlatform, "isSupportedNativePlatform").mockReturnValue(false)
    try {
      const exitCode = await runTryImplementation([], context(output, cwd), refusingDocker())

      expect(exitCode).toBe(3)
      expect(JSON.parse(output.stdout)).toMatchObject({
        failure_code: "NATIVE_PLATFORM_UNSUPPORTED",
      })
      expect(eligible).toHaveBeenCalledWith(process.platform)
      expect(await readdir(cwd)).toEqual([])
    } finally {
      eligible.mockRestore()
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it.each(["--json", "--human"] as const)(
    "names a Node.js that loads libnode next to itself before claiming a directory (%s)",
    async (format) => {
      const cwd = await directory()
      const output = capture()
      const node = join(cwd, "..", `${cwd.split("/").at(-1)}-node`)
      await writeFile(node, machOExecutable(HOMEBREW_NODE_COMMANDS), { mode: 0o755 })
      const original = Object.getOwnPropertyDescriptor(process, "execPath")
      try {
        Object.defineProperty(process, "execPath", { value: node, configurable: true })
        const exitCode = await runTryImplementation(
          ["--backend", "native", format],
          context(output, cwd),
          refusingDocker(),
        )

        expect(exitCode).toBe(3)
        const remediation = `This Node.js (${node}) loads @rpath/libnode.147.dylib from a path relative to its own location, as Homebrew's node does. Native execution runs a private copy of the Node.js executable, so that the bytes that run are the bytes goppi checked, and that copy cannot load the library. Run goppi with a self-contained Node.js 24.x or 26.x (26.15.1 or later) binary from nodejs.org, nvm or fnm.`
        if (format === "--json") {
          expect(JSON.parse(output.stdout)).toMatchObject({
            schema: "goppi.try_result.v1",
            status: "refused",
            exit_code: 3,
            failure_code: "NODE_EXECUTABLE_LOCATION_DEPENDENT",
            remediation: expect.stringContaining(remediation),
            commands: [],
          })
        } else {
          expect(output.stdout).toContain(
            "goppi try: refused (NODE_EXECUTABLE_LOCATION_DEPENDENT)\nRemediation: ",
          )
          expect(output.stdout).toContain(remediation)
        }
        expect(await readdir(cwd)).toEqual([])
      } finally {
        if (original !== undefined) Object.defineProperty(process, "execPath", original)
        await rm(node, { force: true })
      }
    },
  )

  it("proceeds past linkage check when process.execPath cannot be read", async () => {
    const cwd = await directory()
    await mkdir(join(cwd, "goppi-try"))
    await writeFile(join(cwd, "goppi-try", "notes.txt"), "mine\n")
    const output = capture()
    const node = join(cwd, "..", `${cwd.split("/").at(-1)}-unreadable-node`)
    await writeFile(node, machOExecutable(HOMEBREW_NODE_COMMANDS), { mode: 0o755 })
    await chmod(node, 0o111)
    const original = Object.getOwnPropertyDescriptor(process, "execPath")
    try {
      if (process.geteuid?.() !== 0) {
        Object.defineProperty(process, "execPath", { value: node, configurable: true })
        const exitCode = await runTryImplementation(
          ["--backend", "native", "--json"],
          context(output, cwd),
          refusingDocker(),
        )
        expect(exitCode).toBe(3)
        expect(JSON.parse(output.stdout)).toMatchObject({
          status: "refused",
          failure_code: "TRY_DIRECTORY_NOT_OWNED",
        })
      }
    } finally {
      if (original !== undefined) Object.defineProperty(process, "execPath", original)
      await chmod(node, 0o600).catch(() => {})
      await rm(node, { force: true })
    }
  })

  it.each([
    ["EIO", "check that file and the disk it is on"],
    ["UNKNOWN", "check that file and the disk it is on"],
    [
      "EMFILE",
      "too many files are open, so close files other programs hold open or raise the limit (ulimit -n)",
    ],
    [
      "ENFILE",
      "too many files are open, so close files other programs hold open or raise the limit (ulimit -n)",
    ],
  ])(
    "names the Node.js executable and the error code when reading it fails with %s",
    async (code, advice) => {
      const cwd = await directory()
      const output = capture()
      const node = join(cwd, "..", `${cwd.split("/").at(-1)}-failing-node`)
      await writeFile(node, machOExecutable(HOMEBREW_NODE_COMMANDS), { mode: 0o755 })
      const target = await realpath(node)
      vi.mocked(openNonBlockingNoFollow).mockImplementation(async (path) => {
        if (path === target)
          throw Object.assign(new Error(`${code}: injected`), { code, syscall: "open" })
        return realOpenNonBlockingNoFollow(path)
      })
      const original = Object.getOwnPropertyDescriptor(process, "execPath")
      try {
        Object.defineProperty(process, "execPath", { value: node, configurable: true })
        const exitCode = await runTryImplementation(
          ["--backend", "native", "--json"],
          context(output, cwd),
          refusingDocker(),
        )
        expect(exitCode).toBe(3)
        const result = JSON.parse(output.stdout)
        expect(result).toMatchObject({ status: "refused", failure_code: code, commands: [] })
        expect(result.remediation).toContain(
          `goppi try could not read the Node.js executable that runs it (${node}) to check which libraries it loads: ${code}; ${advice}`,
        )
        expect(result.remediation).not.toContain("--dir")
        expect(output.stdout).not.toContain("injected")
        expect(await readdir(cwd)).toEqual([])
      } finally {
        if (original !== undefined) Object.defineProperty(process, "execPath", original)
        vi.mocked(openNonBlockingNoFollow).mockImplementation(realOpenNonBlockingNoFollow)
        await rm(node, { force: true })
      }
    },
  )

  it("leaves the Docker backend, which runs no host Node.js copy, to its own preflight", async () => {
    const cwd = await directory()
    const output = capture()
    const node = join(cwd, "..", `${cwd.split("/").at(-1)}-node`)
    await writeFile(node, machOExecutable(HOMEBREW_NODE_COMMANDS), { mode: 0o755 })
    const original = Object.getOwnPropertyDescriptor(process, "execPath")
    try {
      Object.defineProperty(process, "execPath", { value: node, configurable: true })
      await expect(
        runTryImplementation(["--backend", "docker"], context(output, cwd), refusingDocker()),
      ).rejects.toThrow("a usage error must not reach Docker")
    } finally {
      if (original !== undefined) Object.defineProperty(process, "execPath", original)
      await rm(node, { force: true })
    }
  })

  it("defaults to the better scenario in ./goppi-try under run try-1, printing JSON", () => {
    expect(parseTryArguments([])).toEqual({
      backend: "native",
      directory: "goppi-try",
      scenario: "better",
      alias: "try-1",
      format: "json",
    })
    expect(
      parseTryArguments(["--dir", "demo", "--scenario", "worse", "--run", "demo-2", "--human"]),
    ).toEqual({
      backend: "native",
      directory: "demo",
      scenario: "worse",
      alias: "demo-2",
      format: "human",
    })
  })

  it.each([
    [["--json", "--human"]],
    [["--json-envelope"]],
    [["--dir"]],
    [["--dir", "--human"]],
    [["--dir", "a", "--dir", "b"]],
    [["--scenario", "policy-worse"]],
    [["--run", "../escape"]],
    [["--dir", ""]],
    [["--approve"]],
    [["demo"]],
  ])("refuses %j as a usage error, writing nothing", async (argv) => {
    const cwd = await directory()
    const output = capture()

    const exitCode = await runTry(argv, context(output, cwd), refusingDocker())

    expect(exitCode).toBe(3)
    expect(output.stdout).toBe("")
    expect(JSON.parse(output.stderr)).toEqual({
      schema: "goppi.cli_error.v2",
      error: {
        code: "CLI_USAGE_INVALID",
        remediation: "Run goppi try --help and check the required options.",
      },
    })
    expect(await readdir(cwd)).toEqual([])
  })

  it("prints its usage for --help and is listed in the root usage", async () => {
    const cwd = await directory()
    const output = capture()

    expect(await runTry(["--help"], context(output, cwd), refusingDocker())).toBe(0)
    expect(output.stdout).toMatch(/^goppi try \[--dir <path>\] \[--scenario /u)
    expect(output.stdout).toContain("not a human leakage review")
    expect(await readdir(cwd)).toEqual([])

    const root = capture()
    await runCli([], { ...context(root, cwd), platform: process.platform, nodeVersion: "24.20.0" })
    expect(root.stdout).toMatch(/^ {2}try$/mu)
    expect(root.stdout).toContain("First run: goppi try --human")
    expect(root.stdout).toContain(`Native evaluation requires ${SUPPORTED_NODE_TEXT} on macOS`)
    expect(root.stdout).toContain("Native Windows is unsupported")
    expect(root.stdout).toContain("WSL2 compatibility is unverified")
  })
})

describe("goppi try: the directory it may write", { timeout: 30_000 }, () => {
  it("refuses a directory somebody else filled, and leaves it as it was", async () => {
    const cwd = await directory()
    await mkdir(join(cwd, "goppi-try"))
    await writeFile(join(cwd, "goppi-try", "notes.txt"), "mine\n")
    const output = capture()

    const exitCode = await runTry(["--human"], context(output, cwd), preparedDocker(cwd))

    expect(exitCode).toBe(3)
    expect(output.stdout).toMatch(/^goppi try: refused \(TRY_DIRECTORY_NOT_OWNED\)\n/u)
    expect(output.stdout).toContain("Nothing was written.")
    expect(await readdir(join(cwd, "goppi-try"))).toEqual(["notes.txt"])
  })

  it("refuses an existing goppi project, including the current directory", async () => {
    const cwd = await directory()
    await mkdir(join(cwd, ".goppi"))
    const output = capture()

    expect(await runTry(["--dir", ".", "--json"], context(output, cwd), preparedDocker(cwd))).toBe(
      3,
    )
    expect(JSON.parse(output.stdout)).toMatchObject({
      schema: "goppi.try_result.v1",
      status: "refused",
      failure_code: "TRY_DIRECTORY_NOT_OWNED",
      commands: [],
    })
    expect(await readdir(cwd)).toEqual([".goppi"])
    expect(await readdir(join(cwd, ".goppi"))).toEqual([])
  })

  it("does not write inside a .goppi directory even where the path does not exist yet", async () => {
    const cwd = await directory()
    const output = capture()

    const exitCode = await runTry(
      ["--dir", ".goppi/try", "--json"],
      context(output, cwd),
      preparedDocker(cwd),
    )

    expect(exitCode).toBe(3)
    expect(JSON.parse(output.stdout)).toMatchObject({ failure_code: "TRY_DIRECTORY_NOT_OWNED" })
    expect(await readdir(cwd)).toEqual([])
  })

  it.each([".GOPPI/try", ".Goppi/nested/try"])(
    "refuses %s in a project holding .goppi, whatever the letter case",
    async (dir) => {
      const cwd = await directory()
      await mkdir(join(cwd, ".goppi"))
      const output = capture()

      expect(
        await runTry(["--dir", dir, "--json"], context(output, cwd), preparedDocker(cwd)),
      ).toBe(3)
      expect(JSON.parse(output.stdout)).toMatchObject({ failure_code: "TRY_DIRECTORY_NOT_OWNED" })
      expect(await readdir(join(cwd, ".goppi"))).toEqual([])
    },
  )

  it("refuses a path that reaches .goppi through a symbolic link", async () => {
    const cwd = await directory()
    await mkdir(join(cwd, ".goppi"))
    await symlink(join(cwd, ".goppi"), join(cwd, "project-state"))
    const output = capture()

    const exitCode = await runTry(
      ["--dir", "project-state/try", "--json"],
      context(output, cwd),
      preparedDocker(cwd),
    )

    expect(exitCode).toBe(3)
    expect(["TRY_DIRECTORY_NOT_OWNED", "PATH_SYMLINK_REJECTED"]).toContain(
      JSON.parse(output.stdout).failure_code,
    )
    expect(await readdir(join(cwd, ".goppi"))).toEqual([])
  })

  it("reports an unreadable directory as a refusal, not a crash", async () => {
    const cwd = await directory()
    const locked = join(cwd, "locked")
    await mkdir(locked)
    await writeFile(join(locked, "x"), "")
    await chmod(locked, 0o000)
    const output = capture()

    try {
      const exitCode = await runTry(
        ["--dir", "locked/try", "--json"],
        context(output, cwd),
        preparedDocker(cwd),
      )

      expect(exitCode).toBe(3)
      expect(JSON.parse(output.stdout)).toMatchObject({
        status: "refused",
        failure_code: "EACCES",
        remediation: expect.stringContaining("Nothing was written."),
      })
    } finally {
      await chmod(locked, 0o700)
    }
  })

  it("refuses a symbolic link and writes nothing through it", async () => {
    const cwd = await directory()
    const elsewhere = await directory()
    await symlink(elsewhere, join(cwd, "goppi-try"))
    const output = capture()

    expect(await runTry(["--json"], context(output, cwd), preparedDocker(cwd))).toBe(3)
    expect(JSON.parse(output.stdout)).toMatchObject({ failure_code: "PATH_SYMLINK_REJECTED" })
    expect(await readdir(elsewhere)).toEqual([])
  })

  it("refuses a path that is a file", async () => {
    const cwd = await directory()
    await writeFile(join(cwd, "goppi-try"), "not a directory\n")
    const output = capture()

    expect(await runTry(["--json"], context(output, cwd), preparedDocker(cwd))).toBe(3)
    expect(JSON.parse(output.stdout)).toMatchObject({ failure_code: "PATH_INVALID" })
    expect(await readFile(join(cwd, "goppi-try"), "utf8")).toBe("not a directory\n")
  })

  it("accepts an empty directory and claims it before running anything", async () => {
    const cwd = await directory()
    await mkdir(join(cwd, "empty"))
    const run = recordingService()
    const output = capture()

    const exitCode = await runTry(
      ["--dir", "empty", "--json"],
      context(output, cwd),
      preparedDocker(cwd, run),
    )

    expect(exitCode).toBe(0)
    expect(JSON.parse(await readFile(join(cwd, "empty", TRY_MARKER), "utf8"))).toEqual({
      schema: "goppi.try_directory.v1",
      scenario: "better",
    })
    expect((await lstat(join(cwd, "empty", TRY_MARKER))).mode & 0o077).toBe(0)

    const replay = capture()
    expect(
      await runTry(
        ["--dir", "empty", "--json"],
        context(replay, cwd),
        preparedDocker(cwd, recordingService()),
      ),
    ).toBe(0)
    expect(JSON.parse(replay.stdout)).toMatchObject({ status: "success" })
  })

  it("refuses its own directory for a different scenario before doing any work", async () => {
    const cwd = await directory()
    await completedTry(cwd, preparedDocker(cwd, recordingService()))
    const second = recordingService()
    const output = capture()

    const exitCode = await runTry(
      ["--scenario", "worse", "--json"],
      context(output, cwd),
      preparedDocker(cwd, second),
    )

    expect(exitCode).toBe(3)
    expect(JSON.parse(output.stdout)).toMatchObject({ failure_code: "SCENARIO_CONFLICT" })
    expect(second.requests).toEqual([])
  })
})

describe("goppi try: Docker prerequisite", () => {
  it("refuses a missing Docker CLI before creating the directory", async () => {
    const cwd = await directory()
    const output = capture()

    const exitCode = await runTry(
      ["--human"],
      context(output, cwd, { GOPPI_DOCKER_EXECUTABLE: join(cwd, "no-such-docker") }),
    )

    expect(exitCode).toBe(3)
    expect(output.stdout).toMatch(/^goppi try: refused \(DOCKER_EXECUTABLE_UNAVAILABLE\)\n/u)
    expect(output.stdout).toContain("GOPPI_DOCKER_EXECUTABLE")
    expect(await readdir(cwd)).toEqual([])
  })

  it("does not infer a missing image from a nonzero Docker inspection", async () => {
    const cwd = await directory()
    await writeFile(dockerFor(cwd), "#!/bin/sh\nexit 1\n")
    await chmod(dockerFor(cwd), 0o700)
    const output = capture()

    const exitCode = await runTry(["--json"], context(output, cwd))

    expect(exitCode).toBe(3)
    expect(JSON.parse(output.stdout)).toEqual({
      schema: "goppi.try_result.v1",
      status: "refused",
      exit_code: 3,
      backend: "docker",
      directory: "goppi-try",
      scenario: "better",
      run_alias: "try-1",
      failure_code: "DOCKER_IMAGE_INSPECTION_FAILED",
      remediation: expect.stringContaining("docker info"),
      commands: [],
      human_review: "required",
      merge_authorized: false,
      revert_authorized: false,
    })
    expect(JSON.parse(output.stdout).remediation).toContain(
      "If Docker is responsive and a pinned digest is absent locally",
    )
    expect(JSON.parse(output.stdout).remediation).toContain(`docker pull ${LOCAL_EXAMPLE_IMAGE}`)
    expect(await readdir(cwd)).toEqual([])
  })
})

describe("goppi try: the run", { timeout: 30_000 }, () => {
  it("runs the example's commands in order with no credential and a minimal environment", async () => {
    const cwd = await directory()
    const run = recordingService()
    const output = capture()
    const host = {
      HOME: "/home/operator",
      PATH: process.env["PATH"],
      TMPDIR: tmpdir(),
      EXAMPLE_PROVIDER_API_KEY: "provider-secret",
      OPENAI_API_KEY: "openai-secret",
      CI: "true",
    }

    const exitCode = await runTry(["--json"], context(output, cwd, host), fakeDocker(cwd, run))

    expect(exitCode).toBe(0)
    expect(run.requests.map((request) => [request.command, ...request.args])).toEqual([
      ["init", "--target", "harness"],
      ["init", "example", "--scenario", "better"],
      ["evalset", "draft", "--spec", AUTHORING],
      ["evalset", "approve", "--draft", "synthetic-local-better-v1", "--spec", APPROVAL],
      ["propose", "import", "--spec", ".goppi/examples/local/better/proposal-import.json"],
      [
        "config",
        "docker-plan",
        "seal",
        "--spec",
        ".goppi/examples/local/better/comparison-docker-plan-authoring.json",
      ],
      [
        "cycle",
        "--docker-plan",
        "synthetic-local-better-proposal-v1-comparison-docker-plan",
        "--run",
        "try-1",
      ],
      ["report", "--run", "try-1"],
    ])
    for (const request of run.requests) {
      expect(request.system.env).toEqual({
        HOME: "/home/operator",
        PATH: process.env["PATH"],
        TMPDIR: tmpdir(),
        GOPPI_DOCKER_EXECUTABLE: dockerFor(cwd),
      })
    }
    expect(run.options).toHaveLength(1)
    expect(run.options[0]?.dockerExecutable).toBe(dockerFor(cwd))
    expect(run.options[0]?.cancellation?.controller).toBeInstanceOf(AbortController)

    const result = JSON.parse(output.stdout)
    const approvedDraftDigest = await resolveLocalReference(
      await realpath(join(cwd, "goppi-try")),
      "draft",
      "synthetic-local-better-v1",
    )
    expect(result).toMatchObject({
      schema: "goppi.try_result.v1",
      status: "success",
      exit_code: 0,
      backend: "docker",
      directory: "goppi-try",
      scenario: "better",
      run_alias: "try-1",
      approved_evalset: {
        alias: "synthetic-local-better-v1",
        draft_digest: approvedDraftDigest,
      },
      model_contacted: false,
      approval: {
        reviewer_id: "goppi-try-synthetic-example",
        decided_at: "2026-09-10T02:00:00Z",
        filled_by: "goppi try",
        human_leakage_review: false,
      },
      report: {
        schema: "goppi.command_result.v1",
        command: "report",
        status: "success",
        data: { classification: "improvement_observed", observed_change: "better" },
      },
      next_commands: [
        "goppi report --run try-1 --human",
        "goppi gate --run try-1 --human",
        "goppi run show --run try-1 --human",
      ],
      human_review: "required",
      merge_authorized: false,
      revert_authorized: false,
    })
    expect(result.commands).toHaveLength(8)
    expect(output.stdout.split("\n").filter((line) => line.length > 0)).toHaveLength(1)
    run.options[0]?.onProgress?.({ phase: "stage_started", stage: "same_batch", run_id: "run-1" })
    expect(output.stderr).toBe("")
  })

  it("keeps standard output one JSON line and shows the steps on a terminal's standard error", async () => {
    const cwd = await directory()
    const output = capture()
    const recording = recordingService()

    const exitCode = await runTry(
      ["--json"],
      { ...context(output, cwd), stderrIsTTY: true },
      preparedDocker(cwd, recording),
    )

    expect(exitCode).toBe(0)
    recording.options[0]?.onProgress?.({
      phase: "stage_started",
      stage: "same_batch",
      run_id: "run-1",
    })
    expect(output.stdout.trimEnd().split("\n")).toHaveLength(1)
    expect(JSON.parse(output.stdout)).toMatchObject({ status: "success" })
    expect(output.stderr.split("\n").filter((line) => /^\[\d\/8\]/u.test(line))).toHaveLength(7)
    expect(output.stderr).toContain("goppi cycle: same-batch stage started (run run-1)")
  })

  it.each([
    ["source", "/source runtime/node", "/source checkout/dist/cli.mjs"],
    [
      "installed",
      "/installed runtime/node",
      "/consumer project/node_modules/@ntts9990/goppi/dist/cli.mjs",
    ],
  ])(
    "gives an agent executable JSON follow-ups for a %s entry",
    async (_label, executable, entry) => {
      const cwd = await directory()
      const output = capture()
      const documentation = `${entry.slice(0, -"dist/cli.mjs".length)}docs/QUICKSTART.md`

      expect(
        await runTry(
          ["--json"],
          { ...context(output, cwd), invocation: { executable, entry, documentation } },
          preparedDocker(cwd, recordingService()),
        ),
      ).toBe(0)

      const project = await realpath(join(cwd, "goppi-try"))
      const result = JSON.parse(output.stdout)
      expect(result.next_command_working_directory).toBe(project)
      expect(result.next_commands).toEqual([
        `'${executable}' '${entry}' report --run try-1 --human`,
        `'${executable}' '${entry}' gate --run try-1 --human`,
        `'${executable}' '${entry}' run show --run try-1 --human`,
      ])
      expect(result.documentation).toBe(documentation)
    },
  )

  it("prints progress on stderr and a compact review receipt on stdout", async () => {
    const cwd = await directory()
    const run = recordingService()
    const output = capture()
    const invocation = {
      executable: "/runtime with space/node",
      entry: "/checkout with space/dist/cli.mjs",
      documentation: "/checkout with space/docs/QUICKSTART.md",
    }

    const exitCode = await runTry(
      ["--human"],
      { ...context(output, cwd), invocation } as Parameters<typeof runTry>[1],
      preparedDocker(cwd, run),
    )

    expect(exitCode).toBe(0)
    const project = await realpath(join(cwd, "goppi-try"))
    const approvedDraftDigest = await resolveLocalReference(
      project,
      "draft",
      "synthetic-local-better-v1",
    )
    expect(output.stderr.trimEnd().split("\n")).toEqual([
      'goppi try: synthetic example "better" in goppi-try (Docker; no model call, no credential)',
      "[1/8] init project",
      "[2/8] generate synthetic example (scenario better)",
      "[3/8] draft evalset",
      "[4/8] approve evalset (filled by goppi try for this generated synthetic fixture; not a human leakage review)",
      "[5/8] import proposal and seal local plan",
      "[6/8] run cycle (runner up to 72 / verifier up to 72 in Docker; result alias try-1, completed runs are replayed)",
      "[7/8] report",
    ])
    expect(output.stdout.trimEnd().split("\n")).toEqual([
      "Result: classification improvement_observed; observed change better; 36 paired / 0 missing (synthetic example, not model or harness evidence)",
      "Authority: human_review required; merge authorized false; revert authorized false",
      `Approval: filled by goppi try (reviewer_id ${TRY_APPROVAL.reviewer_id}, decided_at ${TRY_APPROVAL.decided_at}) for a generated synthetic fixture. It is not a human leakage review; real evaluation sets require a human approval.`,
      `Approved synthetic evalset: alias synthetic-local-better-v1; draft digest ${approvedDraftDigest} (digest identifies the approved draft; alias is a convenience reference).`,
      "",
      `Next, from inside ${project}:`,
      `  cd ${project}`,
      "  '/runtime with space/node' '/checkout with space/dist/cli.mjs' report --run try-1 --human",
      "  '/runtime with space/node' '/checkout with space/dist/cli.mjs' gate --run try-1 --human",
      "  '/runtime with space/node' '/checkout with space/dist/cli.mjs' run show --run try-1 --human",
      "Gate exit codes: 0 screened/confirmed; 2 indeterminate/incomplete; 3 rejected; 4 improvement_observed (not confirmed).",
      "Documentation: '/checkout with space/docs/QUICKSTART.md'",
    ])
    expect(output.stdout).not.toMatch(/\b(?:PASS|FAIL|HOLD|improved|improvement)\b/u)
  })

  it("shows cycle stage progress in human mode even without a terminal", async () => {
    const cwd = await directory()
    const output = capture()
    const recording = recordingService()
    const createService = (options: SyntheticExampleServiceOptions) => {
      const service = recording.createService(options)
      const report = options.onProgress
      return async (request: Parameters<typeof service>[0]) => {
        if (request.command === "cycle") {
          report?.({ phase: "stage_started", stage: "same_batch", run_id: "try-1" })
          report?.({ phase: "stage_completed", stage: "same_batch", run_id: "try-1" })
        }
        return service(request)
      }
    }

    expect(
      await runTry(["--human"], context(output, cwd), preparedDocker(cwd, { createService })),
    ).toBe(0)
    expect(output.stderr).toContain("goppi cycle: same-batch stage started (run try-1)")
    expect(output.stderr).toContain("goppi cycle: same-batch stage completed (run try-1)")
    expect(output.stdout).toContain("Result: classification improvement_observed")
    expect(output.stdout).toContain("Documentation: docs/QUICKSTART.en.md")
  })

  it("does not invent classification or counts when the stored report view is malformed", async () => {
    const cwd = await directory()
    const malformed = runView("report", {
      accounting: { paired: "forged", missing: 999 },
      markdown: "# canned report\n",
    })
    const output = capture()

    expect(
      await runTry(
        ["--human"],
        context(output, cwd),
        preparedDocker(cwd, recordingService({ report: malformed })),
      ),
    ).toBe(3)
    expect(output.stdout).not.toContain("# canned report")
    expect(output.stdout).not.toContain("Result:")
    expect(output.stdout).not.toContain("999")
    expect(output.stdout).not.toContain("improvement_observed")
    expect(output.stdout).toMatch(
      /^goppi try: refused \(LOCAL_RUN_VIEW_UNREADABLE\) at `goppi report --run try-1 --json`\nRemediation: The local run view cannot be read: accounting\.paired: /u,
    )
    expect(output.stdout).toContain(
      ". Keep the stored run and report this as a goppi defect, with the cause above. A new run can fail in the same way and can cost money. Running the same goppi try again stops in the same way. The directory and the stored run are kept.\n",
    )
  })

  it.each([
    ["cycle", { schema: "goppi.local_run_view.v7" }, [], "LOCAL_RUN_VIEW_UNREADABLE"],
    ["report", {}, ["schema"], "LOCAL_RUN_VIEW_UNREADABLE"],
    [
      "report",
      { classification: "rejected", quality_exit_code: 4 },
      [],
      "LOCAL_RUN_VIEW_UNREADABLE",
    ],
    [
      "report",
      {},
      ["schema", "quality_exit_code", "command_completed"],
      "SYNTHETIC_EXAMPLE_OUTPUT_INVALID",
    ],
  ] as const)("refuses a %s whose view has %j and lost %j", async (command, change, lost, code) => {
    const cwd = await directory()
    const output = capture()
    const outcome = runView(command, change)
    const data = Object.fromEntries(
      Object.entries(outcome.data as object).filter(
        ([key]) => !(lost as readonly string[]).includes(key),
      ),
    )
    const dependencies = preparedDocker(cwd, recordingService({ [command]: { ...outcome, data } }))

    expect(await runTry(["--json"], context(output, cwd), dependencies)).toBe(3)
    expect(JSON.parse(output.stdout)).toMatchObject({
      status: "refused",
      exit_code: 3,
      failure_code: code,
    })
    expect(output.stdout).not.toMatch(/"classification"|improvement_observed|"report":/u)
  })

  it("says that the run view was left out when a cycle that measured nothing lost it", async () => {
    const cwd = await directory()
    const output = capture()
    const message =
      "No finished stage of this comparison has a case with an outcome on both sides. The run view is left out because it cannot be read: schema: a later name."
    const cycle = refused("RUN_MEASURED_NOTHING", "Use a new run alias.")
    const data = { ...(cycle.data as object), message }

    expect(
      await runTry(
        ["--human"],
        context(output, cwd),
        preparedDocker(cwd, recordingService({ cycle: { ...cycle, data } })),
      ),
    ).toBe(3)
    expect(output.stdout).toContain("goppi try: refused (RUN_MEASURED_NOTHING) at `goppi cycle ")
    expect(output.stdout).toContain(
      `\nRemediation: ${message} goppi try counts the example as not finished. To run it again, use a new alias: `,
    )
  })

  it("does not advise a new run after a signal when the finished cycle cannot be read", async () => {
    const cwd = await directory()
    const source = new EventEmitter()
    const output = capture()
    const run = recordingService(
      { cycle: runView("cycle", { schema: "goppi.local_run_view.v7" }) },
      (request) => {
        if (request.command === "cycle") source.emit("SIGINT")
      },
    )

    expect(
      await runTry(
        ["--json"],
        { ...context(output, cwd), signalSource: source },
        preparedDocker(cwd, run),
      ),
    ).toBe(130)
    const { failure_code, remediation } = JSON.parse(output.stdout)
    expect(failure_code).toBe("LOCAL_RUN_VIEW_UNREADABLE")
    expect(remediation).toMatch(
      /Running the same goppi try again stops in the same way\. The directory and the stored run are kept\.$/u,
    )
    expect(remediation).not.toContain("new alias")
  })

  it.each([
    [
      "source checkout",
      "/source runtime/node",
      "/source checkout/dist/cli.mjs",
      "/source checkout/docs/QUICKSTART.md",
    ],
    [
      "installed package entry behind its bin link",
      "/installed runtime/node",
      "/consumer project/node_modules/@ntts9990/goppi/dist/cli.mjs",
      "/consumer project/node_modules/@ntts9990/goppi/docs/QUICKSTART.md",
    ],
  ])(
    "quotes copyable follow-up paths for a %s",
    async (_label, executable, entry, documentation) => {
      const cwd = await directory()
      const target = join(cwd, "custom agent project")
      const output = capture()

      expect(
        await runTry(
          ["--dir", target, "--human"],
          {
            ...context(output, cwd),
            invocation: { executable, entry, documentation },
          },
          preparedDocker(cwd, recordingService()),
        ),
      ).toBe(0)
      const project = await realpath(target)
      expect(output.stdout).toContain(`  cd '${project}'\n`)
      expect(output.stdout).toContain(`  '${executable}' '${entry}' report --run try-1 --human\n`)
      expect(output.stdout).toContain(`  '${executable}' '${entry}' gate --run try-1 --human\n`)
      expect(output.stdout).toContain(`  '${executable}' '${entry}' run show --run try-1 --human\n`)
      expect(output.stdout).toContain(`Documentation: '${documentation}'\n`)
    },
  )

  it("fills the approval once, mechanically, and leaves it byte-identical on a replay", async () => {
    const cwd = await directory()
    const project = join(cwd, "goppi-try")
    const dependencies = preparedDocker(cwd, recordingService())

    const first = capture()
    expect(await runTry(["--json"], context(first, cwd), dependencies)).toBe(0)
    const approval = await readFile(join(project, APPROVAL), "utf8")
    expect(JSON.parse(approval)).toMatchObject({
      reviewer_id: TRY_APPROVAL.reviewer_id,
      decided_at: TRY_APPROVAL.decided_at,
      leakage_checklist: {
        no_solution_diffs: true,
        no_hidden_verifier_in_authoring: true,
        split_fixed_before_candidate_results: true,
        private_confirm_separated: true,
      },
    })
    const approvalStats = await lstat(join(project, APPROVAL))

    const replay = capture()
    expect(await runTry(["--json"], context(replay, cwd), dependencies)).toBe(0)
    expect(await readFile(join(project, APPROVAL), "utf8")).toBe(approval)
    expect((await lstat(join(project, APPROVAL))).mtimeMs).toBe(approvalStats.mtimeMs)
    expect(JSON.parse(replay.stdout)).toMatchObject({
      status: "success",
      approved_evalset: JSON.parse(first.stdout).approved_evalset,
    })
  })

  it.each([
    { label: "wrong draft schema", step: "draft", change: { schema: "wrong" } },
    { label: "wrong draft action", step: "draft", change: { action: "wrong" } },
    { label: "invalid draft alias", step: "draft", change: { alias: "bad alias" } },
    { label: "invalid draft digest", step: "draft", change: { draft_digest: "not-a-digest" } },
    { label: "wrong approval schema", step: "approve", change: { schema: "wrong" } },
    { label: "wrong approval action", step: "approve", change: { action: "wrong" } },
    { label: "rejected approval", step: "approve", change: { decision: "rejected" } },
    { label: "mismatched approval alias", step: "approve", change: { alias: "another-draft" } },
    {
      label: "mismatched approval digest",
      step: "approve",
      change: { draft_digest: `sha256:${"f".repeat(64)}` },
    },
  ])("refuses $label without showing an approved identity", async ({ step, change }) => {
    const cwd = await directory()
    const output = capture()
    const recording = recordingService(
      {},
      () => {},
      (request, outcome) => {
        if (request.command !== "evalset" || request.args[0] !== step) return outcome
        return {
          ...outcome,
          data: { ...(outcome.data as Record<string, unknown>), ...change } as typeof outcome.data,
        }
      },
    )

    const exit = await runTry(["--json"], context(output, cwd), preparedDocker(cwd, recording))
    expect(exit).toBe(3)
    const result = JSON.parse(output.stdout)
    expect(result).toMatchObject({
      status: "refused",
      failure_code: "SYNTHETIC_EXAMPLE_OUTPUT_INVALID",
    })
    expect(result.approved_evalset).toBeUndefined()
    expect(recording.requests.some((request) => request.command === "cycle")).toBe(false)
  })

  it("does not approve an evalset that is not the generated example's", async () => {
    const cwd = await directory()
    const project = join(cwd, "goppi-try")
    // Interrupted at the cycle, so the approval template is still unfilled on the next run.
    const interrupted = recordingService({ cycle: refused("DOCKER_TRANSPORT_FAILED") })
    expect(
      await runTry(["--json"], context(capture(), cwd), preparedDocker(cwd, interrupted)),
    ).toBe(3)
    await writeFile(
      join(project, APPROVAL),
      templateApproval(await readFile(join(project, APPROVAL), "utf8")),
    )
    const approval = await readFile(join(project, APPROVAL), "utf8")
    const authoring = JSON.parse(await readFile(join(project, AUTHORING), "utf8"))
    authoring.cases[0].verifier_body = JSON.stringify({ expected_answer: 0 })
    await writeFile(join(project, AUTHORING), JSON.stringify(authoring), { mode: 0o600 })
    const second = recordingService()
    const output = capture()

    const exitCode = await runTry(["--json"], context(output, cwd), preparedDocker(cwd, second))

    expect(exitCode).toBe(3)
    expect(JSON.parse(output.stdout)).toMatchObject({
      status: "refused",
      failure_code: "EXAMPLE_TEMPLATE_CHANGED",
      remediation: expect.stringContaining("does not approve an edited evalset"),
    })
    expect(JSON.parse(output.stdout).approved_evalset).toBeUndefined()
    expect(await readFile(join(project, APPROVAL), "utf8")).toBe(approval)
    expect(second.requests.map((request) => request.command)).toEqual(["init", "init"])
  })

  it.each([
    ["docker-plan-authoring.json", "json"],
    ["proposal-import.json", "json"],
    ["evidence/synthetic-hypothesis.json", "json"],
    ["harness/tools/task-runner.mjs", "text"],
  ] as const)(
    "does not seal and report an edited %s as the synthetic example",
    async (file, kind) => {
      const cwd = await directory()
      const project = join(cwd, "goppi-try")
      await completedTry(cwd, preparedDocker(cwd, recordingService()))
      const path = file.startsWith("harness/")
        ? join(project, file)
        : join(project, ".goppi/examples/local/better", file)
      if (kind === "text") {
        await writeFile(path, `${await readFile(path, "utf8")}// edited\n`)
      } else {
        const value = JSON.parse(await readFile(path, "utf8"))
        value.edited = true
        await writeFile(path, JSON.stringify(value))
      }
      const replay = recordingService()
      const output = capture()

      const exitCode = await runTry(["--json"], context(output, cwd), preparedDocker(cwd, replay))

      expect(exitCode).toBe(3)
      expect(JSON.parse(output.stdout)).toMatchObject({ failure_code: "EXAMPLE_TEMPLATE_CHANGED" })
      expect(replay.requests.map((request) => request.command)).toEqual(["init", "init"])
    },
  )

  it("resumes its own directory after an interruption between the claim and the cycle", async () => {
    const cwd = await directory()
    const interrupted = recordingService({ cycle: refused("LOCAL_EXECUTION_CANCELLED") })
    const first = capture()
    expect(await runTry(["--human"], context(first, cwd), preparedDocker(cwd, interrupted))).toBe(3)
    expect(first.stdout).toContain("the directory is kept and recognised as goppi try's own")
    const resumed = recordingService()

    const exitCode = await runTry(["--json"], context(capture(), cwd), preparedDocker(cwd, resumed))

    expect(exitCode).toBe(0)
    expect(resumed.requests.map((request) => request.command)).toContain("cycle")
  })

  it("reclaims a directory where a killed claim left only an empty marker", async () => {
    const cwd = await directory()
    const project = join(cwd, "goppi-try")
    await mkdir(project)
    await writeFile(join(project, TRY_MARKER), "", { mode: 0o600 })

    const exitCode = await runTry(
      ["--json"],
      context(capture(), cwd),
      preparedDocker(cwd, recordingService()),
    )

    expect(exitCode).toBe(0)
    expect(JSON.parse(await readFile(join(project, TRY_MARKER), "utf8"))).toEqual({
      schema: "goppi.try_directory.v1",
      scenario: "better",
    })
  })

  it("does not reclaim an empty marker that has other files beside it", async () => {
    const cwd = await directory()
    const project = join(cwd, "goppi-try")
    await mkdir(project)
    await writeFile(join(project, TRY_MARKER), "", { mode: 0o600 })
    await writeFile(join(project, "notes.txt"), "mine\n")
    const output = capture()

    expect(await runTry(["--json"], context(output, cwd), preparedDocker(cwd))).toBe(3)
    expect(JSON.parse(output.stdout)).toMatchObject({ failure_code: "TRY_DIRECTORY_NOT_OWNED" })
    expect((await readdir(project)).sort()).toEqual([TRY_MARKER, "notes.txt"])
  })

  it("reports a refused step with the command it ran and exits 3, not the step's own view", async () => {
    const cwd = await directory()
    const run = recordingService({ cycle: refused("DOCKER_TRANSPORT_FAILED") })
    const output = capture()

    const exitCode = await runTry(["--human"], context(output, cwd), preparedDocker(cwd, run))

    expect(exitCode).toBe(3)
    expect(output.stdout).toContain(
      "goppi try: refused (DOCKER_TRANSPORT_FAILED) at `goppi cycle --docker-plan synthetic-local-better-proposal-v1-comparison-docker-plan --run try-1 --json`",
    )
    expect(output.stdout).toContain("Remediation: Inspect the Docker daemon.")
    expect(output.stdout).not.toContain("[7/8]")
  })

  it.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const)(
    "cancels the cycle on %s through the CLI signal path and exits %i",
    async (signal, expected) => {
      const cwd = await directory()
      const source = new EventEmitter()
      let started: () => void = () => {}
      const cycleStarted = new Promise<void>((resolve) => {
        started = resolve
      })
      const createService = (options: SyntheticExampleServiceOptions) => {
        const cancellation = options.cancellation
        if (cancellation === undefined) throw new Error("try must wire cancellation")
        const real = examplePort(options)
        const port: LocalCommandPort = async (request) => {
          if (request.command !== "cycle") return real(request)
          started()
          await new Promise((resolve) =>
            cancellation.controller.signal.addEventListener("abort", resolve, { once: true }),
          )
          return refused("LOCAL_EXECUTION_CANCELLED", "retry the same run alias")
        }
        return createApplicationCommandService({
          executeLiveCommand: refuseLiveCommand,
          executeLocalCommand: withLocalExecutionSignalHandlers(
            port,
            cancellation.controller,
            source,
          ),
        })
      }
      const output = capture()

      const pending = runTry(
        ["--json"],
        { ...context(output, cwd), signalSource: source },
        preparedDocker(cwd, { createService }),
      )
      await cycleStarted
      source.emit(signal)

      expect(await pending).toBe(expected)
      const result = JSON.parse(output.stdout)
      expect(result).toMatchObject({
        status: "refused",
        exit_code: expected,
        failure_code: "LOCAL_EXECUTION_CANCELLED",
      })
      // Resuming keeps the cut-off attempts as missing, so a fresh alias comes first.
      expect(result.remediation).toContain(
        "For a clean result, start a fresh run under a new alias: goppi try --backend docker --dir goppi-try --run try-2.",
      )
      expect(result.remediation).toContain("the attempts the interruption cut off stay missing")
      expect(source.listenerCount("SIGINT")).toBe(0)
      expect(source.listenerCount("SIGTERM")).toBe(0)
    },
  )
})

describe("goppi try: what reaches the run", () => {
  it("passes only the names Docker needs", () => {
    expect(
      syntheticExampleEnvironment({
        HOME: "/home/operator",
        PATH: "/usr/bin",
        TMPDIR: "/tmp",
        GOPPI_DOCKER_EXECUTABLE: "/usr/local/bin/docker",
        EXAMPLE_PROVIDER_API_KEY: "secret",
        ANTHROPIC_API_KEY: "secret",
        DOCKER_HOST: "tcp://example.invalid:2375",
        CI: "true",
      }),
    ).toEqual({
      HOME: "/home/operator",
      PATH: "/usr/bin",
      TMPDIR: "/tmp",
      GOPPI_DOCKER_EXECUTABLE: "/usr/local/bin/docker",
    })
  })

  it("refuses every credential request", async () => {
    await expect(refuseSyntheticExampleCredential()).rejects.toMatchObject({
      code: "SYNTHETIC_EXAMPLE_CREDENTIAL_REFUSED",
    })
  })
})
