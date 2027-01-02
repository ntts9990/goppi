import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { chmod, readFile, truncate, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { refuseLiveCommand } from "../../src/application/live-command.js"
import { createLocalCommandPort } from "../../src/application/live-execution/command.js"
import { createApplicationCommandService } from "../../src/application/orchestration/command-service.js"
import { runCli } from "../../src/cli/run.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateCommonPaired } from "../../src/measurement/common-paired.js"
import {
  blob,
  fixtureGit,
  type RepoHeadFixture,
  repositoryBundle,
  treeBundle,
} from "../application/offline-assessment/repo-head-fixture.js"
import {
  createFakeIsolatedDocker,
  FAKE_IMAGE,
  type FakeIsolatedDocker,
  fakeProgram,
} from "../runtime/fake-isolated-docker.js"

// A `repo_head` case from the plan file to the report, through the CLI. Docker is the fake CLI of
// the isolated-program tests: no container and no submitted byte runs on this host. Every command
// here names that fake, so no test can reach a Docker daemon of this computer.

/** Lets a test make this host have no Git that Goppi trusts. */
const host = vi.hoisted(() => ({ gitAbsent: false }))
vi.mock("../../src/evalset/git-executable.js", async (original) => {
  const actual = await original<typeof import("../../src/evalset/git-executable.js")>()
  const findTrustedGitExecutable: typeof actual.findTrustedGitExecutable = (...args) =>
    host.gitAbsent ? undefined : actual.findTrustedGitExecutable(...args)
  return { ...actual, findTrustedGitExecutable }
})

/** Lets a test act right before a stored file is written. */
const storage = vi.hoisted(() => ({
  beforeWrite: undefined as ((path: string) => void | Promise<void>) | undefined,
}))
vi.mock("../../src/project/immutable-artifacts.js", async (original) => {
  const actual = await original<typeof import("../../src/project/immutable-artifacts.js")>()
  const writeImmutableProjectJson: typeof actual.writeImmutableProjectJson = async (
    root,
    path,
    ...rest
  ) => {
    await storage.beforeWrite?.(String(path))
    return actual.writeImmutableProjectJson(root, path, ...rest)
  }
  return { ...actual, writeImmutableProjectJson }
})

const HIDDEN = "hidden-expected-output-3"
const response = `process.stdout.write(JSON.stringify({schema:"goppi.assessment_verifier_response.v1",request_digest:r.request_digest,verifier_runtime_digest:r.verifier.runtime_digest,outcome:{kind:"binary",value}}))`
/** Passes an observation whose exercises ended with 0 and printed the private texts, in order. */
const REPO_VERIFIER = `const r = JSON.parse(require("node:fs").readFileSync(0, "utf8")); let value = false; try { const expected = JSON.parse(r.material.private_material); const seen = JSON.parse(r.task.assistant_output); value = seen.schema === "goppi.repo_head_observation.v1" && seen.exercises.length === expected.length && seen.exercises.every((exercise, index) => exercise.exit_code === 0 && Buffer.from(exercise.stdout_base64, "base64").toString("utf8") === expected[index]) } catch {} ${response}`
const TEXT_VERIFIER = `const r = JSON.parse(require("node:fs").readFileSync(0, "utf8")); const value = r.task.assistant_output === r.material.private_material; ${response}`

// A "repository" holds fake programs. Its build script copies a program into place, and that
// program prints the answer file that its first argument names.
const BUILD = fakeProgram("copy src/answer out/answer 755", "took 1200")
const ANSWER = fakeProgram("out-file answers/$1", "took 30")
const repository = (answer: string, build = BUILD): Record<string, string> => ({
  "build.sh*": build,
  "src/answer": ANSWER,
  "answers/sum": answer,
})
const observation = (output: string) =>
  canonicalJson({
    schema: "goppi.repo_head_observation.v1",
    exercises: [
      {
        id: "sum",
        exit_code: 0,
        signal: null,
        stdout_base64: Buffer.from(output).toString("base64"),
        stderr_base64: "",
      },
    ],
  })

const repoCase = (change: object = {}) => ({
  case_id: "calc",
  grader: "repo_head",
  instruction: "Build a program that prints the sum for its argument.",
  private_material: JSON.stringify([`${HIDDEN}\n`]),
  verifier_source: REPO_VERIFIER,
  image: FAKE_IMAGE,
  exercises: [{ id: "sum", argv: ["./out/answer", "sum"], stdin: "" }],
  limits: { build_timeout_ms: 1_000, exercise_timeout_ms: 1_000, exercise_output_bytes: 1_024 },
  control_submission: {
    build_script: "build.sh",
    files: [
      { path: "build.sh", text: BUILD, executable: true },
      { path: "src/answer", text: ANSWER },
      { path: "answers/sum", text: `${HIDDEN}\n` },
    ],
  },
  control_fail_observation: observation("0\n"),
  ...change,
})
const textCase = {
  case_id: "word",
  instruction: "Write the exact answer.",
  private_material: "right",
  verifier_source: TEXT_VERIFIER,
  control_pass: "right",
  control_fail: "wrong",
}
const planOf = (id: string, cases: readonly object[] = [repoCase(), textCase]) => ({
  schema: "goppi.external_paired_plan.v2",
  id,
  baseline_commit: "a".repeat(40),
  candidate_commit: "b".repeat(40),
  repeats: 2,
  cases,
})

let work: string
let root: string
let fake: FakeIsolatedDocker

beforeEach(() => {
  work = mkdtempSync(join(realpathSync(tmpdir()), "goppi-paired-repo-head-"))
  root = join(work, "project")
  mkdirSync(root, { mode: 0o700 })
  fake = createFakeIsolatedDocker(join(work, "tools"))
})
afterEach(() => {
  host.gitAbsent = false
  storage.beforeWrite = undefined
  rmSync(work, { recursive: true, force: true })
})

type CliOptions = Partial<{ dockerExecutable: string; signal: AbortSignal; human: boolean }>

async function cli(args: readonly string[], options: CliOptions = {}) {
  let stdout = ""
  const exit = await runCli(
    ["assessment", ...args, options.human === true ? "--human" : "--json"],
    {
      cwd: root,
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
      executeLocalCommand: createLocalCommandPort({
        dockerExecutable: options.dockerExecutable ?? fake.executable,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      }),
    }),
  )
  return { exit, stdout, data: options.human === true ? null : JSON.parse(stdout).data }
}

async function seal(plan: object) {
  await writeFile(join(root, "plan.json"), JSON.stringify(plan), { mode: 0o600 })
  return cli(["paired-seal", "--spec", "plan.json"])
}

type SlotName = readonly [caseId: string, arm: "baseline" | "candidate", repeat: number]
const slotArgs = (id: string, [caseId, arm, repeat]: SlotName) => [
  "paired-submit",
  "--assessment",
  id,
  "--case",
  caseId,
  "--arm",
  arm,
  "--repeat",
  String(repeat),
]

/** Submits one JSON file, and a bundle file when `bundle` names one. */
async function submitFile(id: string, slot: SlotName, payload: unknown, bundle?: string) {
  const name = `${slot.join("-")}.json`
  await writeFile(
    join(root, name),
    typeof payload === "string" ? payload : JSON.stringify(payload),
    {
      mode: 0o600,
    },
  )
  return cli([
    ...slotArgs(id, slot),
    "--input",
    name,
    ...(bundle === undefined ? [] : ["--bundle", bundle]),
  ])
}

