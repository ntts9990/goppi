import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readdirSync } from "node:fs"
import { chmod, cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it, vi } from "vitest"
import { refuseLiveCommand } from "../../src/application/live-command.js"
import { createLocalCommandPort } from "../../src/application/live-execution/command.js"
import { sealNativeAa } from "../../src/application/local-aa/native-authentication.js"
import {
  ExternalPairedSealSchema,
  graderIsolationFromObservation,
} from "../../src/application/offline-assessment/external-paired.js"
import { createApplicationCommandService } from "../../src/application/orchestration/command-service.js"
import { runCli } from "../../src/cli/run.js"

/** Lets a test act right before a stored file is written, or fail that write. */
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

const roots: string[] = []
afterEach(async () => {
  storage.beforeWrite = undefined
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

const verifier = `const fs = require("node:fs"); const r = JSON.parse(fs.readFileSync(0, "utf8")); process.stdout.write(JSON.stringify({schema:"goppi.assessment_verifier_response.v1",request_digest:r.request_digest,verifier_runtime_digest:r.verifier.runtime_digest,outcome:{kind:"binary",value:r.task.assistant_output===r.material.private_material}}))`
const makePlan = () => ({
  schema: "goppi.external_paired_plan.v1",
  id: "pair-a",
  baseline_commit: "a".repeat(40),
  candidate_commit: "b".repeat(40),
  repeats: 2,
  cases: ["one", "two"].map((case_id) => ({
    case_id,
    instruction: "Write the exact answer.",
    private_material: case_id,
    verifier_source: verifier,
    control_pass: case_id,
    control_fail: "wrong",
  })),
})

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "goppi-external-paired-"))
  roots.push(root)
  const spec = join(root, "plan.json")
  await writeFile(spec, JSON.stringify(makePlan()), { mode: 0o600 })
  return { root, spec }
}

async function cli(root: string, args: string[]) {
  let stdout = "",
    stderr = ""
  const exit = await runCli(
    ["assessment", ...args, "--json"],
    {
      cwd: root,
      env: {},
      platform: process.platform,
      nodeVersion: process.version,
      stdout: (text) => {
        stdout += text
      },
      stderr: (text) => {
        stderr += text
      },
    },
    createApplicationCommandService({
      executeLiveCommand: refuseLiveCommand,
      executeLocalCommand: createLocalCommandPort({}),
    }),
  )
  return { exit, data: stdout ? JSON.parse(stdout).data : null, stderr }
}

async function submit(root: string, caseId: string, arm: string, repeat: number, payload: unknown) {
  const path = join(root, `input-${caseId}-${arm}-${repeat}.json`)
  await writeFile(path, JSON.stringify(payload), { mode: 0o600 })
  return cli(root, [
    "paired-submit",
    "--assessment",
    "pair-a",
    "--case",
    caseId,
    "--arm",
    arm,
    "--repeat",
    String(repeat),
    "--input",
    path.slice(root.length + 1),
  ])
}

type Submitted = Awaited<ReturnType<typeof cli>>
const answer = (value: string, artifact_kind: "final_answer" | "patch" = "final_answer") => ({
  schema: "goppi.external_paired_submission.v1",
  artifact_kind,
  answer: value,
})

