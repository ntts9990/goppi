import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { runManualCycle } from "../../src/application/cycle/service.js"
import { StageArtifactSchema, StageExecutionTimeSchema } from "../../src/artifacts/contracts.js"
import { renderReviewReport } from "../../src/report/render.js"
import { completedStage, createFixture, stoppedStage } from "./cycle-fixtures.js"

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function source() {
  const root = await mkdtemp(join(tmpdir(), "goppi-stage-time-"))
  roots.push(root)
  return createFixture(root)
}

function report(cycle: Awaited<ReturnType<typeof runManualCycle>>) {
  return renderReviewReport({
    schema:
      cycle.schema === "goppi.manual_cycle_result.v2"
        ? "goppi.review_report_request.v2"
        : "goppi.review_report_request.v1",
    cycle,
  })
}

describe("sealed stage execution time", () => {
  it("seals direct call boundaries, accepts zero, and reuses time across a resumed cycle", async () => {
    const fixture = await source()
    const ticks = [0, 0, 10, 1_010, 2_000, 4_000]
    const observeStageMicroseconds = () => {
      const tick = ticks.shift()
      if (tick === undefined) throw new Error("unexpected clock read")
      return tick
    }
    const ports = {
      ...fixture.ports,
      observeStageMicroseconds,
      executeStage: async ({
        stage,
        run_id,
      }: {
        stage: "same_batch" | "held_in" | "held_out"
        run_id: string
      }) => completedStage(stage, run_id),
    }
    const paused = await runManualCycle(
      { ...fixture.input, pause_after_stage: "same_batch" },
      ports,
    )
    const resumed = await runManualCycle({ ...fixture.input, resume_run_id: paused.run_id }, ports)
    expect(ticks).toEqual([])
    expect(resumed.stage_artifacts[0]).toEqual(paused.stage_artifacts[0])
    expect(resumed.stage_artifacts.map((stage) => stage.execution_time?.elapsed_us)).toEqual([
      0, 1000, 2000,
    ])
    const rendered = report(resumed)
    expect(rendered.report.time).toMatchObject({
      status: "measured",
      boundary: "execute_stage_call",
      unit: "microseconds",
      elapsed_us: 3000,
    })
    expect(rendered.markdown).toContain("Time: **measured** (3000 microseconds")
    expect(report(resumed).canonical_json).toBe(rendered.canonical_json)
  })

  it("withholds aggregate time when a resumed stage lacks direct timing or the clock is invalid", async () => {
    const fixture = await source()
    const ticks = [10, 20]
    const paused = await runManualCycle(
      { ...fixture.input, pause_after_stage: "same_batch" },
      { ...fixture.ports, observeStageMicroseconds: () => ticks.shift() ?? -1 },
    )
    const resumed = await runManualCycle(
      { ...fixture.input, resume_run_id: paused.run_id },
      fixture.ports,
    )
    expect(resumed.stage_artifacts[0]?.execution_time?.elapsed_us).toBe(10)
    expect(report(resumed).report.time.status).toBe("not_measured")
    const untimed = await source()
    const external = await runManualCycle(untimed.input, untimed.ports)
    expect(report(external).report.time.status).toBe("not_measured")
    const partial = await source()
    const partialTicks = [0, 10]
    const closed = await runManualCycle(partial.input, {
      ...partial.ports,
      observeStageMicroseconds: () => partialTicks.shift() ?? -1,
      executeStage: async (request) => stoppedStage(request, "partial", []),
    })
    expect(closed.stage_artifacts[0]?.execution_time?.elapsed_us).toBe(10)
    expect(report(closed).report.time.status).toBe("not_measured")
  })

  it("rejects a changed boundary under the sealed digest and excludes private names", async () => {
    const fixture = await source()
    const ticks = [1, 5, 6, 7, 8, 9]
    const cycle = await runManualCycle(fixture.input, {
      ...fixture.ports,
      observeStageMicroseconds: () => ticks.shift() ?? -1,
    })
    const first = cycle.stage_artifacts[0]
    if (first?.execution_time === undefined) throw new Error("expected stage time")
    expect(() =>
      StageArtifactSchema.parse({
        ...first,
        execution_time: { ...first.execution_time, elapsed_us: 99 },
      }),
    ).toThrow("stage execution time boundary mismatch")
    expect(JSON.stringify(report(cycle))).not.toMatch(/PRIVATE_STAGE_NAME|human-reviewer/)
  })

  it("rejects inconsistent, negative, and unsafe clock values", () => {
    const base = {
      source: "local_monotonic_clock",
      boundary: "execute_stage_call",
      unit: "microseconds",
      started_us: 0,
      finished_us: 0,
      elapsed_us: 0,
    }
    expect(StageExecutionTimeSchema.safeParse(base).success).toBe(true)
    for (const time of [
      { ...base, started_us: 2 },
      { ...base, elapsed_us: 1 },
      { ...base, finished_us: Number.MAX_SAFE_INTEGER + 1 },
      { ...base, elapsed_us: -1 },
    ])
      expect(StageExecutionTimeSchema.safeParse(time).success).toBe(false)
  })
})