const tool = { provenance: "operator_declared_unverified", name: "some-cli", version: "1.2.3" }
const repoHeadFile = (slot: SlotName, fixture: RepoHeadFixture, buildScript = "build.sh") => ({
  schema: "goppi.external_paired_submission.v2",
  case_id: slot[0],
  arm: slot[1],
  repeat_index: slot[2],
  artifact: {
    kind: "repo_head",
    commit: fixture.commit,
    bundle_digest: fixture.bundle_digest,
    build_script: buildScript,
  },
  tool,
})

/** Submits the HEAD of a synthetic repository with its bundle file. */
async function submitRepository(
  id: string,
  slot: SlotName,
  files: Readonly<Record<string, string>>,
  buildScript = "build.sh",
  declared: object = {},
) {
  const fixture = repositoryBundle(work, files)
  const bundle = `${slot.join("-")}.bundle`
  await writeFile(join(root, bundle), fixture.bundle, { mode: 0o600 })
  return submitFile(id, slot, { ...repoHeadFile(slot, fixture, buildScript), ...declared }, bundle)
}

const submitText = (id: string, slot: SlotName, answer: string) =>
  submitFile(id, slot, {
    schema: "goppi.external_paired_submission.v1",
    artifact_kind: "final_answer",
    answer,
  })

const grade = (id: string, options: CliOptions = {}) =>
  cli(["paired-grade", "--assessment", id], options)

const stored = (id: string, name: string) => join(root, ".goppi/external-paired", id, name)
const slotFile = (id: string, slot: SlotName) => stored(id, `submissions/${slot.join("-")}.json`)
/** The stored files of one assessment, as sorted paths. */
function storedFiles(id: string, directory = ""): string[] {
  const path = stored(id, directory)
  if (!existsSync(path)) return []
  return readdirSync(path, { withFileTypes: true })
    .flatMap((entry) =>
      entry.isDirectory()
        ? storedFiles(id, join(directory, entry.name))
        : [join(directory, entry.name)],
    )
    .sort()
}

type ReportRow = {
  case_id: string
  arm: string
  repeat_index: number
  status: string
  value: 0 | 1 | null
  grader_isolation: string
  repo_head?: { cause: string | null; reason: string; control: unknown; submission: unknown }
}
const rowOf = (report: { rows: ReportRow[] }, [caseId, arm, repeat]: SlotName) =>
  report.rows.find(
    (row) => row.case_id === caseId && row.arm === arm && row.repeat_index === repeat,
  )
/** The program of each program container that the fake was asked to create, in order. */
const programs = (): string[] =>
  fake
    .calls()
    .filter((call) => call[0] === "create" && call.includes("--interactive"))
    .map((call) => call.slice(call.indexOf("--") + 2).join(" "))
const completed = (build_ms: number, exercise_ms: readonly number[]) => ({
  outcome: "completed",
  reason: null,
  build_ms,
  exercise_ms,
  cleanup: "complete",
})

const LONG = 120_000