describe("external paired assessment", () => {
  it("seals two cases and two repeats, captures answers without verdicts, then grades primary pairs", async () => {
    const { root } = await setup()
    expect((await cli(root, ["paired-seal", "--spec", "plan.json"])).exit).toBe(0)
    expect(
      JSON.parse(await readFile(join(root, ".goppi/external-paired/pair-a/seal.json"), "utf8"))
        .grader_isolation,
    ).toBe("prompt_only")
    for (const caseId of ["one", "two"])
      for (const arm of ["baseline", "candidate"])
        for (const repeat of [0, 1]) {
          const submitted = await submit(
            root,
            caseId,
            arm,
            repeat,
            answer(
              arm === "candidate" ? caseId : "wrong",
              caseId === "two" ? "patch" : "final_answer",
            ),
          )
          expect(submitted.exit).toBe(0)
          expect(submitted.data).toMatchObject({ status: "submitted", verdict_disclosed: false })
          expect(JSON.stringify(submitted.data)).not.toContain("pass")
        }
    const graded = await cli(root, ["paired-grade", "--assessment", "pair-a"])
    expect(graded.exit).toBe(0)
    expect(graded.data).toMatchObject({
      evidence_grade: "external_submission",
      grader_isolation: "prompt_only",
      human_review: "required",
      counts: { observed: 8, missing: 0, format_error: 0, grader_failure: 0 },
      common_input: {
        schema: "goppi_eosa.paired_binary_common_input.v2",
        source: "external",
        one_means: "pass",
        mixed_order_kept: null,
        additional_repeat_slots_excluded: 4,
      },
    })
    expect(graded.data.common_input.cases).toEqual([
      {
        case_id: "one",
        baseline: { run: null, status: "observed", value: 0 },
        candidate: { run: null, status: "observed", value: 1 },
      },
      {
        case_id: "two",
        baseline: { run: null, status: "observed", value: 0 },
        candidate: { run: null, status: "observed", value: 1 },
      },
    ])
    const stored = JSON.parse(
      await readFile(join(root, ".goppi/external-paired/pair-a/report.json"), "utf8"),
    )
    expect(stored.content_digest).toBe(graded.data.content_digest)
    expect(stored.common_input_digest).toMatch(/^sha256:/u)
    expect(stored.pair_binary_input_digest).toMatch(/^sha256:/u)
    expect((await cli(root, ["paired-show", "--assessment", "pair-a"])).data.content_digest).toBe(
      graded.data.content_digest,
    )
    expect((await cli(root, ["paired-grade", "--assessment", "pair-a"])).data.content_digest).toBe(
      graded.data.content_digest,
    )
    const eosaInput = JSON.parse(await readFile(graded.data.pair_binary_input_path, "utf8"))
    expect(eosaInput).toMatchObject({
      schema: "paired_binary_input.v1",
      metadata: { evidence_grade: "external_submission", grader_isolation: "prompt_only" },
      primary_case_ids: ["one", "two"],
    })
    expect(eosaInput.planned_slots).toHaveLength(8)
    expect(eosaInput.slot_records).toHaveLength(8)
    const commonInput = JSON.parse(await readFile(graded.data.common_input_path, "utf8"))
    expect(commonInput).toEqual(graded.data.common_input)
    const policyFixture = JSON.parse(
      await readFile(
        new URL("../../fixtures/statistics-contract/common-12-v1.json", import.meta.url),
        "utf8",
      ),
    )
    const policy = {
      ...policyFixture.policy,
      bootstrap_indices: Array.from({ length: 64 }, (_, index) => (index % 2 ? [0, 1] : [1, 0])),
      max_work: 1000,
    }
    const policyPath = join(root, "policy.json")
    await writeFile(policyPath, JSON.stringify(policy), { mode: 0o600 })
    let stdout = ""
    const statisticsExit = await runCli(
      [
        "run",
        "statistics-paired",
        "--input",
        graded.data.common_input_path,
        "--policy",
        policyPath,
        "--json",
      ],
      {
        cwd: root,
        env: {},
        platform: process.platform,
        nodeVersion: process.version,
        stdout: (value) => {
          stdout += value
        },
        stderr: () => {},
      },
    )
    expect(statisticsExit).toBe(0)
    expect(JSON.parse(stdout).data.result).toMatchObject({
      state: "measured",
      counts: { planned_cases: 2, complete_cases: 2, additional_repeat_slots_excluded: 4 },
    })
    expect((await submit(root, "one", "baseline", 0, answer("one"))).exit).toBe(3)
  })

  it("refuses missing, changed, and swapped eosa inputs during authenticated local inspection", async () => {
    const { root } = await setup()
    expect((await cli(root, ["paired-seal", "--spec", "plan.json"])).exit).toBe(0)
    const graded = await cli(root, ["paired-grade", "--assessment", "pair-a"])
    expect(graded.exit).toBe(0)
    const reportPath = join(root, ".goppi/external-paired/pair-a/report.json")
    const original = await readFile(reportPath, "utf8")
    const repeated = original.replace(
      '"mixed_order_kept":null',
      '"mixed_order_kept":true,"mixed_order_kept":null',
    )
    expect(JSON.parse(repeated)).toEqual(JSON.parse(original))
    await writeFile(reportPath, repeated)
    expect((await cli(root, ["paired-show", "--assessment", "pair-a"])).exit).toBe(3)
    await writeFile(reportPath, original)
    expect((await cli(root, ["paired-show", "--assessment", "pair-a"])).exit).toBe(0)
    const commonPath = graded.data.common_input_path
    const pairPath = graded.data.pair_binary_input_path
    const common = await readFile(commonPath)
    const pair = await readFile(pairPath)
    await rm(commonPath)
    expect((await cli(root, ["paired-show", "--assessment", "pair-a"])).exit).toBe(3)
    await writeFile(commonPath, common, { mode: 0o600 })
    await writeFile(pairPath, Buffer.from(JSON.stringify({ schema: "paired_binary_input.v1" })), {
      mode: 0o600,
    })
    expect((await cli(root, ["paired-show", "--assessment", "pair-a"])).exit).toBe(3)
    await writeFile(pairPath, pair, { mode: 0o600 })
    await writeFile(commonPath, pair)
    await writeFile(pairPath, common)
    expect((await cli(root, ["paired-show", "--assessment", "pair-a"])).exit).toBe(3)
  })

  it("grades maximum and near-limit answer and patch captures", async () => {
    const { root } = await setup()
    expect((await cli(root, ["paired-seal", "--spec", "plan.json"])).exit).toBe(0)
    const maximumAnswerLength = 1_048_576 - Buffer.byteLength(JSON.stringify(answer("")))
    expect(
      (await submit(root, "one", "candidate", 0, answer("x".repeat(maximumAnswerLength)))).exit,
    ).toBe(0)
    expect((await submit(root, "one", "candidate", 1, answer("x".repeat(1_048_400)))).exit).toBe(0)
    expect(
      (await submit(root, "two", "candidate", 0, answer("x".repeat(1_048_400), "patch"))).exit,
    ).toBe(0)
    expect((await readFile(join(root, "input-one-candidate-0.json"))).byteLength).toBe(1_048_576)
    for (const [caseId, repeat] of [
      ["one", 0],
      ["one", 1],
      ["two", 0],
    ] as const) {
      const capture = await readFile(
        join(root, `.goppi/external-paired/pair-a/submissions/${caseId}-candidate-${repeat}.json`),
      )
      expect(capture.byteLength).toBeGreaterThan(1_048_576)
      expect(capture.byteLength).toBeLessThanOrEqual(1_050_624)
    }
    const graded = await cli(root, ["paired-grade", "--assessment", "pair-a"])
    expect(graded.exit).toBe(0)
    expect(graded.data.counts).toMatchObject({ observed: 3, missing: 5 })
  })

  it("keeps the external 1 MiB limit and preserves UTF-8 and escaped answer text", async () => {
    const { root } = await setup()
    expect((await cli(root, ["paired-seal", "--spec", "plan.json"])).exit).toBe(0)
    const tooLarge = answer("x".repeat(1_048_577))
    expect((await submit(root, "one", "candidate", 0, tooLarge)).exit).toBe(3)
    const unit = 'é\n"\\'
    const encodedUnitBytes = Buffer.byteLength(JSON.stringify(unit)) - 2
    const repeats = Math.floor(
      (1_048_576 - Buffer.byteLength(JSON.stringify(answer("", "patch")))) / encodedUnitBytes,
    )
    const mixed = unit.repeat(repeats)
    expect(Buffer.byteLength(JSON.stringify(answer(mixed, "patch")))).toBeLessThanOrEqual(1_048_576)
    expect(Buffer.byteLength(JSON.stringify(answer(mixed, "patch")))).toBeGreaterThan(1_048_560)
    expect((await submit(root, "two", "candidate", 0, answer(mixed, "patch"))).exit).toBe(0)
    const capture = JSON.parse(
      await readFile(
        join(root, ".goppi/external-paired/pair-a/submissions/two-candidate-0.json"),
        "utf8",
      ),
    )
    expect(capture.answer).toBe(mixed)
    const graded = await cli(root, ["paired-grade", "--assessment", "pair-a"])
    expect(graded.exit).toBe(0)
    expect(graded.data.counts).toMatchObject({ observed: 1, missing: 7 })
  })

  it("rejects oversized and altered stored capture records", async () => {
    const { root } = await setup()
    expect((await cli(root, ["paired-seal", "--spec", "plan.json"])).exit).toBe(0)
    expect((await submit(root, "one", "candidate", 0, answer("one"))).exit).toBe(0)
    const path = join(root, ".goppi/external-paired/pair-a/submissions/one-candidate-0.json")
    const original = await readFile(path)
    await writeFile(
      path,
      Buffer.concat([original, Buffer.alloc(1_050_625 - original.byteLength, 0x20)]),
    )
    const oversized = await cli(root, ["paired-grade", "--assessment", "pair-a"])
    expect(oversized.exit).toBe(3)
    expect(oversized.data.failure_code).toBe("ARTIFACT_TOO_LARGE")
    await writeFile(path, original.toString("utf8").replace('"answer":"one"', '"answer":"two"'))
    expect((await cli(root, ["paired-grade", "--assessment", "pair-a"])).exit).toBe(3)
  })

  it("rejects changed plans and score claims; separates format errors, missing slots and grader failures", async () => {
    const { root } = await setup()
    expect((await cli(root, ["paired-seal", "--spec", "plan.json"])).exit).toBe(0)
    const changes = [
      { ...makePlan(), repeats: 3 },
      { ...makePlan(), baseline_commit: "c".repeat(40) },
      { ...makePlan(), candidate_commit: "d".repeat(40) },
      {
        ...makePlan(),
        cases: makePlan().cases.map((item) => ({ ...item, instruction: "Changed." })),
      },
    ]
    for (const [index, changed] of changes.entries()) {
      const file = `changed-${index}.json`
      await writeFile(join(root, file), JSON.stringify(changed), { mode: 0o600 })
      expect((await cli(root, ["paired-seal", "--spec", file])).exit).toBe(3)
    }
    expect(
      (
        await submit(root, "one", "baseline", 0, {
          ...answer("one"),
          score: 1,
          passed: true,
          grader_isolation: "unreadable",
        })
      ).exit,
    ).toBe(3)
    const broken = {
      ...makePlan(),
      id: "pair-b",
      cases: makePlan().cases.map((item) => ({ ...item, verifier_source: "process.exit(1)" })),
    }
    await writeFile(join(root, "broken.json"), JSON.stringify(broken), { mode: 0o600 })
    expect((await cli(root, ["paired-seal", "--spec", "broken.json"])).exit).toBe(0)
    const path = join(root, "broken-answer.json")
    await writeFile(path, JSON.stringify(answer("one")), { mode: 0o600 })
    expect(
      (
        await cli(root, [
          "paired-submit",
          "--assessment",
          "pair-b",
          "--case",
          "one",
          "--arm",
          "candidate",
          "--repeat",
          "0",
          "--input",
          "broken-answer.json",
        ])
      ).exit,
    ).toBe(0)
    const first = await cli(root, ["paired-grade", "--assessment", "pair-a"])
    expect(first.data.counts).toMatchObject({ format_error: 1, missing: 7, grader_failure: 0 })
    expect(
      first.data.common_input.cases.flatMap((item: { baseline: unknown; candidate: unknown }) => [
        item.baseline,
        item.candidate,
      ]),
    ).toContainEqual({ status: "endpoint_failure", reason: "agent_answer", run: null })
    const second = await cli(root, ["paired-grade", "--assessment", "pair-b"])
    expect(second.data.counts).toMatchObject({ format_error: 0, missing: 7, grader_failure: 1 })
  })

  it("uses strong isolation values only for Goppi checked observations", () => {
    const observations = [
      {
        input: {
          checked_by_goppi: true,
          candidate_can_execute: true,
          candidate_can_read_grader: false,
          candidate_can_read_cases: true,
        },
        expected: "execute_only",
      },
      {
        input: {
          checked_by_goppi: true,
          candidate_can_execute: false,
          candidate_can_read_grader: false,
          candidate_can_read_cases: false,
        },
        expected: "unreadable",
      },
      {
        input: {
          checked_by_goppi: true,
          candidate_can_execute: true,
          candidate_can_read_grader: true,
          candidate_can_read_cases: true,
        },
        expected: "prompt_only",
      },
      {
        input: {
          checked_by_goppi: false,
          candidate_can_execute: false,
          candidate_can_read_grader: false,
          candidate_can_read_cases: false,
        },
        expected: "prompt_only",
      },
    ] as const
    for (const { input, expected } of observations) {
      const isolation = graderIsolationFromObservation(input)
      expect(isolation).toBe(expected)
      const sealed = sealNativeAa(
        ExternalPairedSealSchema,
        "external-paired-seal",
        {
          schema: "goppi.external_paired_seal.v1",
          plan: makePlan(),
          grader_isolation: isolation,
        },
        new Uint8Array(32),
      )
      expect(sealed.grader_isolation).toBe(expected)
    }
  })
})

