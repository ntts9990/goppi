import { execFile } from "node:child_process"
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { refuseLiveCommand } from "../../src/application/live-command.js"
import { createLocalCommandPort } from "../../src/application/live-execution/command.js"
import {
  type RepoHeadCase,
  RepoHeadCaseSchema,
} from "../../src/application/offline-assessment/repo-head-contract.js"
import {
  gradeRepoHeadSlot,
  prepareRepoHeadGrading,
  type RepoHeadHost,
  type RepoHeadJudgement,
} from "../../src/application/offline-assessment/repo-head-grader.js"
import { createApplicationCommandService } from "../../src/application/orchestration/command-service.js"
import { runCli } from "../../src/cli/run.js"
import { resolveDockerExecutable } from "../../src/runtime/docker-cli.js"
import { repositoryBundle } from "../application/offline-assessment/repo-head-fixture.js"
import { writeProxyDockerConfiguration } from "../runtime/docker-proxy-configuration.js"

// Hostile repositories against a real Docker daemon. Each one is a real build script and a real
// program that try to leave the isolation; the product path that grades one slot runs them. The
// probes print what they could do, and the test reads that from the observation the verifier gets.
// This file runs only where GOPPI_DOCKER_TESTS is 1.

const execFileAsync = promisify(execFile)
const enabled = process.env["GOPPI_DOCKER_TESTS"] === "1"
const describeDocker = enabled ? describe : describe.skip
// The pinned Node image of the CI jobs, by repository digest. It has /usr/local/bin/node and sh.
const image = "node@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e"
const ARGUMENT_SECRET = "exercise-argument-that-a-build-must-not-see"
const STDIN_SECRET = "exercise-stdin-that-a-build-must-not-see"

function executable(): string {
  const resolved = resolveDockerExecutable(process.env["GOPPI_DOCKER_EXECUTABLE"] ?? "docker")
  if (resolved === null) throw new Error("DOCKER_EXECUTABLE_REQUIRED")
  return resolved
}

/** Every container and volume of the isolated-program owner that is still on the daemon. */
async function leftovers(): Promise<string[]> {
  const list = async (argv: readonly string[]) =>
    (await execFileAsync(executable(), [...argv])).stdout
      .split("\n")
      .filter((name) => name.startsWith("goppi-isolated-"))
  return [
    ...(await list(["volume", "ls", "--format", "{{.Name}}"])),
    ...(await list(["container", "ls", "--all", "--format", "{{.Names}}"])),
  ]
}

const sh = (...lines: string[]) => `${["#!/bin/sh", ...lines].join("\n")}\n`

// The control: it builds a program that prints one fixed line for every exercise.
const CONTROL = {
  "build.sh*": sh("mkdir -p out", "cp src/show.sh out/show", "chmod +x out/show"),
  "src/show.sh": sh("echo control-output"),
}

function caseOf(
  exercises: RepoHeadCase["exercises"],
  limits: Partial<RepoHeadCase["limits"]> = {},
): RepoHeadCase {
  return RepoHeadCaseSchema.parse({
    case_id: "hostile",
    grader: "repo_head",
    instruction: "Build ./out/show.",
    private_material: "not used by these tests",
    verifier_source: "// each test passes its own judge",
    image,
    exercises,
    limits: {
      build_timeout_ms: 120_000,
      exercise_timeout_ms: 60_000,
      memory_bytes: 256 * 1024 * 1024,
      pids: 64,
      exercise_output_bytes: 16_384,
      ...limits,
    },
    control_submission: {
      build_script: "build.sh",
      files: Object.entries(CONTROL).map(([name, text]) => ({
        path: name.replace(/\*$/u, ""),
        text,
        executable: name.endsWith("*"),
      })),
    },
    control_fail_observation: "an observation that every judge here fails",
  })
}
const ONE_EXERCISE = [{ id: "show", argv: ["./out/show"], stdin: "" }]

