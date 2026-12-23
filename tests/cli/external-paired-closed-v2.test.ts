import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { refuseLiveCommand } from "../../src/application/live-command.js"
import { createLocalCommandPort } from "../../src/application/live-execution/command.js"
import { loadLocalIntegrityKey } from "../../src/application/live-execution/integrity-key.js"
import {
  nativeAaDigest,
  nativeAaTag,
} from "../../src/application/local-aa/native-authentication.js"
import { createApplicationCommandService } from "../../src/application/orchestration/command-service.js"
import { runCli } from "../../src/cli/run.js"

const verifier = `const r = JSON.parse(require("node:fs").readFileSync(0, "utf8")); process.stdout.write(JSON.stringify({schema:"goppi.assessment_verifier_response.v1",request_digest:r.request_digest,verifier_runtime_digest:r.verifier.runtime_digest,outcome:{kind:"binary",value:r.task.assistant_output===r.material.private_material}}))`
const provenance = "operator_declared_unverified"
const tool = { provenance, name: "some-cli", version: "1.2.3" }
const execution = { provenance, agent_count: 3, cost: { currency: "USD", amount: 0.0042 } }
const folder = ".goppi/external-paired/pair-a"
let root = ""
const write = (path: string, value: unknown) =>
  writeFile(join(root, path), JSON.stringify(value), { mode: 0o600 })
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "goppi-closed-v2-"))
  await write("plan.json", {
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
  expect((await cli("paired-seal", "--spec", "plan.json")).exit).toBe(0)
})
afterEach(() => rm(root, { recursive: true, force: true }))
async function cli(...args: string[]) {
  let stdout = "",
    stderr = ""
  const exit = await runCli(
    ["assessment", ...args, "--json"],
    {
      cwd: root,
      env: {},
      platform: process.platform,
      nodeVersion: process.version,
      stdout: (t) => {
        stdout += t
      },
      stderr: (t) => {
        stderr += t
      },
    },
    createApplicationCommandService({
      executeLiveCommand: refuseLiveCommand,
      executeLocalCommand: createLocalCommandPort({}),
    }),
  )
  return { exit, data: stdout ? JSON.parse(stdout).data : null, stderr }
}
async function submit(case_id: string, arm: string, repeat_index: number, change: object = {}) {
  await write("submission.json", {
    schema: "goppi.external_paired_submission.v2",
    case_id,
    arm,
    repeat_index,
    artifact: { kind: "final_answer", text: case_id },
    tool,
    execution,
    ...change,
  })
  return cli(
    "paired-submit",
    "--assessment",
    "pair-a",
    "--case",
    case_id,
    "--arm",
    arm,
    "--repeat",
    String(repeat_index),
    "--input",
    "submission.json",
  )
}
const grade = () => cli("paired-grade", "--assessment", "pair-a")
const slotFile = (slot: string) => join(root, folder, "submissions", `${slot}.json`)

/** Replaces one field. `stale` keeps the old digest under a valid tag; otherwise both are made again. */
async function alter(change: object, stale: boolean) {
  const key = await loadLocalIntegrityKey(root, { create: false })
  const {
    authentication_tag: _t,
    content_digest,
    ...payload
  } = JSON.parse(await readFile(slotFile("one-candidate-0"), "utf8"))
  const next = { ...payload, ...change }
  const value = {
    ...next,
    content_digest: stale ? content_digest : nativeAaDigest("external-paired-capture", next),
  }
  await rm(slotFile("one-candidate-0"))
  await writeFile(
    slotFile("one-candidate-0"),
    JSON.stringify({
      ...value,
      authentication_tag: nativeAaTag("external-paired-capture-auth", value, key),
    }),
    { mode: 0o600 },
  )
}
const identity = [
  ["plan_digest", { plan_digest: `sha256:${"0".repeat(64)}` }],
  ["case_id", { case_id: "two" }],
  ["arm", { arm: "baseline" }],
  ["repeat_index", { repeat_index: 1 }],
] as const
const content = [
  ["status", { status: "format_error" }],
  ["artifact_kind", { artifact_kind: "patch" }],
  ["answer", { answer: "other" }],
  ["tool", { tool: { ...tool, version: "9.9.9" } }],
  ["tool null", { tool: null }],
  ["execution", { execution: { ...execution, cost: { currency: "USD", amount: 0 } } }],
  ["execution null", { execution: null }],
] as const

