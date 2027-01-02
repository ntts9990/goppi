import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { refuseLiveCommand } from "../../src/application/live-command.js"
import { createLocalCommandPort } from "../../src/application/live-execution/command.js"
import { externalPairedResultLines } from "../../src/application/offline-assessment/external-paired-results.js"
import { createApplicationCommandService } from "../../src/application/orchestration/command-service.js"
import { runCli } from "../../src/cli/run.js"

/** The answers "unknown" and "score" get a response that has no pass and no fail. */
const verifier = `const r = JSON.parse(require("node:fs").readFileSync(0, "utf8")); const a = r.task.assistant_output; process.stdout.write(JSON.stringify({schema:"goppi.assessment_verifier_response.v1",request_digest:r.request_digest,verifier_runtime_digest:r.verifier.runtime_digest,outcome:a==="unknown"?{kind:"unknown",reason:"not decidable"}:a==="score"?{kind:"score",value:0.7}:{kind:"binary",value:a==="right"}}))`
type Slot = "right" | "wrong" | "unknown" | "score" | "bad_format" | "too_large" | "empty"
type Runs = readonly [Slot, Slot]
type Cases = Record<string, { baseline: Runs; candidate: Runs }>
type Row = { case_id: string; arm: string; repeat_index: number; status: string; value: unknown }

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function cli(root: string, ...args: string[]) {
  let stdout = ""
  const exit = await runCli(
    args,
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
      executeLocalCommand: createLocalCommandPort({}),
    }),
  )
  return { exit, stdout }
}

/** Seals, submits and grades the cases with the real commands, then reads both outputs. */
async function graded(cases: Cases) {
  const root = await mkdtemp(join(tmpdir(), "goppi-external-results-"))
  roots.push(root)
  const write = (path: string, value: unknown) =>
    writeFile(join(root, path), JSON.stringify(value), { mode: 0o600 })
  await write("plan.json", {
    schema: "goppi.external_paired_plan.v1",
    id: "pair-a",
    baseline_commit: "a".repeat(40),
    candidate_commit: "b".repeat(40),
    repeats: 2,
    cases: Object.keys(cases).map((case_id) => ({
      case_id,
      instruction: "Write the exact answer.",
      private_material: "",
      verifier_source: verifier,
      control_pass: "right",
      control_fail: "wrong",
    })),
  })
  const run = (command: string, ...args: string[]) =>
    cli(root, "assessment", command, "--assessment", "pair-a", ...args)
  expect((await cli(root, "assessment", "paired-seal", "--spec", "plan.json")).exit).toBe(0)
  for (const [caseId, arms] of Object.entries(cases))
    for (const arm of ["baseline", "candidate"] as const)
      for (const [repeat, slot] of arms[arm].entries()) {
        if (slot === "empty") continue
        const v1 = { schema: "goppi.external_paired_submission.v1", artifact_kind: "final_answer" }
        const answer = slot === "too_large" ? "x".repeat(1_048_576) : slot
        await write("in.json", { ...v1, ...(slot === "bad_format" ? {} : { answer }) })
        const where = ["--case", caseId, "--arm", arm, "--repeat", String(repeat)]
        const { exit } = await run("paired-submit", ...where, "--input", "in.json", "--json")
        expect(exit).toBe(slot === "bad_format" || slot === "too_large" ? 3 : 0)
      }
  const grade = await run("paired-grade", "--human")
  const human = await run("paired-show", "--human")
  const json = await run("paired-show", "--json")
  expect([grade.exit, human.exit, json.exit]).toEqual([0, 0, 0])
  expect(grade.stdout).toBe(human.stdout)
  const rows: Row[] = JSON.parse(json.stdout).data.rows
  return { root, human: human.stdout, rows }
}

const line = (text: string, start: string) =>
  text.split("\n").find((item) => item.trimStart().startsWith(start)) ?? ""
const numbers = (text: string) =>
  [...text.matchAll(/ (\d+)(?=[;.]| planned| pairs)/gu)].map((match) => Number(match[1]))

