import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { refuseLiveCommand } from "../../src/application/live-command.js"
import { createLocalCommandPort } from "../../src/application/live-execution/command.js"
import { createApplicationCommandService } from "../../src/application/orchestration/command-service.js"
import { runCli } from "../../src/cli/run.js"

const verifier = `const r = JSON.parse(require("node:fs").readFileSync(0, "utf8")); process.stdout.write(JSON.stringify({schema:"goppi.assessment_verifier_response.v1",request_digest:r.request_digest,verifier_runtime_digest:r.verifier.runtime_digest,outcome:{kind:"binary",value:r.task.assistant_output===r.material.private_material}}))`
const provenance = "operator_declared_unverified"
const tool = { provenance, name: "some-cli", version: "1.2.3" }

let root = ""
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "goppi-external-v2-"))
  await writeJson("plan.json", {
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
  expect((await cli("paired-seal", "--spec", "plan.json", "--json")).exit).toBe(0)
})
afterEach(() => rm(root, { recursive: true, force: true }))

const writeJson = (path: string, value: unknown) =>
  writeFile(join(root, path), JSON.stringify(value), { mode: 0o600 })

async function cli(...args: string[]) {
  let stdout = ""
  let stderr = ""
  const exit = await runCli(
    ["assessment", ...args],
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
  return { exit, stdout, stderr }
}

/** Submits to the candidate slot of the case; `change` replaces top-level fields of the file. */
async function submit(caseId: string, change: object = {}, repeat = 0) {
  await writeJson("submission.json", {
    schema: "goppi.external_paired_submission.v2",
    case_id: caseId,
    arm: "candidate",
    repeat_index: repeat,
    artifact: { kind: "final_answer", text: caseId },
    tool,
    ...change,
  })
  const slot = ["--case", caseId, "--arm", "candidate", "--repeat", String(repeat)]
  const input = ["--input", "submission.json", "--json"]
  const { exit, stdout } = await cli("paired-submit", "--assessment", "pair-a", ...slot, ...input)
  return { exit, data: JSON.parse(stdout).data }
}

const grade = async () =>
  JSON.parse((await cli("paired-grade", "--assessment", "pair-a", "--json")).stdout).data

describe("external paired submission v2 through the CLI", () => {
  it("keeps declared values in the report and out of every eosa input", async () => {
    const execution = {
      provenance,
      agent_count: 3,
      agent_hours: 1.5,
      cost: { currency: "EUR", amount: 0.75 },
      started_at: "2026-12-01T00:00:00Z",
      finished_at: "2026-12-01T00:30:00Z",
    }
    expect((await submit("one", { execution })).data).toMatchObject({
      status: "submitted",
      verdict_disclosed: false,
    })
    // A cost of zero is a declared cost.
    const free = { provenance, cost: { currency: "EUR", amount: 0 } }
    expect((await submit("one", { execution: free }, 1)).exit).toBe(0)
    // No metadata at all is a complete submission.
    expect((await submit("two", { artifact: { kind: "patch", text: "wrong" } })).exit).toBe(0)

    const report = await grade()
    const submitted = report.rows.filter((row: { status: string }) => row.status !== "missing")
    expect(submitted).toMatchObject([
      { case_id: "one", value: 1, tool, execution },
      { case_id: "one", value: 1, tool, execution: free },
      { case_id: "two", value: 0, tool, execution: null },
    ])
    expect(report.counts).toMatchObject({ observed: 3, missing: 5 })
    expect(report.cost_declarations).toEqual({ declared: 2, no_cost: 1 })
    for (const path of [report.common_input_path, report.pair_binary_input_path])
      expect(await readFile(path, "utf8")).not.toMatch(/some-cli|EUR|agent_|provenance/u)

    const shown = await cli("paired-show", "--assessment", "pair-a", "--human")
    expect(shown.stdout).toContain("Submitted slots with a declared cost: 2; with no cost: 1.")
  })

  it("refuses a file for another slot and keeps the slot open", async () => {
    for (const change of [{ case_id: "two" }, { arm: "baseline" }, { repeat_index: 1 }]) {
      const refused = await submit("one", change)
      expect(refused.exit).toBe(3)
      expect(refused.data.failure_code).toBe("EXTERNAL_PAIRED_SUBMISSION_SLOT_MISMATCH")
    }
    expect((await submit("one")).exit).toBe(0)
  })

  it("refuses repo_head, which this release cannot grade, and keeps the slot open", async () => {
    const example = JSON.parse(
      await readFile(
        new URL("../../examples/external-submission/repo-head.submission.json", import.meta.url),
        "utf8",
      ),
    )
    const refused = await submit("one", { artifact: example.artifact })
    expect(refused.exit).toBe(3)
    expect(refused.data.failure_code).toBe("EXTERNAL_PAIRED_REPO_HEAD_NOT_GRADED")
    expect((await submit("one")).exit).toBe(0)
  })

  it.each([
    ["verdict", { passed: true }],
    ["score", { score: 0.9 }],
    ["score in the tool", { tool: { ...tool, score: 0.9 } }],
    ["score in the metadata", { execution: { provenance, score: 0.9 } }],
  ])("refuses a %s field and records a format error", async (_name, claim) => {
    const refused = await submit("one", claim)
    expect(refused.exit).toBe(3)
    expect(refused.data.failure_code).toBe("EXTERNAL_PAIRED_SUBMISSION_FORMAT_INVALID")
    const report = await grade()
    expect(report.counts).toMatchObject({ format_error: 1, observed: 0, missing: 7 })
    expect(report.cost_declarations).toEqual({ declared: 0, no_cost: 1 })
  })
})