const folder = ".goppi/external-paired/pair-a"
const slotFile = (root: string, slot: string) => join(root, folder, `submissions/${slot}.json`)
const grade = (root: string) => cli(root, ["paired-grade", "--assessment", "pair-a"])

/** Seals a plan whose verifier runs this code while it checks the answer "act". */
async function setupActing(act: (root: string) => string) {
  const { root } = await setup()
  const source = `const fs = require("node:fs"); const path = require("node:path")
const input = fs.readFileSync(0, "utf8"); const acting = JSON.parse(input).task.assistant_output === "act"
let flip = false; if (acting) { ${act(root)} }
const r = JSON.parse(input); process.stdout.write(JSON.stringify({schema:"goppi.assessment_verifier_response.v1",request_digest:r.request_digest,verifier_runtime_digest:r.verifier.runtime_digest,outcome:{kind:"binary",value:flip||r.task.assistant_output===r.material.private_material}}))`
  const plan = makePlan()
  await writeFile(
    join(root, "plan.json"),
    JSON.stringify({
      ...plan,
      cases: plan.cases.map((item) => ({ ...item, verifier_source: source })),
    }),
    { mode: 0o600 },
  )
  expect((await cli(root, ["paired-seal", "--spec", "plan.json"])).exit).toBe(0)
  return root
}
const stopAt = (file: string) => (path: string) => {
  if (path.endsWith(`/${file}`)) throw new Error("stopped")
}
/** Runs the command in its own process, from source. */
function processCli(root: string, args: string[]) {
  const source = fileURLToPath(new URL("../../src/cli.ts", import.meta.url))
  const child = spawn(
    process.execPath,
    [
      "--import",
      import.meta.resolve("tsx"),
      source,
      "assessment",
      ...args,
      "--assessment",
      "pair-a",
      "--json",
    ],
    { cwd: root, stdio: ["ignore", "pipe", "ignore"] },
  )
  let stdout = ""
  child.stdout.setEncoding("utf8").on("data", (text) => {
    stdout += text
  })
  return new Promise<{ exit: number | null; data: Submitted["data"] }>((resolve, reject) => {
    child.on("error", reject)
    child.on("close", (code) => resolve({ exit: code, data: JSON.parse(stdout).data }))
  })
}
const wait = `while (!fs.existsSync("finish")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)`

