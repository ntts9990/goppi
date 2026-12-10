import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it, vi } from "vitest"
import { CycleError } from "../../src/application/cycle/errors.js"
import type { StageExecutionRequest } from "../../src/application/cycle/service.js"
import { runManualCycle } from "../../src/application/cycle/service.js"
import { completedStage, createFixture } from "./cycle-fixtures.js"

describe("runManualCycle", () => {
  it("rejects a caller-forged screened lifecycle state", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-cycle-forged-state-"))
    const fixture = createFixture(root)

    // When / Then
    await expect(
      runManualCycle({ ...fixture.input, current_state: "screened" }, fixture.ports),
    ).rejects.toMatchObject({ code: "CYCLE_INPUT_INVALID" })
  })

  it("does not let request input choose the approved-project authority path", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-cycle-project-authority-"))
    const fixture = createFixture(root)
    const attackerPath = join(root, "attacker-controlled.json")

    // When / Then
    await expect(
      runManualCycle({ ...fixture.input, project_file: attackerPath }, fixture.ports),
    ).rejects.toMatchObject({ code: "CYCLE_INPUT_INVALID" })
  })

  it("does not let request input choose the gate claim policy", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-cycle-policy-authority-"))
    const fixture = createFixture(root)

    // When / Then
    await expect(
      runManualCycle({ ...fixture.input, policy: fixture.ports.context.gatePolicy }, fixture.ports),
    ).rejects.toMatchObject({ code: "CYCLE_INPUT_INVALID" })
  })

  it("rejects stale resume inputs and sealed-test requests before stage execution", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-cycle-boundary-"))
    const fixture = createFixture(root)
    const executeStage = vi.fn(async ({ stage, run_id }: StageExecutionRequest) =>
      completedStage(stage, run_id),
    )

    // When / Then
    await expect(
      runManualCycle(
        { ...fixture.input, resume_run_id: `sha256:${"f".repeat(64)}` },
        { ...fixture.ports, executeStage },
      ),
    ).rejects.toMatchObject({ code: "STALE_CYCLE_INPUT" })
    await expect(
      runManualCycle(
        { ...fixture.input, stages: ["same_batch", "held_in", "sealed_test"] },
        { ...fixture.ports, executeStage },
      ),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_STAGE" })
    expect(executeStage).not.toHaveBeenCalled()
  })

  it("rejects max-iterations above one", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-cycle-iterations-"))
    const fixture = createFixture(root)

    // When / Then
    await expect(
      runManualCycle({ ...fixture.input, max_iterations: 2 }, fixture.ports),
    ).rejects.toBeInstanceOf(CycleError)
  })
})