describe("what the capture check covers", () => {
  it.each([...identity, ...content])(
    "refuses a changed %s under a valid tag and the old digest",
    async (_n, change) => {
      expect((await submit("one", "candidate", 0)).exit).toBe(0)
      await alter(change, true)
      const refused = await grade()
      expect([refused.exit, refused.data.failure_code]).toEqual([
        3,
        "EXTERNAL_PAIRED_CAPTURE_INVALID",
      ])
      expect(existsSync(join(root, folder, "report.json"))).toBe(false)
    },
  )
  it.each(identity)(
    "refuses a capture of another %s with a correct digest and tag",
    async (_n, change) => {
      expect((await submit("one", "candidate", 0)).exit).toBe(0)
      await alter(change, false)
      const refused = await grade()
      expect([refused.exit, refused.data.failure_code]).toEqual([
        3,
        "EXTERNAL_PAIRED_CAPTURE_INVALID",
      ])
    },
  )
  it("accepts the same capture written again with the same content", async () => {
    expect((await submit("one", "candidate", 0)).exit).toBe(0)
    await alter({}, false)
    const report = (await grade()).data
    expect(report.rows.find((r: { value: unknown }) => r.value === 1)).toMatchObject({
      case_id: "one",
      tool,
      execution,
    })
    expect(report.cost_declarations).toEqual({ declared: 1, no_cost: 0 })
  })
})

describe("version 2 answers and closed slots together", () => {
  it("closes with null declarations, keeps them out of the cost counts and refuses late version 2 answers", async () => {
    expect((await submit("one", "candidate", 0)).exit).toBe(0)
    expect((await submit("two", "candidate", 0, { execution: undefined })).exit).toBe(0)
    const first = (await grade()).data
    expect(first.counts).toMatchObject({ observed: 2, missing: 6 })
    expect(first.cost_declarations).toEqual({ declared: 1, no_cost: 1 })
    for (const row of first.rows.filter((r: { status: string }) => r.status === "missing"))
      expect([row.tool, row.execution]).toEqual([null, null])
    const closing = JSON.parse(await readFile(slotFile("two-baseline-1"), "utf8"))
    expect(closing).toMatchObject({
      status: "not_submitted",
      artifact_kind: null,
      answer: null,
      tool: null,
      execution: null,
    })
    // What a grading that stopped before its report leaves behind.
    for (const name of ["report.json", "common-input.json", "pair-binary-input.json"])
      await rm(join(root, folder, name))
    const late = await submit("two", "baseline", 1)
    expect([late.exit, late.data.failure_code]).toEqual([3, "EXTERNAL_PAIRED_GRADING_STARTED"])
    const record = await readFile(join(root, folder, "grading-started.json"), "utf8")
    // Without the mark and the record, only the closing record in the slot still refuses.
    for (const name of ["submissions-closed.json", "grading-started.json"])
      await rm(join(root, folder, name))
    const decidedBySlot = await submit("two", "baseline", 1)
    expect([decidedBySlot.exit, decidedBySlot.data.failure_code]).toEqual([
      3,
      "EXTERNAL_PAIRED_GRADING_STARTED",
    ])
    const again = await grade()
    expect(again.exit).toBe(0)
    expect(again.data.rows).toEqual(first.rows)
    expect(again.data.cost_declarations).toEqual(first.cost_declarations)
    expect(await readFile(join(root, folder, "grading-started.json"), "utf8")).toBe(record)
  })
})
