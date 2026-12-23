import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { describe, expect, it, vi } from "vitest"
import { runManualCycle } from "../../src/application/cycle/service.js"
import {
  StageArtifactV1Schema,
  sealStageArtifact,
  sealStageArtifactReference,
} from "../../src/artifacts/contracts.js"
import { sealAcceptanceDecision } from "../../src/gates/decision-contract.js"
import {
  sealMeasurementReceipt,
  sealStageExecutionAttestation,
  sealStageStopReceipt,
} from "../../src/measurement/receipts.js"
import {
  calculateRepeatRunId,
  calculateRepeatSetDigest,
} from "../../src/measurement/repeat-evidence.js"
import { temporaryDirectory } from "../support/temporary-directory.js"
import { createFixture, stoppedStage } from "./cycle-fixtures.js"

describe("runManualCycle", () => {
  it("rejects valid v2 nested contracts under the v1 artifact version", async () => {
    const root = await temporaryDirectory("goppi-v1-nested-version-")
    const fixture = createFixture(root)
    const result = await runManualCycle(
      { ...fixture.input, pause_after_stage: "same_batch" },
      fixture.ports,
    )
    const original = result.stage_artifacts[0]
    if (original?.schema !== "goppi.cycle_stage_artifact.v1" || original.status !== "evaluated")
      throw new Error("expected v1 fixture")
    expect(StageArtifactV1Schema.safeParse(original).success).toBe(true)
    const attestation = original.execution_attestation
    const repeats = [0, 1].map((repeatIndex) => ({
      repeat_index: repeatIndex,
      repeat_run_id: calculateRepeatRunId({
        runId: original.run_id,
        stage: original.stage,
        stageInputDigest: original.stage_input_digest,
        repeatIndex,
      }),
      baseline: attestation.baseline,
      candidate: attestation.candidate,
    }))
    const repeatFields = { repeats, repeat_set_digest: calculateRepeatSetDigest(repeats) }
    const v2Attestation = sealStageExecutionAttestation({
      schema: "goppi.stage_execution_attestation.v2",
      run_id: original.run_id,
      stage: original.stage,
      stage_input_digest: original.stage_input_digest,
      project_config_digest: attestation.project_config_digest,
      case_ids: attestation.case_ids,
      expected_repeats: 2,
      ...repeatFields,
    })
    const { content_digest: _receiptDigest, ...receipt } = original.measurement_receipt
    const v2Receipt = sealMeasurementReceipt({
      ...receipt,
      schema: "goppi.measurement_receipt.v2",
      observations: { ...receipt.observations, runs_per_task: 2 },
      ...repeatFields,
    })
    for (const [field, nested] of [
      ["execution_attestation", v2Attestation],
      ["measurement_receipt", v2Receipt],
    ] as const) {
      const parsed = StageArtifactV1Schema.safeParse({ ...original, [field]: nested })
      expect(parsed.success).toBe(false)
      if (parsed.success) throw new Error("mixed versions accepted")
      const issues = parsed.error.issues.flatMap((issue) =>
        issue.code === "invalid_union" ? issue.errors.flat() : [issue],
      )
      expect(issues.some((issue) => issue.path.join(".") === `${field}.schema`)).toBe(true)
    }
  })

  it("does not auto-repair a protected file after a protected-write hard failure", async () => {
    // Given
    const root = await temporaryDirectory("goppi-cycle-protected-")
    const protectedPath = join(root, "protected-evalset.json")
    await writeFile(protectedPath, "sealed\n")
    const fixture = createFixture(root)

    // When
    const result = await runManualCycle(fixture.input, {
      ...fixture.ports,
      executeStage: async (request) => {
        await writeFile(protectedPath, "changed\n")
        return stoppedStage(request, "hard_failure", ["evalset_access"])
      },
    })

    // Then
    expect(result.classification).toBe("rejected")
    expect(await readFile(protectedPath, "utf8")).toBe("changed\n")
    expect(result.stage_artifacts).toHaveLength(1)
  })

  it("re-derives a stored gate decision before resuming", async () => {
    // Given
    const root = await temporaryDirectory("goppi-cycle-forged-decision-")
    const fixture = createFixture(root)
    const paused = await runManualCycle(
      { ...fixture.input, pause_after_stage: "same_batch" },
      fixture.ports,
    )
    const original = paused.stage_artifacts[0]
    if (original === undefined || original.status !== "evaluated") {
      throw new TypeError("fixture must produce an evaluated same-batch stage")
    }
    const forgedDecision = sealAcceptanceDecision({
      schema: "goppi.acceptance_decision.v1",
      patch_id: original.decision.patch_id,
      stage: original.stage,
      classification: "indeterminate",
      from_state: original.from_state,
      next_state: original.from_state,
      evidence_digest: original.evidence.content_digest,
      claim_policy_digest: original.decision.claim_policy_digest,
      reason_codes: ["claim_not_measured"],
      human_review: "required",
      merge_authorized: false,
    })
    const { content_digest: _digest, ...originalPayload } = original
    const forged = sealStageArtifact({
      ...originalPayload,
      next_state: original.from_state,
      decision: forgedDecision,
    })
    const reference = sealStageArtifactReference({
      schema: "goppi.cycle_stage_reference.v1",
      run_id: forged.run_id,
      stage: forged.stage,
      stage_input_digest: forged.stage_input_digest,
      artifact_digest: forged.content_digest,
    })
    await writeFile(
      fixture.ports.artifactStore.artifactPath(forged.run_id, forged.content_digest),
      JSON.stringify(forged),
      { mode: 0o600 },
    )
    await writeFile(
      fixture.ports.artifactStore.referencePath(
        forged.run_id,
        forged.stage,
        forged.stage_input_digest,
      ),
      JSON.stringify(reference),
      { mode: 0o600 },
    )
    const executeStage = vi.fn(fixture.ports.executeStage)

    // When / Then
    await expect(
      runManualCycle(
        { ...fixture.input, resume_run_id: paused.run_id },
        { ...fixture.ports, executeStage },
      ),
    ).rejects.toMatchObject({ code: "STALE_CYCLE_INPUT" })
    expect(executeStage).not.toHaveBeenCalled()
  })

  it("rejects a resealed closed artifact that lacks trusted local attestation", async () => {
    // Given
    const root = await temporaryDirectory("goppi-cycle-closed-tamper-")
    const fixture = createFixture(root)
    const stopped = await runManualCycle(fixture.input, {
      ...fixture.ports,
      executeStage: async (request) => stoppedStage(request, "partial", []),
    })
    const original = stopped.stage_artifacts[0]
    if (original === undefined || original.status !== "closed") {
      throw new TypeError("fixture must produce a closed stage")
    }
    const { content_digest: _digest, ...payload } = original
    const { content_digest: _stopDigest, ...stopPayload } = payload.stop_receipt
    const forgedReceipt = sealStageStopReceipt({
      ...stopPayload,
      limitations: [...payload.stop_receipt.limitations, "attacker-added limitation"],
    })
    const forged = sealStageArtifact({
      ...payload,
      stop_receipt: forgedReceipt,
      limitations: forgedReceipt.limitations,
    })
    const reference = sealStageArtifactReference({
      schema: "goppi.cycle_stage_reference.v1",
      run_id: forged.run_id,
      stage: forged.stage,
      stage_input_digest: forged.stage_input_digest,
      artifact_digest: forged.content_digest,
    })
    await writeFile(
      fixture.ports.artifactStore.artifactPath(forged.run_id, forged.content_digest),
      JSON.stringify(forged),
      { mode: 0o600 },
    )
    await writeFile(
      fixture.ports.artifactStore.referencePath(
        forged.run_id,
        forged.stage,
        forged.stage_input_digest,
      ),
      JSON.stringify(reference),
      { mode: 0o600 },
    )

    // When / Then
    await expect(
      runManualCycle(
        { ...fixture.input, resume_run_id: stopped.run_id },
        {
          ...fixture.ports,
          executeStage: async (request) => stoppedStage(request, "partial", []),
        },
      ),
    ).rejects.toMatchObject({ code: "STALE_CYCLE_INPUT" })
  })
})
