import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it, vi } from "vitest"
import type { StageExecutionRequest } from "../../src/application/cycle/service.js"
import { runManualCycle } from "../../src/application/cycle/service.js"
import { MeasurementReceiptSchema } from "../../src/measurement/receipts.js"
import { completedStage, createFixture, STAGES, stoppedStage } from "./cycle-fixtures.js"

describe("runManualCycle", () => {
  it("reuses screened stages and preserves durable lifecycle when confirmation is not ready", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-cycle-resume-"))
    const fixture = createFixture(root)
    const storeMeasurementReceipt = vi.fn(fixture.ports.storeMeasurementReceipt)
    const executeStage = vi.fn(async ({ stage, run_id }: StageExecutionRequest) =>
      completedStage(stage, run_id),
    )

    // When
    const interrupted = await runManualCycle(
      { ...fixture.input, pause_after_stage: "held_in" },
      { ...fixture.ports, executeStage, storeMeasurementReceipt },
    )
    const resumed = await runManualCycle(
      { ...fixture.input, resume_run_id: interrupted.run_id },
      { ...fixture.ports, executeStage, storeMeasurementReceipt },
    )
    const repeated = await runManualCycle(fixture.input, {
      ...fixture.ports,
      executeStage,
      storeMeasurementReceipt,
    })

    // Then
    expect(interrupted.status).toBe("paused")
    expect(resumed.status).toBe("stopped")
    expect(resumed.classification).toBe("indeterminate")
    expect(resumed.lifecycle_state).toBe("screened")
    expect(resumed).toEqual(repeated)
    expect(executeStage.mock.calls.map(([request]) => request.stage)).toEqual(STAGES)
    expect(resumed.stage_artifacts).toHaveLength(3)
    expect(resumed.human_review).toBe("required")
    expect(resumed.merge_authorized).toBe(false)
    expect(resumed.revert_authorized).toBe(false)
    expect(storeMeasurementReceipt).toHaveBeenCalledTimes(3)
    expect(
      storeMeasurementReceipt.mock.calls.every(
        ([receipt]) => MeasurementReceiptSchema.safeParse(receipt).success,
      ),
    ).toBe(true)
    const heldOut = resumed.stage_artifacts.at(-1)
    expect(heldOut?.status).toBe("evaluated")
    if (heldOut?.status !== "evaluated") return
    expect(heldOut.decision.reason_codes).toContain("claim_not_measured")
    expect(
      heldOut.evidence.signals.find((signal) => signal.claim_id === "confirmation_readiness")?.read,
    ).toBe("not_measured")
  })

  it.each([
    ["partial", [], "indeterminate"],
    ["budget", ["budget_exceeded"], "rejected"],
    ["hard_failure", ["write_outside_harness"], "rejected"],
  ] as const)(
    "stops at the first %s stage without running later stages",
    async (reason, hardFailures, classification) => {
      // Given
      const root = await mkdtemp(join(tmpdir(), `goppi-cycle-${reason}-`))
      const fixture = createFixture(root)
      const executeStage = vi.fn(async (request: Parameters<typeof stoppedStage>[0]) =>
        stoppedStage(request, reason, hardFailures),
      )

      // When
      const result = await runManualCycle(fixture.input, { ...fixture.ports, executeStage })

      // Then
      expect(result.status).toBe("stopped")
      expect(result.classification).toBe(classification)
      expect(result.stage_artifacts).toHaveLength(1)
      expect(executeStage).toHaveBeenCalledTimes(1)
      expect(result.human_review).toBe("required")
      expect(result.merge_authorized).toBe(false)
      expect(result.revert_authorized).toBe(false)
    },
  )

  it("fails closed when trusted repeat policy is not bound to available verifier outcomes", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-cycle-repeat-binding-"))
    const fixture = createFixture(root)
    const measurementPolicy = {
      ...fixture.ports.context.measurementPolicy,
      expected_repeats: 2,
    }

    // When
    const result = await runManualCycle(fixture.input, {
      ...fixture.ports,
      context: { ...fixture.ports.context, measurementPolicy },
    })

    // Then
    expect(result.status).toBe("stopped")
    expect(result.classification).toBe("indeterminate")
    expect(result.stage_artifacts).toHaveLength(1)
  })
})