describe("a repo_head case through the CLI", () => {
  it(
    "builds and judges a passing and a failing repository, and keeps a build failure and an infrastructure failure apart",
    async () => {
      const sealed = await seal(planOf("pair-r"))
      expect(sealed.exit).toBe(0)
      expect(sealed.data).toMatchObject({ planned_slots: 8, grader_isolation: "prompt_only" })

      const failing = await submitRepository("pair-r", ["calc", "baseline", 0], repository("4\n"))
      expect(failing.exit).toBe(0)
      expect(failing.data).toMatchObject({ status: "submitted", verdict_disclosed: false })
      expect(
        (await submitRepository("pair-r", ["calc", "candidate", 0], repository(`${HIDDEN}\n`)))
          .exit,
      ).toBe(0)
      expect(
        (
          await submitRepository(
            "pair-r",
            ["calc", "baseline", 1],
            repository("4\n", fakeProgram("err compile error", "exit 1")),
            "build.sh",
            { tool: { ...tool, version: "2.0.0" } },
          )
        ).exit,
      ).toBe(0)
      // Docker refuses to create the container of this one submission's build.
      expect(
        (
          await submitRepository(
            "pair-r",
            ["calc", "candidate", 1],
            { ...repository(`${HIDDEN}\n`), "infra.sh*": BUILD },
            "infra.sh",
          )
        ).exit,
      ).toBe(0)
      fake.configure({
        faults: [{ match: "^create .* \\./infra\\.sh$", exit: 1, stderr: "daemon error" }],
      })
      expect((await submitText("pair-r", ["word", "baseline", 0], "wrong")).exit).toBe(0)
      expect((await submitText("pair-r", ["word", "candidate", 0], "right")).exit).toBe(0)
      // Nothing of a submission ran before the grading.
      expect(fake.calls()).toEqual([])

      const graded = await grade("pair-r")
      expect(graded.exit).toBe(0)
      const report = graded.data
      const control = completed(1_200, [30])

      expect(rowOf(report, ["calc", "baseline", 0])).toMatchObject({
        status: "observed",
        value: 0,
        grader_isolation: "unreadable",
        repo_head: { cause: null, reason: "judged", control, submission: control },
        tool,
      })
      expect(rowOf(report, ["calc", "candidate", 0])).toMatchObject({
        status: "observed",
        value: 1,
        grader_isolation: "unreadable",
        repo_head: { cause: null, reason: "judged", control, submission: control },
      })
      // The build ran in a container and failed: the submission's, with no verdict.
      expect(rowOf(report, ["calc", "baseline", 1])).toMatchObject({
        status: "build_failure",
        value: null,
        grader_isolation: "unreadable",
        repo_head: {
          cause: "submission",
          reason: "build_failed",
          control,
          submission: {
            outcome: "build_failure",
            reason: "build_failed",
            build_ms: expect.any(Number),
            exercise_ms: [],
            cleanup: "complete",
          },
        },
      })
      // No submitted byte ran, so the row keeps the sealed isolation value.
      expect(rowOf(report, ["calc", "candidate", 1])).toMatchObject({
        status: "infrastructure_failure",
        value: null,
        grader_isolation: "prompt_only",
        repo_head: {
          cause: "environment",
          reason: "container_create_failed",
          control,
          submission: { outcome: "unavailable", build_ms: null, exercise_ms: [] },
        },
      })
      const word = rowOf(report, ["word", "candidate", 0])
      expect(word).toMatchObject({ status: "observed", value: 1, grader_isolation: "prompt_only" })
      expect(word).not.toHaveProperty("repo_head")
      expect(rowOf(report, ["word", "baseline", 1])).toMatchObject({ status: "missing" })

      expect(report.counts).toEqual({
        observed: 4,
        missing: 2,
        format_error: 0,
        grader_failure: 0,
        build_failure: 1,
        infrastructure_failure: 1,
      })
      const none = { format_error: 0, grader_failure: 0 }
      expect(report.counts_by_arm).toEqual({
        baseline: { ...none, observed: 2, missing: 1, build_failure: 1, infrastructure_failure: 0 },
        candidate: {
          ...none,
          observed: 2,
          missing: 1,
          build_failure: 0,
          infrastructure_failure: 1,
        },
      })
      // The submission whose build failed declared another version, and the comparison shows it.
      // The text answers are v1 files, which declare no tool.
      expect(report.tool_comparison.version).toEqual({
        status: "mixed",
        baseline: {
          submissions: 3,
          not_declared: 1,
          values: [
            { value: "1.2.3", submissions: 1 },
            { value: "2.0.0", submissions: 1 },
          ],
        },
        candidate: {
          submissions: 3,
          not_declared: 1,
          values: [{ value: "1.2.3", submissions: 2 }],
        },
      })
      // The assessment value is the sealed one: Goppi did not check the tool before it submitted.
      expect(report).toMatchObject({ grader_isolation: "prompt_only", human_review: "required" })
      expect(report.pair_binary_input.metadata.grader_isolation).toBe("prompt_only")

      // A failure after the primary repeat does not change the statistics input.
      expect(report.common_input.cases).toEqual([
        {
          case_id: "calc",
          baseline: { run: null, status: "observed", value: 0 },
          candidate: { run: null, status: "observed", value: 1 },
        },
        {
          case_id: "word",
          baseline: { run: null, status: "observed", value: 0 },
          candidate: { run: null, status: "observed", value: 1 },
        },
      ])
      expect(calculateCommonPaired(report.common_input, commonPolicy)).toMatchObject({
        state: "measured",
        effect: 1,
        counts: { endpoint_failure_slots: 0, missing_slots: 0 },
      })
      const records: { case_id: string; arm: string; repeat: number }[] =
        report.pair_binary_input.slot_records
      const record = ([caseId, arm, repeat]: SlotName) =>
        records.find(
          (item) => item.case_id === caseId && item.arm === arm && item.repeat === repeat,
        )
      expect(record(["calc", "baseline", 1])).toEqual({
        case_id: "calc",
        arm: "baseline",
        repeat: 1,
        missing_reason: "unknown",
        source_reason: "build_failure",
      })
      expect(record(["calc", "candidate", 1])).toEqual({
        case_id: "calc",
        arm: "candidate",
        repeat: 1,
        missing_reason: "infra",
        source_reason: "infrastructure_failure",
      })

      // The control ran before each submission. Each program had its own container.
      expect(programs()).toEqual([
        ...["./build.sh", "./out/answer sum", "./build.sh", "./out/answer sum"],
        ...["./build.sh", "./out/answer sum", "./build.sh", "./out/answer sum"],
        ...["./build.sh", "./out/answer sum", "./build.sh"],
        ...["./build.sh", "./out/answer sum", "./infra.sh"],
      ])
      // No Docker call carried the verifier, the private material or the failing observation.
      const sent = JSON.stringify(fake.calls())
      expect(sent).not.toContain("assessment_verifier_response")
      expect(sent).not.toContain("private_material")
      expect(sent).not.toContain("repo_head_observation")
      expect(fake.leftovers()).toEqual({ containers: [], volumes: [] })

      const shown = await cli(["paired-show", "--assessment", "pair-r"])
      expect(shown.data).toEqual(report)
      const human = (await cli(["paired-show", "--assessment", "pair-r"], { human: true })).stdout
      expect(human).toContain(
        "no value from the grader: 0; build failures: 1; infrastructure failures: 1.",
      )
      expect(human).toContain(
        "  Baseline: 4 planned; passed 0; failed 2; missing 1; format errors 0; no value from the grader 0; no pass or fail, status build_failure 1.\n",
      )
      expect(human).toContain(
        "  Candidate: 4 planned; passed 2; failed 0; missing 1; format errors 0; no value from the grader 0; no pass or fail, status infrastructure_failure 1.\n",
      )
      expect(human.match(/^ *Baseline:/gmu)).toHaveLength(1)
      expect(human).toContain("Results of all runs. Goppi does not judge external answers")
      expect(human).not.toContain("Your grader gave each pass and fail")
      expect(human).toContain(
        "Failed without a verdict of your grader, because a program did not start or a limit stopped it: baseline 0, candidate 0.\n",
      )
      expect(human).toContain(
        "- calc, baseline, repeat 1: build_failure; cause submission; build_failed. Row isolation: unreadable. Control: completed; build 1200; exercises 30. Submission: build_failure; build ",
      )
      expect(human).toContain(
        "- calc, candidate, repeat 1: infrastructure_failure; cause environment; container_create_failed. Row isolation: prompt_only. Control: completed; build 1200; exercises 30. Submission: unavailable; no build time; no exercise.",
      )
      expect(human).toContain(
        '  Tool version: MIXED in one arm or both. Baseline: "1.2.3" (1), "2.0.0" (1), unknown (1). Candidate: "1.2.3" (2), unknown (1).\n',
      )
    },
    LONG,
  )

  it(
    "does not measure a pair whose primary submission failed to build",
    async () => {
      expect((await seal(planOf("pair-s"))).exit).toBe(0)
      await submitRepository(
        "pair-s",
        ["calc", "baseline", 0],
        repository("4\n", fakeProgram("exit 1")),
      )
      await submitRepository("pair-s", ["calc", "candidate", 0], repository(`${HIDDEN}\n`))
      await submitText("pair-s", ["word", "baseline", 0], "wrong")
      await submitText("pair-s", ["word", "candidate", 0], "right")

      const report = (await grade("pair-s")).data
      expect(report.common_input.cases[0]).toEqual({
        case_id: "calc",
        baseline: { run: null, status: "endpoint_failure", reason: "agent_build" },
        candidate: { run: null, status: "observed", value: 1 },
      })
      expect(() => calculateCommonPaired(report.common_input, commonPolicy)).toThrow(
        "COMMON_PAIRED_RESULT_UNSUPPORTED",
      )
    },
    LONG,
  )

  it(
    "keeps the time limit detail local and exports agent_build for both failed builds",
    async () => {
      expect((await seal(planOf("pair-t"))).exit).toBe(0)
      const hang = fakeProgram("hang")
      // Baseline: a build that never ends, then a program of an exercise that never ends.
      await submitRepository("pair-t", ["calc", "baseline", 0], repository("4\n", hang))
      await submitRepository("pair-t", ["calc", "baseline", 1], {
        ...repository(`${HIDDEN}\n`),
        "src/answer": hang,
      })
      // Candidate: a build that ends with an error, then a repository that passes.
      await submitRepository(
        "pair-t",
        ["calc", "candidate", 0],
        repository("4\n", fakeProgram("exit 1")),
      )
      await submitRepository("pair-t", ["calc", "candidate", 1], repository(`${HIDDEN}\n`))
      await submitText("pair-t", ["word", "baseline", 0], "right")
      await submitText("pair-t", ["word", "candidate", 0], "right")

      const graded = await grade("pair-t")
      expect(graded.exit).toBe(0)
      const report = graded.data
      const ended = (slot: SlotName) => {
        const row = rowOf(report, slot)
        return [row?.status, row?.value, row?.repo_head?.cause, row?.repo_head?.reason]
      }
      // The report states each end of a slot: which limit, or which failure.
      expect(ended(["calc", "baseline", 0])).toEqual([
        "build_failure",
        null,
        "submission",
        "build_time_limit",
      ])
      expect(ended(["calc", "baseline", 1])).toEqual([
        "observed",
        0,
        "submission",
        "exercise_time_limit",
      ])
      expect(ended(["calc", "candidate", 0])).toEqual([
        "build_failure",
        null,
        "submission",
        "build_failed",
      ])
      expect(ended(["calc", "candidate", 1])).toEqual(["observed", 1, null, "judged"])

      const human = (await cli(["paired-show", "--assessment", "pair-t"], { human: true })).stdout
      expect(human).toContain(
        "a limit stopped it: baseline 1, candidate 0.\n", // No program failed to start.
      )

      // Both builds retain their cause. Only the grading report distinguishes a time limit.
      expect(report.common_input.cases[0]).toEqual({
        case_id: "calc",
        baseline: { run: null, status: "endpoint_failure", reason: "agent_build" },
        candidate: { run: null, status: "endpoint_failure", reason: "agent_build" },
      })
      expect(() => calculateCommonPaired(report.common_input, commonPolicy)).toThrow(
        "COMMON_PAIRED_RESULT_UNSUPPORTED",
      )
      const records: { case_id: string; arm: string; repeat: number }[] =
        report.pair_binary_input.slot_records
      const record = ([caseId, arm, repeat]: SlotName) =>
        records.find(
          (item) => item.case_id === caseId && item.arm === arm && item.repeat === repeat,
        )
      expect(record(["calc", "baseline", 0])).toMatchObject({
        missing_reason: "unknown",
        source_reason: "build_failure",
      })
      // A program that the time limit stopped is a 0, as a failed verdict is.
      expect(record(["calc", "baseline", 1])).toMatchObject({ outcome: 0 })
      expect(JSON.stringify([report.common_input, report.pair_binary_input])).not.toContain(
        "time_limit",
      )
      expect(fake.leftovers()).toEqual({ containers: [], volumes: [] })
    },
    LONG,
  )

  it(
    "counts the programs that did not start for each version, and says what else can cause it",
    async () => {
      expect((await seal(planOf("pair-u"))).exit).toBe(0)
      const noProgram = repository(`${HIDDEN}\n`, fakeProgram("out built"))
      await submitRepository("pair-u", ["calc", "baseline", 0], repository(`${HIDDEN}\n`))
      await submitRepository("pair-u", ["calc", "candidate", 0], noProgram)
      await submitRepository("pair-u", ["calc", "candidate", 1], noProgram)

      const report = (await grade("pair-u")).data
      for (const repeat of [0, 1])
        expect(rowOf(report, ["calc", "candidate", repeat])).toMatchObject({
          status: "observed",
          value: 0,
          repo_head: { cause: "submission", reason: "program_not_started" },
        })
      const human = (await cli(["paired-show", "--assessment", "pair-u"], { human: true })).stdout
      expect(human).toContain("  Candidate: 4 planned; passed 0; failed 2; missing 2;")
      expect(human).toContain(
        "Failed without a verdict of your grader, because a program did not start or a limit stopped it: baseline 0, candidate 2. If your computer had no free process or memory at that moment, program_not_started is not the fault of the submission.\n",
      )
      expect(human).not.toContain("Your grader gave each pass and fail")
    },
    LONG,
  )

  it(
    "measures no difference when the two sides submit the same repository",
    async () => {
      // Two repo_head cases and no text case. The two sides submit the same bundle file.
      const cases = [repoCase(), repoCase({ case_id: "calc2" })]
      expect((await seal(planOf("pair-n", cases))).exit).toBe(0)
      const submitSame = async (caseId: string, answer: string) => {
        const fixture = repositoryBundle(work, repository(answer))
        await writeFile(join(root, `${caseId}.bundle`), fixture.bundle, { mode: 0o600 })
        for (const arm of ["baseline", "candidate"] as const) {
          const slot: SlotName = [caseId, arm, 0]
          const submitted = await submitFile(
            "pair-n",
            slot,
            repoHeadFile(slot, fixture),
            `${caseId}.bundle`,
          )
          expect(submitted.exit).toBe(0)
        }
      }
      await submitSame("calc", `${HIDDEN}\n`)
      await submitSame("calc2", "4\n")

      const graded = await grade("pair-n")
      expect(graded.exit).toBe(0)
      const report = graded.data
      for (const arm of ["baseline", "candidate"] as const) {
        expect(rowOf(report, ["calc", arm, 0])).toMatchObject({ status: "observed", value: 1 })
        expect(rowOf(report, ["calc2", arm, 0])).toMatchObject({ status: "observed", value: 0 })
      }
      expect(report.counts_by_arm.candidate).toEqual(report.counts_by_arm.baseline)
      expect(report.counts_by_arm.baseline).toMatchObject({ observed: 2, missing: 2 })
      expect(calculateCommonPaired(report.common_input, commonPolicy)).toMatchObject({
        state: "measured",
        effect: 0,
        direction: "zero",
        transitions: { fail_fail: 1, fail_pass: 0, pass_fail: 0, pass_pass: 1 },
      })
      // Each submission had its own control, its own build and its own containers.
      expect(programs()).toHaveLength(16)
      expect(fake.leftovers()).toEqual({ containers: [], volumes: [] })
    },
    LONG,
  )

  it(
    "concludes the other rows when one build never ends, and grades all rows again after a stop",
    async () => {
      expect((await seal(planOf("pair-h"))).exit).toBe(0)
      await submitRepository(
        "pair-h",
        ["calc", "baseline", 0],
        repository("4\n", fakeProgram("hang")),
      )
      await submitRepository("pair-h", ["calc", "candidate", 0], repository(`${HIDDEN}\n`))

      // Stop the grading while the build that never ends is in its container.
      const controller = new AbortController()
      const watch = setInterval(() => {
        if (programs().length >= 3) controller.abort()
      }, 20)
      const stopped = await grade("pair-h", { signal: controller.signal }).finally(() =>
        clearInterval(watch),
      )
      expect(stopped.exit).toBe(3)
      expect(stopped.data.failure_code).toBe("EXTERNAL_PAIRED_GRADING_STOPPED")
      expect(existsSync(stored("pair-h", "report.json"))).toBe(false)
      expect(fake.leftovers()).toEqual({ containers: [], volumes: [] })
      // The stop does not open the submissions again.
      const late = await submitRepository("pair-h", ["calc", "baseline", 1], repository("4\n"))
      expect(late.exit).toBe(3)
      expect(late.data.failure_code).toBe("EXTERNAL_PAIRED_GRADING_STARTED")

      const graded = await grade("pair-h")
      expect(graded.exit).toBe(0)
      expect(rowOf(graded.data, ["calc", "baseline", 0])).toMatchObject({
        status: "build_failure",
        value: null,
        repo_head: { cause: "submission", reason: "build_time_limit" },
      })
      expect(rowOf(graded.data, ["calc", "candidate", 0])).toMatchObject({
        status: "observed",
        value: 1,
      })
      expect(fake.leftovers()).toEqual({ containers: [], volumes: [] })
    },
    LONG,
  )

  it(
    "stops before it closes the submissions, and between two rows of a text case",
    async () => {
      expect((await seal(planOf("pair-t"))).exit).toBe(0)
      expect((await submitText("pair-t", ["word", "baseline", 0], "wrong")).exit).toBe(0)
      const before = storedFiles("pair-t")
      // The signal arrived before the grading stored anything: the submissions stay open.
      const early = await grade("pair-t", { signal: AbortSignal.abort() })
      expect(early.exit).toBe(3)
      expect(early.data.failure_code).toBe("EXTERNAL_PAIRED_GRADING_STOPPED")
      expect(storedFiles("pair-t")).toEqual(before)
      expect((await submitText("pair-t", ["word", "candidate", 0], "right")).exit).toBe(0)

      // The signal arrives when the slots are closed and no row is graded yet.
      const controller = new AbortController()
      storage.beforeWrite = (path) => {
        if (path.endsWith("grading-started.json")) controller.abort()
      }
      const stopped = await grade("pair-t", { signal: controller.signal })
      storage.beforeWrite = undefined
      expect(stopped.exit).toBe(3)
      expect(stopped.data.failure_code).toBe("EXTERNAL_PAIRED_GRADING_STOPPED")
      expect(existsSync(stored("pair-t", "grading-started.json"))).toBe(true)
      expect(existsSync(stored("pair-t", "report.json"))).toBe(false)

      const graded = await grade("pair-t")
      expect(graded.exit).toBe(0)
      expect(rowOf(graded.data, ["word", "baseline", 0])).toMatchObject({ value: 0 })
      expect(rowOf(graded.data, ["word", "candidate", 0])).toMatchObject({ value: 1 })
      expect(fake.calls()).toEqual([])
    },
    LONG,
  )

  it(
    "writes no report when the stop arrives while the last row is judged",
    async () => {
      const judging = join(work, "judging")
      const released = join(work, "released")
      // This verifier tells the test that it judges a submission, and waits for the stop.
      const waiting = `const fs = require("node:fs"); const r = JSON.parse(fs.readFileSync(0, "utf8")); if (r.slot_kind === "subject") { fs.writeFileSync(${JSON.stringify(judging)}, ""); const cell = new Int32Array(new SharedArrayBuffer(4)); for (let turn = 0; turn < 2000 && !fs.existsSync(${JSON.stringify(released)}); turn += 1) Atomics.wait(cell, 0, 0, 10) } const value = r.task.assistant_output === r.material.private_material; ${response}`
      const plan = planOf("pair-l", [repoCase(), { ...textCase, verifier_source: waiting }])
      expect((await seal(plan)).exit).toBe(0)
      // The last planned slot: no later row can notice the stop.
      const last: SlotName = ["word", "candidate", 1]
      expect((await submitText("pair-l", last, "right")).exit).toBe(0)

      const controller = new AbortController()
      const watch = setInterval(() => {
        if (!existsSync(judging) || controller.signal.aborted) return
        controller.abort()
        writeFileSync(released, "")
      }, 10)
      const stopped = await grade("pair-l", { signal: controller.signal }).finally(() =>
        clearInterval(watch),
      )
      expect(stopped.exit).toBe(3)
      expect(stopped.data.failure_code).toBe("EXTERNAL_PAIRED_GRADING_STOPPED")
      expect(existsSync(stored("pair-l", "report.json"))).toBe(false)

      const graded = await grade("pair-l")
      expect(graded.exit).toBe(0)
      expect(rowOf(graded.data, last)).toMatchObject({ status: "observed", value: 1 })
    },
    LONG,
  )
})

