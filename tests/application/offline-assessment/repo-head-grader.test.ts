import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  type RepoHeadCase,
  RepoHeadCaseSchema,
  RepoHeadRowSchema,
} from "../../../src/application/offline-assessment/repo-head-contract.js"
import {
  gradeRepoHeadSlot,
  RepoHeadGradingStopped,
} from "../../../src/application/offline-assessment/repo-head-grader.js"
import { canonicalJson } from "../../../src/content-addressing/canonical-json.js"
import {
  createFakeIsolatedDocker,
  FAKE_IMAGE,
  FAKE_IMAGE_ID,
  type FakeIsolatedDocker,
  type FakeIsolatedDockerConfig,
  fakeProgram,
} from "../../runtime/fake-isolated-docker.js"
import {
  blob,
  bundleHead,
  fixtureGit,
  type RepoHeadFixture,
  repositoryBundle,
} from "./repo-head-fixture.js"

// One slot against the fake Docker CLI. A "repository" here holds fake programs (see
// fake-isolated-docker-cli.mjs): its build script copies a program into place, and that program
// prints the answer file its first argument names.

const BUILD = fakeProgram("copy src/answer out/answer 755", "took 1200")
const ANSWER = fakeProgram("out-file answers/$1", "took 30")
const repository = (
  answers: Readonly<Record<string, string>>,
  build = BUILD,
  answer = ANSWER,
): Record<string, string> => ({
  "build.sh*": build,
  "src/answer": answer,
  ...Object.fromEntries(Object.entries(answers).map(([name, text]) => [`answers/${name}`, text])),
})
const RIGHT = { one: "1\n", two: "2\n" }

const observation = (outputs: readonly string[]) =>
  canonicalJson({
    schema: "goppi.repo_head_observation.v1",
    exercises: outputs.map((output, index) => ({
      id: ["one", "two"][index],
      exit_code: 0,
      signal: null,
      stdout_base64: Buffer.from(output).toString("base64"),
      stderr_base64: "",
    })),
  })

function caseOf(control: Readonly<Record<string, string>> = repository(RIGHT)): RepoHeadCase {
  return RepoHeadCaseSchema.parse({
    case_id: "case-1",
    grader: "repo_head",
    instruction: "Build a program that prints the answer for its argument.",
    private_material: "one is 1, two is 2",
    verifier_source: "// the tests pass a verifier function",
    image: FAKE_IMAGE,
    exercises: [
      { id: "one", argv: ["./out/answer", "one"], stdin: "question\n" },
      { id: "two", argv: ["./out/answer", "two"], stdin: "" },
    ],
    limits: { build_timeout_ms: 1_000, exercise_timeout_ms: 1_000, exercise_output_bytes: 1_024 },
    control_submission: {
      build_script: "build.sh",
      files: Object.entries(control).map(([name, text]) => ({
        path: name.replace(/\*$/u, ""),
        text,
        executable: name.endsWith("*"),
      })),
    },
    control_fail_observation: observation(["0\n", "0\n"]),
  })
}

/** Passes exactly the observation of two exercises that ended with 0 and printed 1 and 2. */
const verifier = (text: string): 0 | 1 => (text === observation(["1\n", "2\n"]) ? 1 : 0)

let root: string
let fake: FakeIsolatedDocker
let judged: string[]

beforeEach(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), "goppi-repo-head-grade-"))
  fake = createFakeIsolatedDocker(root)
  judged = []
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

function grade(
  fixture: RepoHeadFixture,
  options: Partial<{
    item: RepoHeadCase
    judge: (text: string) => 0 | 1 | null
    signal: AbortSignal
    config: FakeIsolatedDockerConfig
  }> = {},
) {
  if (options.config !== undefined) fake.configure(options.config)
  return gradeRepoHeadSlot({
    docker: {
      executable: fake.executable,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    },
    image: { reference: FAKE_IMAGE, imageId: FAKE_IMAGE_ID },
    item: options.item ?? caseOf(),
    submission: { commit: fixture.commit, build_script: "build.sh", bundle: fixture.bundle },
    judge: async (text) => {
      judged.push(text)
      return (options.judge ?? verifier)(text)
    },
  })
}

