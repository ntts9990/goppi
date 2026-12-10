import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it, vi } from "vitest"
import { runManualCycle } from "../../src/application/cycle/service.js"
import { DIGEST_B } from "../contracts/fixtures.js"
import { createFixture } from "./cycle-fixtures.js"

describe("runManualCycle", () => {
  it("rejects a changed project configuration when resuming a sealed run", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-cycle-stale-config-"))
    const fixture = createFixture(root)
    const paused = await runManualCycle(
      { ...fixture.input, pause_after_stage: "same_batch" },
      fixture.ports,
    )
    const executeStage = vi.fn(fixture.ports.executeStage)

    // When / Then
    await expect(
      runManualCycle(
        {
          ...fixture.input,
          resume_run_id: paused.run_id,
        },
        {
          ...fixture.ports,
          context: { ...fixture.ports.context, projectConfigDigest: DIGEST_B },
          executeStage,
        },
      ),
    ).rejects.toMatchObject({ code: "STALE_CYCLE_INPUT" })
    expect(executeStage).not.toHaveBeenCalled()
  })

  it("rejects a changed measurement policy before reusing a sealed stage", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-cycle-stale-measurement-policy-"))
    const fixture = createFixture(root)
    const paused = await runManualCycle(
      { ...fixture.input, pause_after_stage: "same_batch" },
      fixture.ports,
    )
    const executeStage = vi.fn(fixture.ports.executeStage)
    const measurementPolicy = {
      ...fixture.ports.context.measurementPolicy,
      fixed_horizon: {
        ...fixture.ports.context.measurementPolicy.fixed_horizon,
        non_inferiority_margin: 0.98,
      },
    }

    // When / Then
    await expect(
      runManualCycle(
        { ...fixture.input, resume_run_id: paused.run_id },
        {
          ...fixture.ports,
          context: { ...fixture.ports.context, measurementPolicy },
          executeStage,
        },
      ),
    ).rejects.toMatchObject({ code: "STALE_CYCLE_INPUT" })
    expect(executeStage).not.toHaveBeenCalled()
  })

  it("rejects a tampered approval receipt before executing a stage", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-cycle-approval-"))
    const fixture = createFixture(root)
    const approved = await fixture.ports.loadApproved()
    const executeStage = vi.fn(fixture.ports.executeStage)

    // When / Then
    await expect(
      runManualCycle(fixture.input, {
        ...fixture.ports,
        executeStage,
        loadApproved: async () => ({
          ...approved,
          receipt: { ...approved.receipt, reviewer_id: "tampered-reviewer" },
        }),
      }),
    ).rejects.toMatchObject({ code: "APPROVED_EVALSET_INVALID" })
    expect(executeStage).not.toHaveBeenCalled()
  })

  it("rejects an authentic stored artifact when verified with the wrong authority key", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-cycle-wrong-attestation-key-"))
    const fixture = createFixture(root)
    const paused = await runManualCycle(
      { ...fixture.input, pause_after_stage: "same_batch" },
      fixture.ports,
    )

    // When / Then
    await expect(
      runManualCycle(
        { ...fixture.input, resume_run_id: paused.run_id },
        {
          ...fixture.ports,
          context: {
            ...fixture.ports.context,
            artifactAttestationKey: Buffer.from("wrong-fixture-attestation-key"),
          },
        },
      ),
    ).rejects.toMatchObject({ code: "STALE_CYCLE_INPUT" })
  })
})