const commonPolicy = {
  schema: "goppi_eosa.paired_binary_common_policy.v1",
  method: "paired_case_mean_percentile_sign_flip.v1",
  alpha: 0.05,
  case_order: "utf8_bytewise_ascending",
  independent_units: true,
  sign_flip_invariance: true,
  fixed_sample: true,
  pre_outcome_uniform_sampling: true,
  bootstrap_replicates: 64,
  bootstrap_indices: Array.from({ length: 64 }, (_, index) => [index % 2, (index >> 1) % 2]),
  max_work: 1_000_000,
}

describe("what paired-submit refuses of a repo_head submission", () => {
  const slot: SlotName = ["calc", "candidate", 0]
  let fixture: RepoHeadFixture

  beforeEach(async () => {
    expect((await seal(planOf("pair-r"))).exit).toBe(0)
    fixture = repositoryBundle(work, repository(`${HIDDEN}\n`))
    await writeFile(join(root, "right.bundle"), fixture.bundle, { mode: 0o600 })
  })
  /** Nothing of the refused submission is stored, and nothing ran. */
  async function expectOpenSlot() {
    expect(storedFiles("pair-r")).toEqual(["seal.json"])
    expect(fake.calls()).toEqual([])
  }

  it("refuses a bundle with another hash before Git reads it, and stores nothing", async () => {
    await writeFile(join(root, "other.bundle"), Buffer.concat([fixture.bundle, Buffer.from("x")]), {
      mode: 0o600,
    })
    // Without a usable Git, only a refusal that comes before Git can be this one.
    host.gitAbsent = true
    const refused = await submitFile("pair-r", slot, repoHeadFile(slot, fixture), "other.bundle")
    expect(refused.exit).toBe(3)
    expect(refused.data.failure_code).toBe("EXTERNAL_PAIRED_BUNDLE_DIGEST_MISMATCH")
    // The refusal does not state the hash that Goppi computed.
    expect(refused.data.remediation).not.toMatch(/[a-f0-9]{64}/u)
    await expectOpenSlot()

    // The declared bundle is not stored either when no Git can read it.
    const unread = await submitFile("pair-r", slot, repoHeadFile(slot, fixture), "right.bundle")
    expect(unread.data.failure_code).toBe("EXTERNAL_PAIRED_BUNDLE_READ_UNAVAILABLE")
    await expectOpenSlot()

    host.gitAbsent = false
    const accepted = await submitFile("pair-r", slot, repoHeadFile(slot, fixture), "right.bundle")
    expect(accepted.exit).toBe(0)
    expect(storedFiles("pair-r")).toEqual(["seal.json", "submissions/calc-candidate-0.json"])
    // The one file of the slot holds the bundle, and no submitted byte ran.
    const capture = JSON.parse(await readFile(slotFile("pair-r", slot), "utf8"))
    expect(capture).toMatchObject({
      status: "submitted",
      artifact_kind: "repo_head",
      answer: null,
      repo_head: {
        commit: fixture.commit,
        bundle_digest: fixture.bundle_digest,
        build_script: "build.sh",
        bundle_bytes: fixture.bundle.byteLength,
        refusal: null,
        bundle: fixture.bundle.toString("base64"),
      },
    })
    expect(fake.calls()).toEqual([])
  })

  it("refuses a repo_head file without a bundle, and a bundle that it cannot read", async () => {
    const missing = await submitFile("pair-r", slot, repoHeadFile(slot, fixture))
    expect(missing.exit).toBe(3)
    expect(missing.data.failure_code).toBe("EXTERNAL_PAIRED_BUNDLE_REQUIRED")

    await writeFile(join(root, "open.bundle"), fixture.bundle, { mode: 0o644 })
    await writeFile(join(root, "large.bundle"), "", { mode: 0o600 })
    await truncate(join(root, "large.bundle"), 32 * 1024 * 1024 + 1)
    // A file of exactly 32 MiB is not too large: the next check, of its hash, refuses it.
    await writeFile(join(root, "limit.bundle"), "", { mode: 0o600 })
    await truncate(join(root, "limit.bundle"), 32 * 1024 * 1024)
    for (const [bundle, code] of [
      ["absent.bundle", "EXTERNAL_PAIRED_BUNDLE_UNREADABLE"],
      ["open.bundle", "EXTERNAL_PAIRED_BUNDLE_UNREADABLE"],
      ["../outside.bundle", "EXTERNAL_PAIRED_BUNDLE_UNREADABLE"],
      ["large.bundle", "EXTERNAL_PAIRED_BUNDLE_TOO_LARGE"],
      ["limit.bundle", "EXTERNAL_PAIRED_BUNDLE_DIGEST_MISMATCH"],
    ] as const) {
      const refused = await submitFile("pair-r", slot, repoHeadFile(slot, fixture), bundle)
      expect(refused.exit).toBe(3)
      expect(refused.data.failure_code).toBe(code)
      expect(refused.data.remediation).toContain(
        "This command stored nothing. If the slot was empty, it is still open.",
      )
    }
    await expectOpenSlot()

    // The same file is accepted when only its owner can read it.
    await chmod(join(root, "open.bundle"), 0o600)
    expect(
      (await submitFile("pair-r", slot, repoHeadFile(slot, fixture), "open.bundle")).exit,
    ).toBe(0)
  })

  it("refuses a file that does not hold the commit as a bundle of HEAD, and stores nothing", async () => {
    // The hash of each file is the declared one, so only the read of the bundle can refuse it.
    const submitBytes = async (name: string, bundle: Buffer, commit = fixture.commit) => {
      await writeFile(join(root, name), bundle, { mode: 0o600 })
      const bundle_digest = `sha256:${createHash("sha256").update(bundle).digest("hex")}`
      return submitFile(
        "pair-r",
        slot,
        repoHeadFile(slot, { ...fixture, bundle, commit, bundle_digest }),
        name,
      )
    }
    // The same commit under a branch name, which `git bundle create <file> main` writes.
    fixtureGit(fixture.repository, ["bundle", "create", join(work, "branch.bundle"), "main"])
    for (const [name, bundle, commit, reason] of [
      ["text.bundle", Buffer.from("not a bundle\n"), fixture.commit, "bundle_header_unsupported"],
      [
        "branch.bundle",
        await readFile(join(work, "branch.bundle")),
        fixture.commit,
        "bundle_header_unsupported",
      ],
      // The pack ends after its first bytes.
      ["cut.bundle", fixture.bundle.subarray(0, 80), fixture.commit, "bundle_unreadable"],
      ["other.bundle", fixture.bundle, "c".repeat(40), "commit_missing"],
    ] as const) {
      const refused = await submitBytes(name, bundle, commit)
      expect(refused.exit).toBe(3)
      expect(refused.data.failure_code).toBe("EXTERNAL_PAIRED_BUNDLE_INVALID")
      expect(refused.data.remediation).toContain(`${reason}.`)
      expect(refused.data.remediation).toContain(
        "This command stored nothing. If the slot was empty, it is still open.",
      )
      await expectOpenSlot()
    }

    // The slot is open: the bundle of the commit is then taken.
    expect((await submitBytes("right.bundle", fixture.bundle)).exit).toBe(0)
  })

  it("refuses an artifact of the kind that the case does not take, and a bundle for a text", async () => {
    const text = await submitText("pair-r", slot, "right")
    expect(text.exit).toBe(3)
    expect(text.data.failure_code).toBe("EXTERNAL_PAIRED_ARTIFACT_KIND_MISMATCH")
    const wordSlot: SlotName = ["word", "candidate", 0]
    const head = await submitFile(
      "pair-r",
      wordSlot,
      repoHeadFile(wordSlot, fixture),
      "right.bundle",
    )
    expect(head.exit).toBe(3)
    expect(head.data.failure_code).toBe("EXTERNAL_PAIRED_ARTIFACT_KIND_MISMATCH")
    await writeFile(
      join(root, "text.json"),
      JSON.stringify({
        schema: "goppi.external_paired_submission.v1",
        artifact_kind: "final_answer",
        answer: "right",
      }),
      { mode: 0o600 },
    )
    const extra = await cli([
      ...slotArgs("pair-r", wordSlot),
      "--input",
      "text.json",
      "--bundle",
      "right.bundle",
    ])
    expect(extra.exit).toBe(3)
    expect(extra.data.failure_code).toBe("EXTERNAL_PAIRED_BUNDLE_UNEXPECTED")
    await expectOpenSlot()
    // An option given twice is a usage error.
    const twice = await cli([
      ...slotArgs("pair-r", slot),
      "--input",
      "text.json",
      "--bundle",
      "right.bundle",
      "--bundle",
      "right.bundle",
    ])
    expect(twice.exit).toBe(3)
    expect(twice.data.failure_code).toBe("LOCAL_COMMAND_INPUT_INVALID")
    await expectOpenSlot()

    // A text record in a plan that has a repo_head case keeps its earlier keys.
    expect((await submitText("pair-r", wordSlot, "right")).exit).toBe(0)
    expect(
      Object.keys(JSON.parse(await readFile(slotFile("pair-r", wordSlot), "utf8"))).sort(),
    ).toEqual(
      [
        ...["answer", "arm", "artifact_kind", "authentication_tag", "case_id", "content_digest"],
        ...["execution", "plan_digest", "repeat_index", "schema", "status", "tool"],
      ].sort(),
    )
  })

  it(
    "records a bundle that the static read refuses, with its reason, and builds nothing",
    async () => {
      // A tree with a symbolic link, which Goppi never writes to a host or a workspace.
      const linked = treeBundle(work, (repo) => [
        `100755 blob ${blob(repo, BUILD)}\tbuild.sh`,
        `120000 blob ${blob(repo, "/etc/passwd")}\tsecret`,
      ])
      await writeFile(join(root, "linked.bundle"), linked.bundle, { mode: 0o600 })
      const execution = {
        provenance: "operator_declared_unverified",
        cost: { currency: "USD", amount: 1.5 },
      }
      const refused = await submitFile(
        "pair-r",
        slot,
        { ...repoHeadFile(slot, linked), execution },
        "linked.bundle",
      )
      expect(refused.exit).toBe(3)
      expect(refused.data.failure_code).toBe("EXTERNAL_PAIRED_REPO_HEAD_REFUSED")
      expect(refused.data.remediation).toContain("tree_entry_unsupported")
      const capture = JSON.parse(await readFile(slotFile("pair-r", slot), "utf8"))
      expect(capture).toMatchObject({
        status: "format_error",
        artifact_kind: "repo_head",
        repo_head: { refusal: "tree_entry_unsupported", bundle: null },
        tool,
      })
      // The slot is closed: the right repository is not accepted in it afterwards.
      const again = await submitFile("pair-r", slot, repoHeadFile(slot, fixture), "right.bundle")
      expect(again.exit).toBe(3)
      expect(again.data.failure_code).toBe("IMMUTABLE_CONFLICT")

      // A file that is not a submission is a format error of a repo_head case too.
      const other: SlotName = ["calc", "baseline", 0]
      const invalid = await submitFile("pair-r", other, "{not json", "right.bundle")
      expect(invalid.data.failure_code).toBe("EXTERNAL_PAIRED_SUBMISSION_FORMAT_INVALID")

      // No submitted slot needs Docker, so the grading does not ask for it.
      const graded = await grade("pair-r", { dockerExecutable: join(work, "no-docker") })
      expect(graded.exit).toBe(0)
      expect(rowOf(graded.data, slot)).toMatchObject({
        status: "format_error",
        value: null,
        grader_isolation: "prompt_only",
        repo_head: {
          cause: "submission",
          reason: "tree_entry_unsupported",
          control: null,
          submission: null,
        },
      })
      expect(rowOf(graded.data, other)).toMatchObject({
        status: "format_error",
        repo_head: { cause: "submission", reason: "submission_format_invalid" },
      })
      expect(graded.data.counts).toMatchObject({ format_error: 2, build_failure: 0 })
      // Goppi read the file of the refused repository, so its declared cost counts. It could not
      // read the other file.
      expect(rowOf(graded.data, slot)).toMatchObject({ tool, execution })
      expect(graded.data.cost_declarations).toEqual({ declared: 1, no_cost: 1 })
      // No submission was accepted, so there is no tool to compare.
      expect(graded.data).not.toHaveProperty("tool_comparison")
      expect(fake.calls()).toEqual([])
    },
    LONG,
  )
})

