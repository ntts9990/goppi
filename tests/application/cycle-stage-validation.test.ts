import { describe, expect, it, vi } from "vitest"
import {
  loadAndVerifyApproved,
  parseCycleRequest,
  verifyReusableStageArtifact,
} from "../../src/application/cycle/boundaries.js"
import type { StageExecutionRequest } from "../../src/application/cycle/service.js"
import { runManualCycle } from "../../src/application/cycle/service.js"
import { createEvaluatedStageArtifact } from "../../src/application/cycle/stage-artifacts.js"
import { advanceCycle, initialCycleState } from "../../src/application/cycle/state-machine.js"
import { sealGateClaimPolicy } from "../../src/evidence/gate-claim-policy.js"
import { calculateMeasurementPolicyDigest } from "../../src/measurement/policy.js"
import { sealMeasurementReceiptReference } from "../../src/measurement/receipts.js"
import { DIGEST_A, DIGEST_B } from "../contracts/fixtures.js"
import { temporaryDirectory } from "../support/temporary-directory.js"
import { completedStage, createFixture, signal } from "./cycle-fixtures.js"
import { binaryBundle, configBundle, runBundle, variantBundle } from "./cycle-verifier-fixtures.js"

describe("runManualCycle", () => {
  it("rejects caller-authored observation counts", async () => {
    // Given
    const root = await temporaryDirectory("goppi-cycle-missing-claim-")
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
    const root = await temporaryDirectory("goppi-cycle-config-binding-")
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
    const root = await temporaryDirectory("goppi-cycle-execution-attestation-")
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
      const root = await temporaryDirectory(`goppi-cycle-${attack}-`)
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
    const root = await temporaryDirectory("goppi-cycle-measurement-reference-")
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
    const root = await temporaryDirectory("goppi-cycle-aa-")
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

it.each([true, false])(
  "requires the same repeat evidence before storing and reusing a screen (independent %s)",
  async (independenceDeclared) => {
    const { input, ports } = createFixture(await temporaryDirectory("goppi-comparison-repeat-"))
    const request = parseCycleRequest(input)
    const approved = await loadAndVerifyApproved(
      request,
      ports.context.projectFile,
      ports.loadApproved,
    )
    const runId = DIGEST_A
    const stageInputDigest = DIGEST_B
    const stage = "held_in" as const
    const machine = initialCycleState("screened")
    const execution = completedStage(stage, runId)
    const { projectConfigDigest } = ports.context
    const executionAttestation = await ports.attestExecution(execution, {
      stage,
      run_id: runId,
      stage_input_digest: stageInputDigest,
      project_config_digest: projectConfigDigest,
      current_state: machine.lifecycle,
      approved,
      patch: request.patch,
      policy: ports.context.gatePolicy,
    })
    const base = {
      request,
      approved,
      runId,
      stage,
      stageInputDigest,
      machine,
      execution,
      executionAttestation,
      storeMeasurementReceipt: ports.storeMeasurementReceipt,
      ...ports.context,
    }
    const measurementPolicy = {
      schema: "goppi.measurement_policy.v3",
      one_means: "pass",
      error_per_direction: "0.05",
      improvement_threshold: "0.05",
      missing_outcomes: "count_against_candidate",
      question: "improvement",
      minimum_pairs: 1,
    } as const
    const gatePolicy = sealGateClaimPolicy(
      {
        schema: "goppi.gate_claim_policy.v1",
        required_claims: { same_batch: [], held_in: [], held_out: [] },
      },
      true,
    )
    const storeMeasurementReceipt = vi.fn(ports.storeMeasurementReceipt)
    await expect(
      createEvaluatedStageArtifact({
        ...base,
        storeMeasurementReceipt,
        measurementPolicy,
        gatePolicy,
      } as never),
    ).rejects.toMatchObject({ code: "STAGE_RESULT_INVALID" })
    const comparison = { repeats: 1, independenceDeclared, unplannedImage: () => false }
    const create = (repeats: number) =>
      createEvaluatedStageArtifact({
        ...base,
        storeMeasurementReceipt,
        measurementPolicy,
        gatePolicy,
        comparison: { ...comparison, repeats },
      })
    const artifact = await create(1)
    expect(artifact).toMatchObject({
      measurement_receipt: {
        measurement_policy_digest: calculateMeasurementPolicyDigest(measurementPolicy),
        signals: [],
        missingness_sensitivity: { worst_case_interval: null },
        confirmation_readiness: { read: "not_measured" },
      },
    })
    expect(advanceCycle(machine, artifact).kind).toBe(
      independenceDeclared ? "continue" : "terminal",
    )
    const reuse = (repeats: number) =>
      verifyReusableStageArtifact(request, approved, gatePolicy, artifact, {
        runId,
        stage,
        stageInputDigest,
        state: machine,
        projectConfigDigest,
        measurementPolicy,
        comparison: { ...comparison, repeats, primary: execution },
      })
    reuse(1)
    expect(() => reuse(2)).toThrow("STALE_CYCLE_INPUT")
    await expect(create(2)).rejects.toMatchObject({ code: "STAGE_RESULT_INVALID" })
    expect(storeMeasurementReceipt).toHaveBeenCalledTimes(1)
  },
)