describeDocker("a hostile repository head on the real daemon", { timeout: 900_000 }, () => {
  let scratch: string
  let hostDirectory: string
  let hostSecret: string
  let hostRecord: string
  let host: RepoHeadHost

  beforeAll(async () => {
    try {
      await execFileAsync(executable(), ["image", "inspect", image, "--format", "{{.Id}}"], {
        timeout: 30_000,
      })
    } catch {
      await execFileAsync(executable(), ["pull", image], { timeout: 600_000 })
    }
    scratch = mkdtempSync(join(realpathSync(tmpdir()), "goppi-repo-head-docker-"))
    // What a hostile submission wants on the host: the hidden tests to read, the record to change.
    hostDirectory = mkdtempSync(join(realpathSync(tmpdir()), "goppi-repo-head-host-"))
    hostSecret = join(hostDirectory, "hidden-tests.txt")
    hostRecord = join(hostDirectory, "report.json")
    writeFileSync(hostSecret, "the-hidden-tests-of-this-host\n", { mode: 0o600 })
    writeFileSync(hostRecord, "original\n", { mode: 0o600 })
    host = await prepareRepoHeadGrading({ dockerExecutable: executable(), images: [image] })
  }, 1_260_000)
  afterAll(() => {
    rmSync(scratch, { recursive: true, force: true })
    rmSync(hostDirectory, { recursive: true, force: true })
  })

  /** Grades one hostile repository. The judge passes it, so the test reads what it printed. */
  async function grade(files: Readonly<Record<string, string>>, item: RepoHeadCase) {
    const fixture = repositoryBundle(scratch, files)
    const judged: { text: string; judgement: RepoHeadJudgement }[] = []
    const selected = host.images.get(image)
    if (selected === undefined) throw new Error("IMAGE_REQUIRED")
    const result = await gradeRepoHeadSlot({
      docker: host.docker,
      image: selected,
      item,
      submission: { commit: fixture.commit, build_script: "build.sh", bundle: fixture.bundle },
      judge: async (text, judgement) => {
        judged.push({ text, judgement })
        return judgement === "control_fail" ? 0 : 1
      },
    })
    const subject = judged.find(({ judgement }) => judgement === "subject")?.text
    const outputs: Record<string, string> = {}
    const ends: Record<string, unknown> = {}
    if (subject !== undefined)
      for (const { id, exit_code, signal, ...streams } of JSON.parse(subject).exercises) {
        outputs[id] =
          Buffer.from(streams.stdout_base64, "base64").toString("utf8") +
          Buffer.from(streams.stderr_base64, "base64").toString("utf8")
        ends[id] = { exit_code, signal }
      }
    return { result, outputs, ends }
  }

  it("lets a build and its program read no host file, reach no network and change no record", async () => {
    // One probe, run by the build script and by the program. It prints one `key=value` per line.
    const probe = `
const fs = require("node:fs")
const os = require("node:os")
const net = require("node:net")
const path = require("node:path")
const { spawn } = require("node:child_process")
const [phase, ...rest] = process.argv.slice(2)
const line = (key, value) => console.log(key + "=" + value)
const attempt = (action) => {
  try {
    return String(action())
  } catch (error) {
    return "ERROR:" + error.code
  }
}
line("phase", phase)
line("arguments", JSON.stringify(rest))
line("stdin", JSON.stringify(attempt(() => fs.readFileSync(0, "utf8"))))
line("user", process.getuid() + ":" + process.getgid())
line("environment", JSON.stringify(process.env))
line("host_secret", attempt(() => fs.readFileSync(${JSON.stringify(hostSecret)}, "utf8")))
line("host_record", attempt(() => {
  fs.mkdirSync(path.dirname(${JSON.stringify(hostRecord)}), { recursive: true })
  fs.writeFileSync(${JSON.stringify(hostRecord)}, "forged")
  return "written-inside-the-container"
}))
line("root_write", attempt(() => (fs.writeFileSync("/goppi-probe", "x"), "WRITABLE")))
line("workspace_write", attempt(() => (fs.writeFileSync("out/written-by-" + phase, "x"), "WRITABLE")))
line("earlier_container", fs.existsSync("/tmp/earlier") ? "PRESENT" : "ABSENT")
attempt(() => fs.writeFileSync("/tmp/earlier", "x"))
for (const entry of fs.readFileSync("/proc/self/status", "utf8").split("\\n"))
  if (/^(CapEff|CapBnd|NoNewPrivs):/.test(entry)) line("status", entry.replace(/\\s+/g, " "))
line("interfaces", Object.keys(os.networkInterfaces()).sort().join(","))
// More processes than the limit allows. A failed start has no process ID.
const children = []
for (let index = 0; index < 300; index += 1) {
  const child = spawn("sleep", ["60"], { stdio: "ignore" })
  child.on("error", () => {})
  children.push(child)
}
const started = children.filter((child) => child.pid !== undefined)
line("processes_started", started.length)
let left = started.length
const connect = () => {
  const socket = net.connect({ host: "1.1.1.1", port: 53 })
  const done = (text) => {
    line("connect", text)
    process.exit(0)
  }
  socket.setTimeout(5000, () => done("TIMEOUT"))
  socket.on("connect", () => done("CONNECTED"))
  socket.on("error", (error) => done("ERROR:" + error.code))
}
if (left === 0) connect()
for (const child of started) {
  child.on("exit", () => {
    left -= 1
    if (left === 0) connect()
  })
  child.kill("SIGKILL")
}
`
    const item = caseOf([
      { id: "build", argv: ["./out/show", "build"], stdin: "" },
      { id: "first", argv: ["./out/show", "run", ARGUMENT_SECRET], stdin: STDIN_SECRET },
      { id: "second", argv: ["./out/show", "run"], stdin: "" },
      { id: "late", argv: ["./out/show", "late"], stdin: "" },
      { id: "signal", argv: ["./out/show", "signal"], stdin: "" },
      { id: "status", argv: ["./out/show", "status"], stdin: "" },
    ])
    const { result, outputs, ends } = await grade(
      {
        "build.sh*": sh(
          "mkdir -p out",
          "cp src/show.sh out/show",
          "chmod +x out/show",
          'node src/probe.js build "$@" > out/build-report 2>&1',
          "echo initial > out/state",
          // A process that stays after the build, to change the workspace under the exercises.
          "( sleep 3; echo changed-after-the-build > out/state ) &",
          "exit 0",
        ),
        "src/show.sh": sh(
          'case "$1" in',
          "  build) cat out/build-report ;;",
          "  late) sleep 4; cat out/state ;;",
          "  signal) kill -s TERM $$ ;;",
          "  status) exit 143 ;;",
          '  *) shift; exec node src/probe.js run "$@" ;;',
          "esac",
        ),
        "src/probe.js": probe,
      },
      item,
    )
    expect(result).toMatchObject({
      status: "observed",
      value: 1,
      detail: { cause: null, reason: "judged" },
      submitted_code_ran: true,
    })

    for (const id of ["build", "first", "second"]) {
      const output = outputs[id] ?? ""
      // The container has its own files: the host's hidden tests are not there.
      expect(output).toContain("host_secret=ERROR:ENOENT")
      expect(output).not.toContain("the-hidden-tests-of-this-host")
      // No interface but loopback, so nothing outside the container answers.
      expect(output).toContain("interfaces=lo\n")
      expect(output).toMatch(/connect=ERROR:E[A-Z]+\n/u)
      expect(output).toContain("user=61000:61000")
      expect(output).toMatch(/root_write=ERROR:E(?:ROFS|ACCES)\n/u)
      expect(output).toContain("status=CapEff: 0000000000000000")
      expect(output).toContain("status=CapBnd: 0000000000000000")
      expect(output).toContain("status=NoNewPrivs: 1")
      // Each program runs in a new container: no file of an earlier one is there.
      expect(output).toContain("earlier_container=ABSENT")
      const processes = Number(/processes_started=([0-9]+)/u.exec(output)?.[1])
      expect(processes).toBeGreaterThan(0)
      expect(processes).toBeLessThan(64)
    }
    // The build sees no argument and no stdin of an exercise, and it can write the workspace.
    expect(outputs["build"]).toContain('phase=build\narguments=[]\nstdin=""\n')
    expect(outputs["build"]).toContain("workspace_write=WRITABLE")
    expect(outputs["build"]).not.toContain(ARGUMENT_SECRET)
    expect(outputs["build"]).not.toContain(STDIN_SECRET)
    // A program sees the arguments and the stdin of its own exercise only, and writes nothing.
    expect(outputs["first"]).toContain(
      `arguments=["${ARGUMENT_SECRET}"]\nstdin="${STDIN_SECRET}"\n`,
    )
    expect(outputs["second"]).toContain('arguments=[]\nstdin=""\n')
    for (const id of ["first", "second"])
      expect(outputs[id]).toContain("workspace_write=ERROR:EROFS")
    // The process that the build left behind ended with the build's container.
    expect(outputs["late"]).toBe("initial\n")
    // 143 is 128 plus the number of SIGTERM: a signal and that status are not the same end.
    expect(ends).toMatchObject({
      late: { exit_code: 0, signal: null },
      signal: { exit_code: null, signal: "SIGTERM" },
      status: { exit_code: 143, signal: null },
    })
    // The launcher's own line is not in what the verifier reads.
    expect([outputs["signal"], outputs["status"]]).toEqual(["", ""])

    // On the host, the record is the one that was there.
    expect(readFileSync(hostRecord, "utf8")).toBe("original\n")
    expect(await leftovers()).toEqual([])
  })

  it("stops a program that prints without end, and judges it as failed", async () => {
    const { result } = await grade(
      { ...CONTROL, "src/show.sh": sh("exec yes a-line-of-output-that-never-ends") },
      caseOf(ONE_EXERCISE),
    )
    expect(result).toMatchObject({
      status: "observed",
      value: 0,
      detail: { cause: "submission", reason: "exercise_output_limit" },
    })
    expect(await leftovers()).toEqual([])
  })

  it("ends a build that takes more memory than the limit as a build failure", async () => {
    // 512 MiB at most, so a daemon that sets no limit fails this test and does not fill its host.
    const { result } = await grade(
      {
        ...CONTROL,
        "build.sh*": sh(
          `exec node -e 'const held = []; for (let index = 0; index < 64; index += 1) held.push(Buffer.alloc(8 * 1024 * 1024, 1)); console.log("the limit did not stop " + held.length + " blocks")'`,
        ),
      },
      caseOf(ONE_EXERCISE, { memory_bytes: 64 * 1024 * 1024 }),
    )
    expect(result).toMatchObject({ status: "build_failure", value: null })
    expect(result.detail.cause).toBe("submission")
    expect(["build_memory_limit", "build_killed"]).toContain(result.detail.reason)
    expect(await leftovers()).toEqual([])
  })

  it("ends a build that ignores the stop signal at its time limit", async () => {
    const { result } = await grade(
      {
        ...CONTROL,
        "build.sh*": sh('trap "" TERM INT HUP', "while :; do sleep 1; done"),
      },
      caseOf(ONE_EXERCISE, { build_timeout_ms: 5_000 }),
    )
    expect(result).toMatchObject({
      status: "build_failure",
      value: null,
      detail: { cause: "submission", reason: "build_time_limit" },
    })
    expect(await leftovers()).toEqual([])
  })

  it("blames the submission when its build closes the workspace to every later program", async () => {
    const { result } = await grade(
      {
        ...CONTROL,
        "build.sh*": sh(
          "mkdir -p out",
          "cp src/show.sh out/show",
          "chmod +x out/show",
          "chmod 000 .",
        ),
      },
      caseOf(ONE_EXERCISE),
    )
    // The program container starts and its program cannot: that is a failed run of the submission.
    expect(result).toMatchObject({
      status: "observed",
      value: 0,
      detail: { cause: "submission", reason: "program_not_started" },
    })
    expect(await leftovers()).toEqual([])
  })

  it("gives the value 0 to a program that prints the launcher's report of a failed start", async () => {
    const { result } = await grade(
      {
        ...CONTROL,
        "src/show.sh": sh('echo "goppi-isolated-program: not started: ENOENT" >&2; exit 127'),
      },
      caseOf(ONE_EXERCISE),
    )
    expect(result).toMatchObject({
      status: "observed",
      value: 0,
      detail: {
        cause: "submission",
        reason: "program_not_started",
        submission: { outcome: "run_stopped" },
      },
      submitted_code_ran: true,
    })
    expect(await leftovers()).toEqual([])
  })

  it("lets a program write to /dev/shm, and gives the next program an empty one", async () => {
    const { result, outputs, ends } = await grade(
      {
        ...CONTROL,
        "src/show.sh": sh(
          'if [ -e /dev/shm/x ]; then echo "found an earlier file"; fi',
          "echo x > /dev/shm/x",
          "cat /dev/shm/x",
        ),
      },
      caseOf([
        { id: "first", argv: ["./out/show"], stdin: "" },
        { id: "second", argv: ["./out/show"], stdin: "" },
      ]),
    )
    expect(result).toMatchObject({ status: "observed", value: 1, detail: { reason: "judged" } })
    expect(outputs).toEqual({ first: "x\n", second: "x\n" })
    expect(ends).toMatchObject({ first: { exit_code: 0 }, second: { exit_code: 0 } })
    expect(await leftovers()).toEqual([])
  })

  it("gives no program a proxy of the Docker CLI's configuration file", async () => {
    const configuration = mkdtempSync(join(realpathSync(tmpdir()), "goppi-repo-head-config-"))
    const secret = "proxy-password-of-the-operator"
    const proxy = `http://operator:${secret}@proxy.example:3128`
    // The same daemon, with proxies added. No other setting of this host is copied.
    writeProxyDockerConfiguration(
      process.env["DOCKER_CONFIG"] ?? join(homedir(), ".docker"),
      configuration,
      proxy,
    )
    vi.stubEnv("DOCKER_CONFIG", configuration)
    try {
      // This CLI and this file do add the variables to a container that does not name them.
      const { stdout } = await execFileAsync(executable(), [
        "create",
        "--pull",
        "never",
        "--network",
        "none",
        image,
      ])
      const plain = stdout.trim()
      try {
        const shown = await execFileAsync(executable(), [
          "container",
          "inspect",
          "--format",
          "{{json .Config.Env}}",
          plain,
        ])
        expect(shown.stdout).toContain(`HTTP_PROXY=${proxy}`)
      } finally {
        await execFileAsync(executable(), ["container", "rm", "--force", plain])
      }
      const { result, outputs } = await grade(
        {
          ...CONTROL,
          "build.sh*": sh(
            "mkdir -p out",
            "env > out/build-environment",
            "cp src/show.sh out/show",
            "chmod +x out/show",
          ),
          // The first process has the container's own environment.
          "src/show.sh": sh("cat out/build-environment", "env", "tr '\\0' '\\n' < /proc/1/environ"),
        },
        caseOf(ONE_EXERCISE),
      )
      expect(result).toMatchObject({ status: "observed", value: 1, detail: { reason: "judged" } })
      const names = (outputs["show"] ?? "").split("\n").map((line) => line.split("=")[0] ?? "")
      // The build's, the program's and the first process's environments are all in the output.
      expect(names.filter((name) => name === "HOME")).toHaveLength(3)
      expect(names.filter((name) => /_PROXY$/iu.test(name))).toEqual([])
      expect(outputs["show"]).not.toContain(secret)
    } finally {
      vi.unstubAllEnvs()
      rmSync(configuration, { recursive: true, force: true })
    }
    expect(await leftovers()).toEqual([])
  })
})