// Each graded slot starts three verifier processes, which is slow on a busy computer.
describe("the results of external paired grading for a person", { timeout: 120_000 }, () => {
  it.each([
    ["worse", ["right", "wrong"], [2, 0, 0, 0]],
    ["better", ["wrong", "right"], [0, 2, 0, 0]],
    ["equal", ["right", "right"], [0, 0, 2, 0]],
  ] as const)("shows a candidate that is %s", async (_name, [old, next], changes) => {
    const runs = { baseline: [old, old], candidate: [next, next] } as const
    const { human } = await graded({ one: runs, two: runs })
    const passed = (slot: Slot) => (slot === "right" ? [4, 4, 0, 0, 0, 0] : [4, 0, 4, 0, 0, 0])
    expect(numbers(line(human, "Baseline: 4 planned"))).toEqual(passed(old))
    expect(numbers(line(human, "Candidate: 4 planned"))).toEqual(passed(next))
    expect(numbers(line(human, "First run"))).toEqual([2, ...changes, 0])
    expect(human).not.toContain("In the pairs not compared")
    expect(human).toContain(
      "Results of all runs. Your grader gave each pass and fail. Goppi does not judge external answers",
    )
    expect(human).not.toContain("without a verdict of your grader")
    expect(human).not.toMatch(/better|worse|improve|regress/iu)
    expect(human).not.toContain("grader failures")
  })

  it("keeps each kind of result without a pass or a fail apart, and pairs only the first run", async () => {
    const { human, rows } = await graded({
      // The first run and the later run change in opposite directions.
      flips: { baseline: ["right", "wrong"], candidate: ["wrong", "right"] },
      missing: { baseline: ["right", "right"], candidate: ["empty", "too_large"] },
      no_value: { baseline: ["unknown", "wrong"], candidate: ["right", "score"] },
      format: { baseline: ["wrong", "wrong"], candidate: ["bad_format", "wrong"] },
    })
    expect(line(human, "Baseline: 8")).toBe(
      "  Baseline: 8 planned; passed 3; failed 4; missing 0; format errors 0; no value from the grader 1.",
    )
    expect(line(human, "Candidate: 8")).toBe(
      "  Candidate: 8 planned; passed 2; failed 2; missing 2; format errors 1; no value from the grader 1.",
    )
    expect(line(human, "First run")).toBe(
      "  First run of each case (repeat 0, later runs are not paired), baseline to candidate: 4 pairs; pass to fail 1; fail to pass 0; pass in both 0; fail in both 0; not compared 3.",
    )
    expect(line(human, "In the pairs not compared")).toBe(
      "  In the pairs not compared: baseline passed 1, failed 1; candidate passed 1, failed 0. The others have no pass or fail.",
    )
    expect(human).toContain("No answer was submitted, or Goppi refused the file and stored nothing")
    expect(rows.filter((row) => row.value === null)).toHaveLength(5)
  })

  it("names the command that opens the record when the project has no runs", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-external-results-"))
    roots.push(root)
    const { stdout } = await cli(root, "run", "list", "--human")
    expect(stdout).toContain("Stored runs: 0")
    expect(stdout).toContain(
      "External paired assessment IDs (folder names in .goppi/external-paired): goppi assessment paired-show --assessment <assessment-id> --human",
    )
  })
})

describe("counts of rows", () => {
  const row = (arm: string, status: string, value: unknown, case_id = "one"): Row => ({
    case_id,
    arm,
    repeat_index: 0,
    status,
    value,
  })

  it("counts a single case", () => {
    const lines = externalPairedResultLines([
      row("baseline", "observed", 1),
      row("candidate", "observed", 0),
    ])
    expect(lines).toContain(
      "  First run of each case (repeat 0, later runs are not paired), baseline to candidate: 1 pairs; pass to fail 1; fail to pass 0; pass in both 0; fail in both 0; not compared 0.",
    )
  })

  it("never shows an unknown status or value as a pass or a fail", () => {
    const text = externalPairedResultLines([
      row("baseline", "observed", 1),
      row("candidate", "build_failure", null),
      row("baseline", "observed", 0.7, "two"),
      row("candidate", "build_failure", 1, "two"),
    ]).join("\n")
    expect(line(text, "Baseline")).toBe(
      "  Baseline: 2 planned; passed 1; failed 0; missing 0; format errors 0; no value from the grader 0; no pass or fail, status observed 1.",
    )
    expect(line(text, "Candidate")).toContain(
      "passed 0; failed 0; missing 0; format errors 0; no value from the grader 0; no pass or fail, status build_failure 2.",
    )
    expect(numbers(line(text, "First run"))).toEqual([2, 0, 0, 0, 0, 2])
  })
})
