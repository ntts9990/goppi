import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { PairedRunExchangeExecutionV2Schema } from "../../src/application/paired-run-exchange.js"
import { exportPairedRun } from "../../src/application/paired-run-handoff.js"
import {
  createHeldInRejectedPairedTrajectoryFixture,
  createPairedTrajectoryFixture,
} from "./live-execution/paired-trajectory-fixture.js"

type Json = Record<string, unknown>
const roots: string[] = []
let evaluated: Json
let rejected: Json

beforeAll(async () => {
  const [threeStages, heldInRejected] = await Promise.all([
    temporary("goppi-paired-v2-three-stages-").then((projectRoot) =>
      createPairedTrajectoryFixture({ projectRoot }),
    ),
    temporary("goppi-paired-v2-held-in-rejected-").then((projectRoot) =>
      createHeldInRejectedPairedTrajectoryFixture({ projectRoot }),
    ),
  ])
  evaluated = await exportExecutionV2(threeStages)
  rejected = await exportExecutionV2(heldInRejected)
}, 180_000)

afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("paired exchange v2 producer stage classification", () => {
  it("copies each evaluated stage's decision when all three stages ran", () => {
    expect(stageSummary(evaluated)).toEqual([
      ["same_batch", "evaluated", "screened", null],
      ["held_in", "evaluated", "screened", null],
      ["held_out", "evaluated", "indeterminate", null],
    ])
    expect(evaluated["source"]).toMatchObject({ cycle_status: "stopped" })
    expect(evaluated["counts"]).toMatchObject({ evaluated_stage_count: 3, not_run_stage_count: 0 })
    for (const stage of evaluated["stages"] as Json[])
      expect(stage["decision_digest"]).toMatch(/^sha256:[0-9a-f]{64}$/u)
  })

  it("gives the stage after a rejected evaluated stage the rejected reason and its own split's count", () => {
    expect(stageSummary(rejected)).toEqual([
      ["same_batch", "evaluated", "screened", null],
      ["held_in", "evaluated", "rejected", null],
      ["held_out", "not_run", "not_evaluated", "earlier_stage_rejected"],
    ])
    const stages = rejected["stages"] as Json[]
    // 12 explore cases and 5 confirm cases: the not-run denominator is held_out's confirm split.
    expect(stages.map((stage) => stage["planned_case_count"])).toEqual([12, 12, 5])
    expect(rejected["counts"]).toMatchObject({
      evaluated_stage_count: 2,
      not_run_stage_count: 1,
      planned_stage_case_count_total: 29,
    })
  })

  it.each([
    [
      "a rejected held_in before an evaluated held_out",
      { stages: { 1: { classification: "rejected" } } },
    ],
    ["a completed cycle whose held_out is indeterminate", { cycle_status: "completed" }],
    [
      "a stopped cycle whose held_out is confirmed",
      { stages: { 2: { classification: "confirmed" } } },
    ],
  ] as const)("refuses an execution with %s", (_name, change) => {
    const result = PairedRunExchangeExecutionV2Schema.safeParse(changed(evaluated, change))
    expect(result.success).toBe(false)
    expect(result.error?.message).toContain("paired export v2 stage inventory mismatch")
  })

  it("accepts the completed shape: three evaluated stages ending with a confirmed held_out", () => {
    const completed = changed(evaluated, {
      cycle_status: "completed",
      stages: { 2: { classification: "confirmed" } },
    })
    expect(PairedRunExchangeExecutionV2Schema.safeParse(completed).success).toBe(true)
  })
})

function changed(
  execution: Json,
  change: Readonly<{
    cycle_status?: string
    stages?: Readonly<Record<number, Readonly<Record<string, unknown>>>>
  }>,
): Json {
  const stages = (execution["stages"] as Json[]).map((stage, index) => ({
    ...stage,
    ...change.stages?.[index],
  }))
  const source = execution["source"] as Json
  return {
    ...execution,
    stages,
    source: { ...source, cycle_status: change.cycle_status ?? source["cycle_status"] },
  }
}

function stageSummary(execution: Json) {
  return (execution["stages"] as Json[]).map((stage) => [
    stage["stage"],
    stage["execution_status"],
    stage["classification"],
    stage["not_run_reason"],
  ])
}

async function exportExecutionV2(source: Readonly<{ projectRoot: string; alias: string }>) {
  const parent = await temporary("goppi-paired-v2-stage-export-")
  const output = join(parent, "exchange")
  await exportPairedRun({
    projectRoot: source.projectRoot,
    alias: source.alias,
    outputRoot: output,
    exchangeFormat: "v2",
    assignmentSaltOutput: join(parent, "salt"),
  })
  return JSON.parse(await readFile(join(output, "paired", "execution.json"), "utf8")) as Json
}

async function temporary(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  roots.push(root)
  return root
}