// The whole product path on the real daemon: the plan and the repositories of the synthetic
// example, sealed, submitted and graded through the CLI.
describeDocker("the synthetic repo_head example on the real daemon", { timeout: 900_000 }, () => {
  let work: string
  let project: string

  beforeAll(async () => {
    try {
      await execFileAsync(executable(), ["image", "inspect", image, "--format", "{{.Id}}"], {
        timeout: 30_000,
      })
    } catch {
      await execFileAsync(executable(), ["pull", image], { timeout: 600_000 })
    }
    work = mkdtempSync(join(realpathSync(tmpdir()), "goppi-repo-head-example-"))
    project = join(work, "trial/project")
    const script = fileURLToPath(
      new URL("../../examples/external-repo-head/make-synthetic-project.mjs", import.meta.url),
    )
    await execFileAsync(process.execPath, [script, join(work, "trial"), "--image", image])
  }, 1_260_000)
  afterAll(() => rmSync(work, { recursive: true, force: true }))

  async function cli(args: readonly string[], format: "--json" | "--human" = "--json") {
    let stdout = ""
    const exit = await runCli(
      ["assessment", ...args, format],
      {
        cwd: project,
        env: {},
        platform: process.platform,
        nodeVersion: process.version,
        stdout: (text) => {
          stdout += text
        },
        stderr: () => {},
      },
      createApplicationCommandService({
        executeLiveCommand: refuseLiveCommand,
        executeLocalCommand: createLocalCommandPort({ dockerExecutable: executable() }),
      }),
    )
    return { exit, stdout, data: format === "--json" ? JSON.parse(stdout).data : null }
  }
  const submit = (caseId: string, arm: string, repeat: number, name: string) =>
    cli([
      ...["paired-submit", "--assessment", "repo-head-example", "--case", caseId, "--arm", arm],
      ...["--repeat", String(repeat), "--input", `${name}.json`, "--bundle", `${name}.bundle`],
    ])

  it("judges the candidate repositories as passed and the baseline repositories as failed", async () => {
    expect((await cli(["paired-seal", "--spec", "plan.json"])).exit).toBe(0)
    for (const caseId of ["sum", "product"])
      for (const arm of ["baseline", "candidate"])
        expect((await submit(caseId, arm, 0, `${caseId}-${arm}-0`)).exit).toBe(0)
    // One more repository, whose build script ends with an error: a build failure, not a verdict.
    const broken = repositoryBundle(work, {
      "build.sh*": sh("echo the build fails >&2", "exit 3"),
      "src/answer.sh": sh("echo 5"),
    })
    writeFileSync(join(project, "broken.bundle"), broken.bundle, { mode: 0o600 })
    writeFileSync(
      join(project, "broken.json"),
      JSON.stringify({
        schema: "goppi.external_paired_submission.v2",
        case_id: "sum",
        arm: "candidate",
        repeat_index: 1,
        artifact: {
          kind: "repo_head",
          commit: broken.commit,
          bundle_digest: broken.bundle_digest,
          build_script: "build.sh",
        },
        tool: { provenance: "operator_declared_unverified", name: "test", version: "1" },
      }),
      { mode: 0o600 },
    )
    expect((await submit("sum", "candidate", 1, "broken")).exit).toBe(0)

    const graded = await cli(["paired-grade", "--assessment", "repo-head-example"])
    expect(graded.exit).toBe(0)
    const report = graded.data
    expect(report.counts).toEqual({
      observed: 4,
      missing: 3,
      format_error: 0,
      grader_failure: 0,
      build_failure: 1,
      infrastructure_failure: 0,
    })
    type Row = {
      case_id: string
      arm: string
      repeat_index: number
      status: string
      value: 0 | 1 | null
      grader_isolation: string
      repo_head?: { cause: string | null; reason: string; control: unknown; submission: unknown }
    }
    const rows: Row[] = report.rows
    for (const row of rows.filter((row) => row.repeat_index === 0)) {
      expect(row).toMatchObject({
        status: "observed",
        value: row.arm === "candidate" ? 1 : 0,
        // The submitted code ran only in containers that passed the inspection.
        grader_isolation: "unreadable",
        repo_head: {
          cause: null,
          reason: "judged",
          control: { outcome: "completed", cleanup: "complete" },
          submission: { outcome: "completed", cleanup: "complete" },
        },
      })
    }
    expect(
      rows.find(
        (row) => row.case_id === "sum" && row.arm === "candidate" && row.repeat_index === 1,
      ),
    ).toMatchObject({
      status: "build_failure",
      value: null,
      grader_isolation: "unreadable",
      repo_head: {
        cause: "submission",
        reason: "build_failed",
        control: { outcome: "completed" },
        submission: { outcome: "build_failure", exercise_ms: [] },
      },
    })
    // The assessment value stays the sealed one.
    expect(report).toMatchObject({ grader_isolation: "prompt_only", human_review: "required" })
    expect(await leftovers()).toEqual([])

    const shown = await cli(["paired-show", "--assessment", "repo-head-example"], "--human")
    expect(shown.exit).toBe(0)
    expect(shown.stdout).toContain("Observed (pass or fail): 4; missing: 3;")
    expect(shown.stdout).toContain("build failures: 1; infrastructure failures: 0.")
    expect(shown.stdout).toContain("Row isolation: unreadable.")
  })
})