describe("what paired-seal and paired-grade need for a repo_head case", () => {
  it("seals a v2 file with no repo_head case as the v1 plan, and refuses a repo_head case in v1", async () => {
    const text = JSON.parse(
      await readFile(
        new URL("../fixtures/external-paired/text-plan.json", import.meta.url),
        "utf8",
      ),
    )
    const pinned = JSON.parse(
      await readFile(
        new URL("../fixtures/external-paired/text-report.json", import.meta.url),
        "utf8",
      ),
    )
    expect(text.schema).toBe("goppi.external_paired_plan.v1")
    const sealed = await seal({ ...text, schema: "goppi.external_paired_plan.v2" })
    expect(sealed.exit).toBe(0)
    // The digest is the one that the pinned report of the v1 plan holds.
    expect(sealed.data.plan_digest).toBe(pinned.plan_digest)
    const sealedPlan = JSON.parse(await readFile(stored(text.id, "seal.json"), "utf8")).plan
    expect(sealedPlan.schema).toBe("goppi.external_paired_plan.v1")

    const inV1 = await seal({ ...planOf("pair-v1"), schema: "goppi.external_paired_plan.v1" })
    expect(inV1.exit).toBe(3)
    expect(inV1.data.failure_code).toBe("LOCAL_COMMAND_INPUT_INVALID")
    expect(storedFiles("pair-v1")).toEqual([])
  })

  it("seals the defaults of a repo_head case, and refuses a control that a submission could not be", async () => {
    const { limits: _limits, ...withoutLimits } = repoCase()
    expect((await seal(planOf("pair-d", [withoutLimits, textCase]))).exit).toBe(0)
    const sealedPlan = JSON.parse(await readFile(stored("pair-d", "seal.json"), "utf8")).plan
    expect(sealedPlan.schema).toBe("goppi.external_paired_plan.v2")
    expect(sealedPlan.cases[0].limits).toMatchObject({
      build_timeout_ms: 600_000,
      exercise_timeout_ms: 60_000,
      pids: 256,
    })

    for (const [files, reason] of [
      [[{ path: "build.sh", text: BUILD }], "build_script_not_executable"],
      [[{ path: "other.sh", text: BUILD, executable: true }], "build_script_missing"],
      [
        [
          { path: "build.sh", text: BUILD, executable: true },
          { path: ".git/config", text: "x" },
        ],
        "tree_entry_unsupported",
      ],
    ] as const) {
      const refused = await seal(
        planOf("pair-c", [
          repoCase({ control_submission: { build_script: "build.sh", files } }),
          textCase,
        ]),
      )
      expect(refused.exit).toBe(3)
      expect(refused.data.failure_code).toBe("EXTERNAL_PAIRED_CONTROL_SUBMISSION_INVALID")
      expect(refused.data.remediation).toContain(reason)
    }
    expect(storedFiles("pair-c")).toEqual([])
  })

  it(
    "refuses to grade when Git, Docker or the sealed image is absent, and leaves the submissions open",
    async () => {
      expect((await seal(planOf("pair-r"))).exit).toBe(0)
      const slot: SlotName = ["calc", "candidate", 0]
      expect((await submitRepository("pair-r", slot, repository(`${HIDDEN}\n`))).exit).toBe(0)
      const before = storedFiles("pair-r")
      /** The check refused: no mark closes the submissions, and no slot got a closing record. */
      const expectOpen = (refused: Awaited<ReturnType<typeof grade>>, code: string) => {
        expect(refused.exit).toBe(3)
        expect(refused.data.failure_code).toBe(code)
        expect(existsSync(stored("pair-r", "submissions-closed.json"))).toBe(false)
        expect(storedFiles("pair-r")).toEqual(before)
      }

      expectOpen(
        await grade("pair-r", { dockerExecutable: join(work, "no-docker") }),
        "EXTERNAL_PAIRED_DOCKER_UNAVAILABLE",
      )
      fake.configure({ faults: [{ match: "^version", exit: 1, stderr: "Cannot connect" }] })
      expectOpen(await grade("pair-r"), "EXTERNAL_PAIRED_DOCKER_UNAVAILABLE")
      fake.configure({ images: {} })
      const noImage = await grade("pair-r")
      expectOpen(noImage, "EXTERNAL_PAIRED_IMAGE_UNAVAILABLE")
      expect(noImage.data.remediation).toContain(`Image: ${FAKE_IMAGE}.`)
      // The image is present under another repository digest only.
      fake.configure({
        images: {
          [FAKE_IMAGE]: { id: `sha256:${"cd".repeat(32)}`, repoDigests: ["other@sha256:00"] },
        },
      })
      expectOpen(await grade("pair-r"), "EXTERNAL_PAIRED_IMAGE_UNAVAILABLE")
      fake.configure({})
      host.gitAbsent = true
      expectOpen(await grade("pair-r"), "EXTERNAL_PAIRED_GIT_UNAVAILABLE")
      host.gitAbsent = false
      expect(fake.calls().filter((call) => call[0] === "create")).toEqual([])

      // The submissions are open: a text and a repository are still taken, and then graded.
      expect((await submitText("pair-r", ["word", "candidate", 0], "right")).exit).toBe(0)
      const other: SlotName = ["calc", "baseline", 0]
      expect((await submitRepository("pair-r", other, repository("4\n"))).exit).toBe(0)

      const graded = await grade("pair-r")
      expect(graded.exit).toBe(0)
      expect(existsSync(stored("pair-r", "submissions-closed.json"))).toBe(true)
      expect(rowOf(graded.data, slot)).toMatchObject({ status: "observed", value: 1 })
      expect(rowOf(graded.data, other)).toMatchObject({ status: "observed", value: 0 })
      expect(rowOf(graded.data, ["word", "candidate", 0])).toMatchObject({ value: 1 })
    },
    LONG,
  )

  it(
    "builds a repository that was stored while the grading closed the slots, and checks Docker for it then",
    async () => {
      expect((await seal(planOf("pair-r"))).exit).toBe(0)
      const slot: SlotName = ["calc", "candidate", 0]
      // The grading read every slot as empty. The submission passes its check before the mark is
      // stored, and it is stored before its slot gets a closing record.
      const submitBeforeTheMark = () => {
        storage.beforeWrite = async (path) => {
          if (!path.endsWith("submissions-closed.json")) return
          storage.beforeWrite = undefined
          expect((await submitRepository("pair-r", slot, repository(`${HIDDEN}\n`))).exit).toBe(0)
        }
      }
      submitBeforeTheMark()
      // No slot needed Docker when the grading started, so its check comes after the mark.
      const refused = await grade("pair-r", { dockerExecutable: join(work, "no-docker") })
      expect(refused.exit).toBe(3)
      expect(refused.data.failure_code).toBe("EXTERNAL_PAIRED_DOCKER_UNAVAILABLE")
      expect(existsSync(stored("pair-r", "report.json"))).toBe(false)
      expect(existsSync(stored("pair-r", "submissions-closed.json"))).toBe(true)
      expect(JSON.parse(await readFile(slotFile("pair-r", slot), "utf8")).status).toBe("submitted")

      // With Docker, the next grading builds and judges the stored repository.
      const graded = await grade("pair-r")
      expect(graded.exit).toBe(0)
      expect(rowOf(graded.data, slot)).toMatchObject({
        status: "observed",
        value: 1,
        grader_isolation: "unreadable",
      })
      expect(rowOf(graded.data, ["calc", "baseline", 0])).toMatchObject({ status: "missing" })
      expect(fake.leftovers()).toEqual({ containers: [], volumes: [] })
    },
    LONG,
  )

  it(
    "takes no repo_head submission after a grading closed the slot, and leaves no file of it",
    async () => {
      expect((await seal(planOf("pair-r"))).exit).toBe(0)
      const slot: SlotName = ["calc", "candidate", 0]
      // A grading closes the slot after the submission passed its own checks.
      storage.beforeWrite = async (path) => {
        if (!path.endsWith("submissions/calc-candidate-0.json")) return
        storage.beforeWrite = undefined
        expect((await grade("pair-r")).exit).toBe(0)
      }
      const late = await submitRepository("pair-r", slot, repository(`${HIDDEN}\n`))
      expect(late.exit).toBe(3)
      expect(late.data.failure_code).toBe("EXTERNAL_PAIRED_GRADING_STARTED")
      // Only the files of the grading are stored. The slot holds the closing record.
      expect(storedFiles("pair-r")).toEqual(
        [
          "common-input.json",
          "grading-started.json",
          "pair-binary-input.json",
          "report.json",
          "seal.json",
          "submissions-closed.json",
          ...["calc", "word"].flatMap((caseId) =>
            ["baseline", "candidate"].flatMap((arm) =>
              [0, 1].map((repeat) => `submissions/${caseId}-${arm}-${repeat}.json`),
            ),
          ),
        ].sort(),
      )
      const closing = await readFile(slotFile("pair-r", slot), "utf8")
      expect(JSON.parse(closing)).toMatchObject({ status: "not_submitted", artifact_kind: null })
      expect(closing).not.toContain("repo_head")

      // After the report, a submission is refused before Goppi reads its bundle.
      const later = await submitRepository("pair-r", ["calc", "baseline", 0], repository("4\n"))
      expect(later.data.failure_code).toBe("EXTERNAL_PAIRED_ALREADY_GRADED")
      expect(fake.calls()).toEqual([])
    },
    LONG,
  )

  it(
    "builds nothing from a record that changed after the grading recorded its hash",
    async () => {
      expect((await seal(planOf("pair-r"))).exit).toBe(0)
      const slot: SlotName = ["calc", "candidate", 0]
      expect((await submitRepository("pair-r", slot, repository(`${HIDDEN}\n`))).exit).toBe(0)
      const original = await readFile(slotFile("pair-r", slot), "utf8")
      // Another bundle is put into the record when the grading has read every slot.
      storage.beforeWrite = async (path) => {
        if (!path.endsWith("grading-started.json")) return
        storage.beforeWrite = undefined
        const record = JSON.parse(original)
        const other = repositoryBundle(work, repository("4\n"))
        record.repo_head.bundle = other.bundle.toString("base64")
        await writeFile(slotFile("pair-r", slot), `${canonicalJson(record)}\n`)
      }
      const refused = await grade("pair-r")
      expect(refused.exit).toBe(3)
      expect(refused.data.failure_code).toBe("EXTERNAL_PAIRED_CHANGED_DURING_GRADING")
      expect(refused.data.remediation).toContain("case calc, candidate, repeat 0")
      expect(existsSync(stored("pair-r", "report.json"))).toBe(false)
      // Nothing of the changed record ran, and nothing of the control either.
      expect(programs()).toEqual([])

      // With the original record back, the same grading ends.
      await writeFile(slotFile("pair-r", slot), original)
      const graded = await grade("pair-r")
      expect(graded.exit).toBe(0)
      expect(rowOf(graded.data, slot)).toMatchObject({ status: "observed", value: 1 })
    },
    LONG,
  )
})