describe("the record of a started grading", () => {
  it("closes submissions, also after a crash, and lets the grading run again", async () => {
    const root = await setupActing(() => `fs.writeFileSync("started", ""); ${wait}`)
    expect((await submit(root, "one", "baseline", 0, answer("act"))).exit).toBe(0)
    expect((await submit(root, "one", "candidate", 0, answer("one"))).exit).toBe(0)
    const grading = grade(root)
    await vi.waitUntil(() => existsSync(join(root, "started")), { timeout: 20_000, interval: 20 })
    const record = await readFile(join(root, folder, "grading-started.json"), "utf8")
    const { slots } = JSON.parse(record)
    expect(slots).toHaveLength(8)
    for (const { case_id, arm, repeat_index, capture } of slots) {
      const stored = await readFile(slotFile(root, `${case_id}-${arm}-${repeat_index}`))
      expect(capture).toBe(`sha256:${createHash("sha256").update(stored).digest("hex")}`)
    }
    const late = await submit(root, "two", "candidate", 0, answer("two"))
    // A copy of the project at this moment is what a killed grading leaves behind.
    const crashed = `${root}-crashed`
    roots.push(crashed)
    await cp(root, crashed, { recursive: true })
    await writeFile(join(root, "finish"), "")
    await writeFile(join(crashed, "finish"), "")
    expect((await grading).exit).toBe(0)
    const lateAfterCrash = await submit(crashed, "two", "candidate", 0, answer("two"))
    const otherAnswer = await submit(crashed, "one", "candidate", 0, answer("two"))
    for (const refused of [late, lateAfterCrash, otherAnswer]) {
      expect(refused.exit).toBe(3)
      expect(refused.data.failure_code).toBe("EXTERNAL_PAIRED_GRADING_STARTED")
    }
    const again = await grade(crashed)
    expect(again.exit).toBe(0)
    expect(again.data.counts).toEqual((await grading).data.counts)
    expect(again.data.counts).toMatchObject({ observed: 2, missing: 6 })
    expect(await readFile(join(crashed, folder, "grading-started.json"), "utf8")).toBe(record)
  })

  it.each([
    ["removed", "one-candidate-0", "case one, candidate, repeat 0"],
    ["replaced", "one-candidate-0", "case one, candidate, repeat 0"],
    ["added", "two-baseline-1", "case two, baseline, repeat 1"],
  ])("refuses a %s submission, names its slot and writes no report", async (kind, slot, label) => {
    const root = await setupActing((project) => {
      const target = JSON.stringify(slotFile(project, slot))
      const remove = `fs.rmSync(${target}, { force: true });`
      return kind === "removed" ? remove : `${remove} fs.copyFileSync("other.json", ${target})`
    })
    // An authentic capture of another answer for the same slot.
    const [caseId = "", arm = "", repeat = ""] = slot.split("-")
    expect((await submit(root, caseId, arm, Number(repeat), answer("other"))).exit).toBe(0)
    const other = await readFile(slotFile(root, slot))
    await writeFile(join(root, "other.json"), other, { mode: 0o600 })
    await rm(slotFile(root, slot))
    expect((await submit(root, "one", "candidate", 0, answer("one"))).exit).toBe(0)
    const original = await readFile(slotFile(root, "one-candidate-0"))
    expect((await submit(root, "one", "baseline", 0, answer("act"))).exit).toBe(0)
    for (const _attempt of [1, 2]) {
      const refused = await grade(root)
      expect(refused.exit).toBe(3)
      expect(refused.data.failure_code).toBe("EXTERNAL_PAIRED_CHANGED_DURING_GRADING")
      expect(refused.data.remediation).toContain(label)
    }
    for (const name of ["report.json", "common-input.json", "pair-binary-input.json"])
      expect(existsSync(join(root, folder, name))).toBe(false)
    if (kind !== "removed") return
    await writeFile(slotFile(root, slot), original, { mode: 0o600 })
    const restored = await grade(root)
    // The verifier removes the file again, so only the comparison before the first run passes.
    expect(restored.data.failure_code).toBe("EXTERNAL_PAIRED_CHANGED_DURING_GRADING")
  })

  it.each([
    ["seal.json", "the sealed plan"],
    ["grading-started.json", "the record of the started grading"],
  ])("refuses a grading during which %s changed", async (name, label) => {
    const root = await setupActing((project) => {
      const target = JSON.stringify(join(project, folder, name))
      return `fs.writeFileSync(${target}, fs.readFileSync(${target}, "utf8").replace("sha256:", "sha256:0"))`
    })
    expect((await submit(root, "one", "baseline", 0, answer("act"))).exit).toBe(0)
    const refused = await grade(root)
    expect(refused.exit).toBe(3)
    expect(refused.data.failure_code).toBe("EXTERNAL_PAIRED_CHANGED_DURING_GRADING")
    expect(refused.data.remediation).toContain(label)
    expect(existsSync(join(root, folder, "report.json"))).toBe(false)
  })

  it("starts no grading when a stored submission is invalid", async () => {
    const root = await setupActing(() => "")
    expect((await submit(root, "two", "candidate", 1, answer("two"))).exit).toBe(0)
    const path = slotFile(root, "two-candidate-1")
    const original = await readFile(path, "utf8")
    await writeFile(path, original.replace('"answer":"two"', '"answer":"one"'))
    expect((await grade(root)).exit).toBe(3)
    expect(existsSync(join(root, folder, "grading-started.json"))).toBe(false)
    expect(existsSync(slotFile(root, "one-baseline-0"))).toBe(false)
    await writeFile(path, original)
    expect((await submit(root, "one", "candidate", 0, answer("one"))).exit).toBe(0)
    expect((await grade(root)).data.counts).toMatchObject({ observed: 2 })
  })

  it("refuses a submission that passed its first check before the grading closed the slot", async () => {
    const root = await setupActing(() => "")
    let graded: Awaited<ReturnType<typeof grade>> | undefined
    storage.beforeWrite = async () => {
      storage.beforeWrite = undefined
      graded = await grade(root)
    }
    const late = await submit(root, "one", "candidate", 0, answer("one"))
    expect(graded?.data.counts).toMatchObject({ observed: 0, missing: 8 })
    expect(late.exit).toBe(3)
    expect(late.data.failure_code).toBe("EXTERNAL_PAIRED_GRADING_STARTED")
    expect(late.data.remediation).toContain("This command stored nothing.")
    const shown = await cli(root, ["paired-show", "--assessment", "pair-a"])
    expect(shown.data).toEqual(graded?.data)
  })

  it("grades a submission that is stored between the closing mark and the closing record", async () => {
    const root = await setupActing(() => "")
    let grading: ReturnType<typeof grade> | undefined
    const closing = Promise.withResolvers<void>()
    storage.beforeWrite = async (path) => {
      if (!path.endsWith("submissions/two-candidate-0.json")) return
      if (grading === undefined) {
        // The submission passed its check. It stores its file when the grading reaches the slot.
        grading = grade(root)
        await closing.promise
      } else {
        closing.resolve()
        await submission
      }
    }
    const submission = submit(root, "two", "candidate", 0, answer("two"))
    expect((await submission).exit).toBe(0)
    const graded = await grading
    expect(graded?.exit).toBe(0)
    expect(graded?.data.counts).toMatchObject({ observed: 1, missing: 7 })
  })

  it("grades a submission that is stored after the closing mark of a stopped grading", async () => {
    const root = await setupActing(() => "")
    storage.beforeWrite = async () => {
      storage.beforeWrite = stopAt("submissions/two-baseline-0.json")
      expect((await grade(root)).exit).toBe(3)
      storage.beforeWrite = undefined
    }
    expect((await submit(root, "two", "candidate", 0, answer("two"))).exit).toBe(0)
    const graded = await grade(root)
    expect(graded.exit).toBe(0)
    expect(graded.data.counts).toMatchObject({ observed: 1, missing: 7 })
  })

  it.each([
    ["before it closes a slot", "submissions/one-baseline-0.json", 0],
    ["after the first closed slot", "submissions/one-baseline-1.json", 1],
    ["halfway through the slots", "submissions/two-baseline-0.json", 3],
    ["before the last slot", "submissions/two-candidate-1.json", 6],
    ["after it closed all slots", "grading-started.json", 7],
  ] as const)(
    "refuses every submission after a grading stopped %s",
    async (_name, stop, closed) => {
      const root = await setupActing(() => "")
      expect((await submit(root, "one", "candidate", 0, answer("one"))).exit).toBe(0)
      storage.beforeWrite = stopAt(stop)
      expect((await grade(root)).exit).toBe(3)
      storage.beforeWrite = undefined
      const stored = () => readdirSync(join(root, folder, "submissions"))
      expect(stored()).toHaveLength(closed + 1)
      // One slot that is closed in the later states, and one that is still open until the last state.
      for (const [caseId, arm, repeat] of [
        ["one", "baseline", 0],
        ["two", "candidate", 1],
      ] as const) {
        const refused = await submit(root, caseId, arm, repeat, answer(caseId))
        expect(refused.exit).toBe(3)
        expect(refused.data.failure_code).toBe("EXTERNAL_PAIRED_GRADING_STARTED")
      }
      expect(stored()).toHaveLength(closed + 1)
      const graded = await grade(root)
      expect(graded.exit).toBe(0)
      expect(graded.data.counts).toMatchObject({ observed: 1, missing: 7 })
      expect(stored()).toHaveLength(8)
    },
  )

  it("takes a submission after a grading stopped before the closing mark", async () => {
    const root = await setupActing(() => "")
    storage.beforeWrite = stopAt("submissions-closed.json")
    expect((await grade(root)).exit).toBe(3)
    storage.beforeWrite = undefined
    expect((await submit(root, "two", "candidate", 0, answer("two"))).exit).toBe(0)
    expect((await grade(root)).data.counts).toMatchObject({ observed: 1, missing: 7 })
  })

  it("names the file mode when it is the reason, and grades after it is corrected", async () => {
    const root = await setupActing(
      (project) => `if (!fs.existsSync("changed")) {
fs.writeFileSync("changed", ""); fs.chmodSync(${JSON.stringify(slotFile(project, "one-candidate-0"))}, 0o644) }`,
    )
    expect((await submit(root, "one", "candidate", 0, answer("act"))).exit).toBe(0)
    for (const _attempt of [1, 2]) {
      const refused = await grade(root)
      expect(refused.data.failure_code).toBe("EXTERNAL_PAIRED_CHANGED_DURING_GRADING")
      expect(refused.data.remediation).toContain(
        "case one, candidate, repeat 0 (its file mode is 0644 and must be 0600)",
      )
    }
    await chmod(slotFile(root, "one-candidate-0"), 0o600)
    expect((await grade(root)).exit).toBe(0)
  })

  it("tells how to continue when a submission comes after the report", async () => {
    const root = await setupActing(() => "")
    expect((await grade(root)).exit).toBe(0)
    const refused = await submit(root, "one", "candidate", 0, answer("one"))
    expect(refused.data.failure_code).toBe("EXTERNAL_PAIRED_ALREADY_GRADED")
    expect(refused.data.remediation).toContain("seal the plan again with a new ID")
  })

  it("grades exactly the accepted submissions when processes submit and grade together", async () => {
    const rounds = [0, 2, 4].map(async (gradeAfter) => {
      const root = await setupActing(() => "")
      const slots = ["one", "two"].flatMap((caseId) =>
        (["baseline", "candidate"] as const).flatMap((arm) =>
          [0, 1].map((repeat) => ({ caseId, arm, repeat })),
        ),
      )
      const submissions = slots.slice(0, 6).map(async ({ caseId, arm, repeat }, index) => {
        const input = `input-${index}.json`
        await writeFile(join(root, input), JSON.stringify(answer(caseId)), { mode: 0o600 })
        const args = ["--case", caseId, "--arm", arm, "--repeat", String(repeat), "--input", input]
        return { caseId, arm, repeat, result: await processCli(root, ["paired-submit", ...args]) }
      })
      // The grading starts after this many submissions ended, while the others may still run.
      let ended = 0
      const enough = Promise.withResolvers<void>()
      if (gradeAfter === 0) enough.resolve()
      for (const submission of submissions)
        void submission.then(() => ++ended === gradeAfter && enough.resolve())
      await enough.promise
      const graded = await processCli(root, ["paired-grade"])
      expect(graded.exit).toBe(0)
      for (const { caseId, arm, repeat, result } of await Promise.all(submissions)) {
        const row = graded.data.rows.find(
          (item: { case_id: string; arm: string; repeat_index: number }) =>
            item.case_id === caseId && item.arm === arm && item.repeat_index === repeat,
        )
        expect(row.status).toBe(result.exit === 0 ? "observed" : "missing")
        if (result.exit !== 0)
          expect(["EXTERNAL_PAIRED_GRADING_STARTED", "EXTERNAL_PAIRED_ALREADY_GRADED"]).toContain(
            result.data.failure_code,
          )
      }
    })
    for (const round of rounds) await round
  }, 90_000)

  it("grades a plan without any submission", async () => {
    const root = await setupActing(() => "")
    expect((await grade(root)).data.counts).toMatchObject({ observed: 0, missing: 8 })
  })

  it("keeps the first report when two gradings run at the same time", async () => {
    // The answer passes in one grading and fails in the other, so the two reports differ.
    const root = await setupActing(
      () => `try { fs.mkdirSync("first"); flip = true } catch {}
while (!fs.existsSync("second")) { if (!flip) fs.mkdirSync("second") }`,
    )
    expect((await submit(root, "one", "candidate", 0, answer("act"))).exit).toBe(0)
    const results = await Promise.all([grade(root), grade(root)])
    const shown = await cli(root, ["paired-show", "--assessment", "pair-a"])
    expect(shown.exit).toBe(0)
    expect(results.some((result) => result.exit === 0)).toBe(true)
    for (const result of results)
      if (result.exit === 0) expect(result.data).toEqual(shown.data)
      else expect(result.data.failure_code).toBe("EXTERNAL_PAIRED_OTHER_GRADING")
  })
})

