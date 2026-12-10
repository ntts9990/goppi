import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it, vi } from "vitest"
import type { StageExecutionRequest } from "../../src/application/cycle/service.js"
import { runManualCycle } from "../../src/application/cycle/service.js"
import { sealMeasurementReceiptReference } from "../../src/measurement/receipts.js"
import { DIGEST_A, DIGEST_B } from "../contracts/fixtures.js"
import { completedStage, createFixture, signal } from "./cycle-fixtures.js"
import { binaryBundle, configBundle, runBundle, variantBundle } from "./cycle-verifier-fixtures.js"

describe("runManualCycle", () => {
  it("rejects caller-authored observation counts", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-cycle-missing-claim-"))
    const fixture = createFixture(root)
    const executeStage = vi.fn(async ({ stage, run_id }: StageExecutionRequest) => ({
      ...completedStage(stage, run_id),
      signals: [],
      observations: { tasks: 999, runs_per_task: 99, paired: 999, missing: 0 },
    }))

    // When
    await expect(
      runManualCycle(fixture.input, { ...fixture.ports, executeStage }),
    ).rejects.toMatchObject({ code: "STAGE_RESULT_INVALID" })
  })

  it("rejects candidate outcomes bound to a different project configuration", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-cycle-config-binding-"))
    const fixture = createFixture(root)
    const executeStage = vi.fn(async ({ stage, run_id }: StageExecutionRequest) => {
      const completed = completedStage(stage, run_id)
      return { ...completed, candidate: configBundle(completed.candidate, DIGEST_B) }
    })

    // When / Then
    await expect(
      runManualCycle(fixture.input, { ...fixture.ports, executeStage }),
    ).rejects.toMatchObject({ code: "STAGE_RESULT_INVALID" })
  })

  it("rejects verifier evidence not named by the trusted execution attestation", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-cycle-execution-attestation-"))
    const fixture = createFixture(root)
    const attestExecution = fixture.ports.attestExecution
    const executeStage = vi.fn(async ({ stage, run_id }: StageExecutionRequest) => {
      const completed = completedStage(stage, run_id)
      return { ...completed, candidate: binaryBundle(completed.candidate, false) }
    })

    // When / Then
    await expect(
      runManualCycle(fixture.input, {
        ...fixture.ports,
        executeStage,
        attestExecution: async (_execution, request) =>
          attestExecution(completedStage(request.stage, request.run_id), request),
      }),
    ).rejects.toMatchObject({ code: "STAGE_RESULT_INVALID" })
  })

  it.each(["foreign_run", "swapped_variant"] as const)(
    "rejects %s verifier identity even when its digest is attested",
    async (attack) => {
      // Given
      const root = await mkdtemp(join(tmpdir(), `goppi-cycle-${attack}-`))
      const fixture = createFixture(root)
      const executeStage = vi.fn(async ({ stage, run_id }: StageExecutionRequest) => {
        const completed = completedStage(stage, run_id)
        return {
          ...completed,
          baseline:
            attack === "foreign_run"
              ? runBundle(completed.baseline, DIGEST_B)
              : variantBundle(completed.baseline, "candidate"),
        }
      })

      // When / Then
      await expect(
        runManualCycle(fixture.input, { ...fixture.ports, executeStage }),
      ).rejects.toMatchObject({ code: "STAGE_RESULT_INVALID" })
    },
  )

  it("rejects a measurement storage reference for another receipt", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-cycle-measurement-reference-"))
    const fixture = createFixture(root)

    // When / Then
    await expect(
      runManualCycle(fixture.input, {
        ...fixture.ports,
        storeMeasurementReceipt: async (receipt) =>
          sealMeasurementReceiptReference({
            schema: "goppi.measurement_receipt_reference.v1",
            run_id: receipt.run_id,
            stage: receipt.stage,
            stage_input_digest: receipt.stage_input_digest,
            receipt_digest: DIGEST_B,
            storage_key_digest: DIGEST_A,
          }),
      }),
    ).rejects.toMatchObject({ code: "STAGE_RESULT_INVALID" })
  })

  it("rejects a completed stage that includes caller-authored gate signals", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "goppi-cycle-aa-"))
    const fixture = createFixture(root)
    const executeStage = vi.fn(async ({ stage, run_id }: StageExecutionRequest) => {
      return {
        ...completedStage(stage, run_id),
        signals: [signal("evaluation_reliability")],
      }
    })

    // When
    await expect(
      runManualCycle(fixture.input, { ...fixture.ports, executeStage }),
    ).rejects.toMatchObject({ code: "STAGE_RESULT_INVALID" })
  })
})