describe("the synthetic repo_head example", () => {
  const script = fileURLToPath(
    new URL("../../examples/external-repo-head/make-synthetic-project.mjs", import.meta.url),
  )
  const slots = ["sum-baseline-0", "sum-candidate-0", "product-baseline-0", "product-candidate-0"]

  it("refuses an image that is not named by a repository digest", () => {
    expect(() =>
      execFileSync(process.execPath, [script, join(work, "trial"), "--image", "node:26-slim"], {
        stdio: "pipe",
      }),
    ).toThrow(/Usage: node make-synthetic-project\.mjs/u)
    expect(existsSync(join(work, "trial"))).toBe(false)
  })

  it(
    "makes a plan that Goppi seals and four repositories that Goppi takes without running them",
    async () => {
      const printed = execFileSync(
        process.execPath,
        [script, join(work, "trial"), "--image", FAKE_IMAGE],
        { encoding: "utf8" },
      )
      // The trial is its own project.
      root = join(work, "trial/project")
      expect((await cli(["paired-seal", "--spec", "plan.json"])).exit).toBe(0)
      for (const slot of slots) {
        const [caseId, arm] = slot.split("-") as [string, "baseline" | "candidate"]
        const args = [
          ...slotArgs("repo-head-example", [caseId, arm, 0]),
          ...["--input", `${slot}.json`, "--bundle", `${slot}.bundle`],
        ]
        // The example prints the command that this test runs.
        expect(printed).toContain(`goppi assessment ${args.join(" ")} --human`)
        const taken = await cli(args)
        expect(taken.exit).toBe(0)
        expect(taken.data).toMatchObject({ status: "submitted", verdict_disclosed: false })
      }
      expect(fake.calls()).toEqual([])

      // What the files of the example do, without Goppi and without a container: the build and
      // the two programs run here as plain shell, and the sealed verifier judges what they print.
      const plan = JSON.parse(await readFile(join(root, "plan.json"), "utf8"))
      const judge = (item: { verifier_source: string; private_material: string }, seen: string) =>
        JSON.parse(
          execFileSync(process.execPath, ["-e", item.verifier_source], {
            encoding: "utf8",
            input: JSON.stringify({
              request_digest: "sha256:request",
              verifier: { runtime_digest: "sha256:runtime" },
              material: { private_material: item.private_material },
              task: { assistant_output: seen },
            }),
          }),
        ).outcome.value
      for (const item of plan.cases) {
        expect(judge(item, item.control_fail_observation)).toBe(false)
        for (const arm of ["baseline", "candidate"]) {
          const repository = join(work, "trial/repositories", `${item.case_id}-${arm}`)
          execFileSync("sh", ["build.sh"], { cwd: repository })
          const exercises = item.exercises.map((exercise: { id: string; stdin: string }) => ({
            id: exercise.id,
            exit_code: 0,
            signal: null,
            stdout_base64: execFileSync("sh", ["out/answer"], {
              cwd: repository,
              input: exercise.stdin,
            }).toString("base64"),
            stderr_base64: "",
          }))
          const seen = canonicalJson({ schema: "goppi.repo_head_observation.v1", exercises })
          expect(judge(item, seen)).toBe(arm === "candidate")
        }
      }
    },
    LONG,
  )
})