/**
 * `text-report.json` records the v2 common input with empty slots. ROOT replaces the project
 * folder. The digest and the tag cover that folder and the local key, so they are left out.
 */
it("writes the v2 common input without dropping empty slots", async () => {
  const fixture = (name: string) =>
    readFile(new URL(`../fixtures/external-paired/${name}`, import.meta.url), "utf8")
  const { root } = await setup()
  await writeFile(join(root, "plan.json"), await fixture("text-plan.json"), { mode: 0o600 })
  expect((await cli(root, ["paired-seal", "--spec", "plan.json"])).exit).toBe(0)
  for (const [caseId, arm, repeat, value] of [
    ["one", "baseline", 0, "wrong"],
    ["one", "candidate", 0, "one"],
    ["two", "candidate", 0, "two"],
    ["two", "baseline", 1, "two"],
  ] as const)
    expect((await submit(root, caseId, arm, repeat, answer(value))).exit).toBe(0)
  expect((await grade(root)).exit).toBe(0)
  const stored = await readFile(join(root, folder, "report.json"), "utf8")
  const { content_digest, authentication_tag, ...report } = JSON.parse(
    stored.replaceAll(root, "ROOT"),
  )
  expect([typeof content_digest, typeof authentication_tag]).toEqual(["string", "string"])
  expect(report).toEqual(JSON.parse(await fixture("text-report.json")))
})