/** The program of each program container that was created, in order. */
const programs = (): string[] =>
  fake
    .calls()
    .filter((call) => call[0] === "create" && call.includes("--interactive"))
    // After the launcher's `--` come the directory, the program and its arguments.
    .map((call) => call.slice(call.indexOf("--") + 2).join(" "))
const completed = (build_ms: number | null, exercise_ms: readonly (number | null)[]) => ({
  outcome: "completed",
  reason: null,
  build_ms,
  exercise_ms,
  cleanup: "complete",
})

describe("one slot of a repo_head case", () => {
  it("builds and exercises the control, then the submission, and lets the verifier judge", async () => {
    const result = await grade(repositoryBundle(root, repository(RIGHT)))
    expect(result).toEqual({
      status: "observed",
      value: 1,
      detail: {
        cause: null,
        reason: "judged",
        control: completed(1_200, [30, 30]),
        submission: completed(1_200, [30, 30]),
      },
      submitted_code_ran: true,
    })
    expect(RepoHeadRowSchema.parse(result.detail)).toEqual(result.detail)
    // The control ran first, and each exercise had its own container.
    expect(programs()).toEqual([
      "./build.sh",
      "./out/answer one",
      "./out/answer two",
      "./build.sh",
      "./out/answer one",
      "./out/answer two",
    ])
    // The verifier saw the control's observation, the sealed failing one and the submission's.
    expect(judged).toEqual([
      observation(["1\n", "2\n"]),
      observation(["0\n", "0\n"]),
      observation(["1\n", "2\n"]),
    ])
    expect(fake.leftovers()).toEqual({ containers: [], volumes: [] })
  })

  it("records a submission that builds and answers wrong as a judged failure", async () => {
    const result = await grade(repositoryBundle(root, repository({ one: "1\n", two: "3\n" })))
    expect(result).toMatchObject({
      status: "observed",
      value: 0,
      detail: { cause: null, reason: "judged" },
      submitted_code_ran: true,
    })
    expect(judged[2]).toBe(observation(["1\n", "3\n"]))
  })

  it.each([
    ["ends with another status", fakeProgram("err no compiler", "exit 2"), "build_failed"],
    ["ends with a signal", fakeProgram("signal SIGSEGV"), "build_failed"],
    ["is killed", fakeProgram("signal SIGKILL"), "build_killed"],
    ["does not end", fakeProgram("hang"), "build_time_limit"],
    ["prints beyond the limit", fakeProgram("flood 2000000"), "build_output_limit"],
    ["is killed for memory", fakeProgram("oom"), "build_memory_limit"],
    // With the four pages of the repository the mount is full: one page beyond the limit.
    ["fills the volume", fakeProgram("fill 32765"), "workspace_limit_exceeded"],
    ["is not a program", "plain text\n", "build_script_not_started"],
  ])(
    "records a build that %s as a build failure of the submission",
    async (_name, build, reason) => {
      const result = await grade(repositoryBundle(root, repository(RIGHT, build)))
      expect(result).toMatchObject({
        status: "build_failure",
        value: null,
        detail: {
          cause: "submission",
          reason,
          control: { outcome: "completed" },
          submission: { outcome: "build_failure", reason, cleanup: "complete" },
        },
        submitted_code_ran: true,
      })
      // The verifier judged the control and never the submission.
      expect(judged).toHaveLength(2)
      expect(fake.leftovers()).toEqual({ containers: [], volumes: [] })
    },
  )

  it.each([
    ["does not end", fakeProgram("hang"), "exercise_time_limit"],
    ["prints beyond the limit", fakeProgram("flood 100000"), "exercise_output_limit"],
    ["is killed", fakeProgram("signal SIGKILL"), "exercise_killed"],
    ["is killed for memory", fakeProgram("oom"), "exercise_memory_limit"],
  ])(
    "records a program that %s as a failed run, without the verifier",
    async (_name, answer, reason) => {
      const result = await grade(repositoryBundle(root, repository(RIGHT, BUILD, answer)))
      expect(result).toMatchObject({
        status: "observed",
        value: 0,
        detail: {
          cause: "submission",
          reason,
          submission: { outcome: "run_stopped", reason, build_ms: 1_200 },
        },
        submitted_code_ran: true,
      })
      expect(judged).toHaveLength(2)
      // The later exercise did not run.
      expect(programs()).toHaveLength(5)
      expect(fake.leftovers()).toEqual({ containers: [], volumes: [] })
    },
  )

  // The launcher's own report of a program that it could not start.
  const NOT_STARTED = "goppi-isolated-program: not started: ENOENT"
  it.each([
    ["the build left no program", repository(RIGHT, fakeProgram("out built", "took 1200"))],
    [
      "a program that ran prints the report of the launcher",
      repository(RIGHT, BUILD, fakeProgram(`err ${NOT_STARTED}`, "exit 127")),
    ],
  ])("gives the value 0, and never no value, when %s", async (_name, files) => {
    const result = await grade(repositoryBundle(root, files))
    expect(result).toMatchObject({
      status: "observed",
      value: 0,
      detail: {
        cause: "submission",
        reason: "program_not_started",
        control: { outcome: "completed" },
        submission: {
          outcome: "run_stopped",
          reason: "program_not_started",
          build_ms: 1_200,
          cleanup: "complete",
        },
      },
      submitted_code_ran: true,
    })
    expect(RepoHeadRowSchema.parse(result.detail)).toEqual(result.detail)
    // The verifier judged the control only, and the later exercise did not run.
    expect(judged).toHaveLength(2)
    expect(programs()).toHaveLength(5)
    expect(fake.leftovers()).toEqual({ containers: [], volumes: [] })
  })

  it("blames the environment when a program of the control does not start", async () => {
    const result = await grade(repositoryBundle(root, repository(RIGHT)), {
      item: caseOf(repository(RIGHT, fakeProgram("out built"))),
    })
    expect(result).toMatchObject({
      status: "infrastructure_failure",
      value: null,
      detail: { cause: "environment", reason: "control_failed", submission: null },
      submitted_code_ran: false,
    })
  })

  it("does not count a slow start of a container as time of the submission", async () => {
    // Every start for the submission takes longer than the limits of its programs, 1,000 ms.
    const result = await grade(repositoryBundle(root, repository(RIGHT)), {
      config: { faults: [{ match: "^start --attach ", skip: 3, delayMs: 1_300 }] },
    })
    expect(result).toMatchObject({
      status: "observed",
      value: 1,
      detail: { cause: null, reason: "judged", submission: completed(1_200, [30, 30]) },
    })
  })

  it("does not pass a crash in an exercise that expects the status of that crash", async () => {
    // 139 is a status that a program can choose, and also 128 plus the number of SIGSEGV.
    const item = caseOf(repository(RIGHT, BUILD, fakeProgram("exit 139")))
    const judge = (text: string): 0 | 1 =>
      JSON.parse(text).exercises.every((run: { exit_code: unknown }) => run.exit_code === 139)
        ? 1
        : 0
    const submitted = (answer: string) => repositoryBundle(root, repository(RIGHT, BUILD, answer))
    expect(await grade(submitted(fakeProgram("exit 139")), { item, judge })).toMatchObject({
      status: "observed",
      value: 1,
    })
    judged = []
    const crash = fakeProgram("out partial", "err broken", "signal SIGSEGV")
    expect(await grade(submitted(crash), { item, judge })).toMatchObject({
      status: "observed",
      value: 0,
      detail: { cause: null, reason: "judged", submission: { outcome: "completed" } },
    })
    // The verifier reads the signal and everything that the program wrote.
    expect(JSON.parse(judged[2] ?? "").exercises[0]).toEqual({
      id: "one",
      exit_code: null,
      signal: "SIGSEGV",
      stdout_base64: Buffer.from("partial\n").toString("base64"),
      stderr_base64: Buffer.from("broken\n").toString("base64"),
    })
  })

  it("grades a repository with a path that this host cannot hold", async () => {
    const { repository: directory } = repositoryBundle(root, repository(RIGHT))
    // 509 characters and 1,517 bytes: a workspace holds it, but macOS holds 1,024 bytes.
    const path = Array.from({ length: 6 }, () => "\u{ac00}".repeat(84)).join("/")
    const object = blob(directory, "text\n")
    fixtureGit(directory, ["update-index", "--add", "--cacheinfo", `100644,${object},${path}`])
    fixtureGit(directory, ["commit", "-q", "-m", "a long path"])
    // Linux holds 4,096 bytes, so there the temporary directory takes most of them.
    if (process.platform === "linux") {
      const deep = join(root, ...Array.from({ length: 13 }, () => "d".repeat(200)))
      mkdirSync(deep, { recursive: true })
      vi.stubEnv("TMPDIR", deep)
    }
    expect(await grade(bundleHead(directory))).toMatchObject({
      status: "observed",
      value: 1,
      detail: { cause: null, reason: "judged" },
    })
  })

  it("lets no exercise write the workspace or a result file", async () => {
    const answer = fakeProgram("write /work/result.json 644 passed", "out-file answers/$1")
    const result = await grade(repositoryBundle(root, repository(RIGHT, BUILD, answer)))
    // The write fails at the read-only mount; the verifier sees that exit and no answer.
    expect(result).toMatchObject({ status: "observed", value: 0, detail: { reason: "judged" } })
    expect(JSON.parse(judged[2] ?? "").exercises[0]).toMatchObject({
      exit_code: 30,
      stdout_base64: "",
    })
  })

  it("blames the environment, and runs no submitted file, when the control does not build", async () => {
    const result = await grade(repositoryBundle(root, repository(RIGHT)), {
      item: caseOf(repository(RIGHT, fakeProgram("err toolchain missing", "exit 1"))),
    })
    expect(result).toEqual({
      status: "infrastructure_failure",
      value: null,
      detail: {
        cause: "environment",
        reason: "control_failed",
        control: {
          outcome: "build_failure",
          reason: "build_failed",
          build_ms: expect.any(Number),
          exercise_ms: [],
          cleanup: "complete",
        },
        submission: null,
      },
      submitted_code_ran: false,
    })
    expect(programs()).toEqual(["./build.sh"])
    expect(judged).toEqual([])
  })

  it("blames the environment when a control exercise hits a limit", async () => {
    const result = await grade(repositoryBundle(root, repository(RIGHT)), {
      item: caseOf(repository(RIGHT, BUILD, fakeProgram("hang"))),
    })
    expect(result).toMatchObject({
      status: "infrastructure_failure",
      detail: {
        cause: "environment",
        reason: "control_failed",
        control: { outcome: "run_stopped", reason: "exercise_time_limit" },
        submission: null,
      },
      submitted_code_ran: false,
    })
    expect(programs()).toEqual(["./build.sh", "./out/answer one"])
  })

  it.each<[string, (text: string) => 0 | 1 | null, string, number]>([
    ["fails the control", () => 0, "control_not_passed", 1],
    ["passes the failing observation", () => 1, "control_fail_observation_not_failed", 2],
    ["cannot judge the control", () => null, "verifier_failed", 1],
    [
      "cannot judge the failing observation",
      (text) => (text === observation(["0\n", "0\n"]) ? null : 1),
      "verifier_failed",
      2,
    ],
  ])("records a grader failure when the verifier %s", async (_name, judge, reason, calls) => {
    const result = await grade(repositoryBundle(root, repository(RIGHT)), { judge })
    expect(result).toMatchObject({
      status: "grader_failure",
      value: null,
      detail: { cause: "environment", reason, control: { outcome: "completed" }, submission: null },
      submitted_code_ran: false,
    })
    expect(judged).toHaveLength(calls)
    // No submitted file ran.
    expect(programs()).toHaveLength(3)
  })

  it("records a grader failure when the verifier cannot judge the submission", async () => {
    let calls = 0
    const result = await grade(repositoryBundle(root, repository(RIGHT)), {
      judge: (text) => {
        calls += 1
        return calls === 3 ? null : verifier(text)
      },
    })
    expect(result).toMatchObject({
      status: "grader_failure",
      detail: {
        cause: "environment",
        reason: "verifier_failed",
        submission: { outcome: "completed" },
      },
      submitted_code_ran: true,
    })
  })

  it.each<[string, FakeIsolatedDockerConfig, string]>([
    [
      "cannot create the build container",
      { faults: [{ match: "^create .*-run-", skip: 3, times: 1 }] },
      "container_create_failed",
    ],
    [
      "cannot make the workspace volume",
      { faults: [{ match: "^volume inspect ", skip: 1 }] },
      "workspace_unavailable",
    ],
    [
      "cannot start the build container",
      { faults: [{ match: "^start --attach ", skip: 3, times: 1, exit: 125 }] },
      "container_start_failed",
    ],
  ])("blames the environment when Docker %s for the submission", async (_name, config, reason) => {
    // The control passes on an unchanged Docker; the fault begins with the submission.
    const result = await grade(repositoryBundle(root, repository(RIGHT)), { config })
    expect(result).toMatchObject({
      status: "infrastructure_failure",
      value: null,
      detail: {
        cause: "environment",
        reason,
        control: { outcome: "completed" },
        submission: { outcome: "unavailable", reason },
      },
      // Docker showed that no container ran on the submitted files.
      submitted_code_ran: false,
    })
    expect(judged).toHaveLength(2)
    expect(fake.leftovers()).toEqual({ containers: [], volumes: [] })
  })

  it("starts nothing when Docker made another container than the one asked for", async () => {
    const result = await grade(repositoryBundle(root, repository(RIGHT)), {
      config: {
        inspectPatches: [{ match: "-run-", path: ["HostConfig", "NetworkMode"], value: "bridge" }],
      },
    })
    expect(result).toMatchObject({
      status: "infrastructure_failure",
      detail: {
        cause: "environment",
        reason: "control_failed",
        control: { outcome: "unavailable", reason: "container_mismatch" },
        submission: null,
      },
      submitted_code_ran: false,
    })
    expect(fake.calls().filter((call) => call[0] === "start" && call.includes("--attach"))).toEqual(
      [],
    )
    expect(fake.leftovers()).toEqual({ containers: [], volumes: [] })
  })

  it("blames the environment when the stored bundle cannot be read again", async () => {
    const fixture = repositoryBundle(root, repository(RIGHT))
    const broken = { ...fixture, bundle: fixture.bundle.subarray(0, fixture.bundle.length - 30) }
    expect(await grade(broken)).toEqual({
      status: "infrastructure_failure",
      value: null,
      detail: {
        cause: "environment",
        reason: "bundle_read_failed",
        control: null,
        submission: null,
      },
      submitted_code_ran: false,
    })
    expect(fake.calls()).toEqual([])
  })

  it("keeps the verdict and states the leftover when Docker does not confirm a removal", async () => {
    const result = await grade(repositoryBundle(root, repository(RIGHT)), {
      config: { faults: [{ match: "^volume rm ", skip: 1 }] },
    })
    expect(result).toMatchObject({
      status: "observed",
      value: 1,
      detail: { control: { cleanup: "complete" }, submission: { cleanup: "unresolved" } },
    })
  })

  it("stops without a result when the caller stops, and leaves nothing in Docker", async () => {
    const stop = new AbortController()
    const fixture = repositoryBundle(root, repository(RIGHT, fakeProgram("hang")))
    const pending = grade(fixture, {
      item: { ...caseOf(), limits: { ...caseOf().limits, build_timeout_ms: 30_000 } },
      signal: stop.signal,
    })
    // The submission's build is the fourth program; stop once it runs.
    for (;;) {
      if (programs().length === 4) break
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    stop.abort()
    await expect(pending).rejects.toBeInstanceOf(RepoHeadGradingStopped)
    expect(fake.leftovers()).toEqual({ containers: [], volumes: [] })
  })
})
