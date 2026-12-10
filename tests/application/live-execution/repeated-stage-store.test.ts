import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it, vi } from "vitest"

import { parseStageExecution } from "../../../src/application/cycle/boundaries.js"
import { runManualCycle } from "../../../src/application/cycle/service.js"
import {
  createLocalStageStore,
  readAuthenticatedLocalPreparedStage,
} from "../../../src/application/live-execution/stage-store.js"
import { calculateVerifierEvidenceDigest } from "../../../src/binding/verifier-evidence-digest.js"
import type { ApprovedEvalsetBundle } from "../../../src/evalset/storage.js"
import { sealStageExecutionAttestation } from "../../../src/measurement/receipts.js"
import {
  buildStageRepeatRegistry,
  calculateRepeatRunId,
  calculateRepeatSetDigest,
} from "../../../src/measurement/repeat-evidence.js"
import { completedStage, createFixture } from "../cycle-fixtures.js"
import { runBundle } from "../cycle-verifier-fixtures.js"

const KEY = Uint8Array.from({ length: 32 }, (_, index) => index + 1)
const IDENTITY = `sha256:${"a".repeat(64)}`

describe("authenticated repeated stage recovery", () => {
  it("validates a prepared v2 stage before returning or repairing the base store", async () => {
    const sourceRoot = await mkdtemp(join(tmpdir(), "goppi-repeated-stage-source-"))
    const targetRoot = await mkdtemp(join(tmpdir(), "goppi-repeated-stage-target-"))
    try {
      const artifact = await repeatedArtifact(sourceRoot)
      const base = {
        get: vi.fn(async () => undefined),
        put: vi.fn(async () => {
          throw new Error("simulated_base_publication_interruption")
        }),
      }
      const publishing = createLocalStageStore({
        projectRoot: targetRoot,
        key: KEY,
        executionIdentityDigest: IDENTITY,
        baseStore: base,
        verifyArtifact: async () => undefined,
      })
      await expect(publishing.artifactStore.put(artifact)).rejects.toThrow(
        "simulated_base_publication_interruption",
      )
      base.get.mockClear()
      base.put.mockClear()

      const validationFailure = new Error("repeated_evidence_validation_failed")
      const verifyArtifact = vi.fn(async () => {
        throw validationFailure
      })
      const recovering = createLocalStageStore({
        projectRoot: targetRoot,
        key: KEY,
        executionIdentityDigest: IDENTITY,
        baseStore: base,
        verifyArtifact,
      })

      await expect(
        recovering.artifactStore.get(artifact.run_id, artifact.stage, artifact.stage_input_digest),
      ).rejects.toBe(validationFailure)
      expect(verifyArtifact).toHaveBeenCalledOnce()
      expect(verifyArtifact).toHaveBeenCalledWith(artifact)
      expect(base.get).not.toHaveBeenCalled()
      expect(base.put).not.toHaveBeenCalled()
    } finally {
      await Promise.all([
        rm(sourceRoot, { recursive: true, force: true }),
        rm(targetRoot, { recursive: true, force: true }),
      ])
    }
  })

  it("requires the repeated-evidence verifier on the read-only export path", async () => {
    const sourceRoot = await mkdtemp(join(tmpdir(), "goppi-repeated-stage-read-source-"))
    const targetRoot = await mkdtemp(join(tmpdir(), "goppi-repeated-stage-read-target-"))
    try {
      const artifact = await repeatedArtifact(sourceRoot)
      const publishing = createLocalStageStore({
        projectRoot: targetRoot,
        key: KEY,
        executionIdentityDigest: IDENTITY,
        verifyArtifact: async () => undefined,
      })
      await publishing.artifactStore.put(artifact)

      await expect(
        readAuthenticatedLocalPreparedStage({
          projectRoot: targetRoot,
          key: KEY,
          executionIdentityDigest: IDENTITY,
          runId: artifact.run_id,
          stage: artifact.stage,
          stageInputDigest: artifact.stage_input_digest,
        }),
      ).rejects.toThrow("LOCAL_REPEAT_VALIDATOR_UNAVAILABLE")
      await expect(
        readAuthenticatedLocalPreparedStage({
          projectRoot: targetRoot,
          key: KEY,
          executionIdentityDigest: IDENTITY,
          runId: artifact.run_id,
          stage: artifact.stage,
          stageInputDigest: artifact.stage_input_digest,
          verifyArtifact: async () => undefined,
        }),
      ).resolves.toMatchObject({ artifact })
    } finally {
      await Promise.all([
        rm(sourceRoot, { recursive: true, force: true }),
        rm(targetRoot, { recursive: true, force: true }),
      ])
    }
  })
})

async function repeatedArtifact(root: string) {
  const fixture = createFixture(root)
  const expectedRepeats = 2
  const cycle = await runManualCycle(
    { ...fixture.input, pause_after_stage: "same_batch" },
    {
      ...fixture.ports,
      context: {
        ...fixture.ports.context,
        measurementPolicy: { ...fixture.ports.context.measurementPolicy, expected_repeats: 2 },
      },
      executeStage: async (request) => {
        const completed = completedStage(request.stage, request.run_id)
        return {
          kind: "completed_repeats" as const,
          repeats: Array.from({ length: expectedRepeats }, (_, repeatIndex) => {
            const repeatRunId = calculateRepeatRunId({
              runId: request.run_id,
              stage: request.stage,
              stageInputDigest: request.stage_input_digest,
              repeatIndex,
            })
            return {
              repeat_index: repeatIndex,
              repeat_run_id: repeatRunId,
              baseline: bindVerifiers(runBundle(completed.baseline, repeatRunId), request.approved),
              candidate: bindVerifiers(
                runBundle(completed.candidate, repeatRunId),
                request.approved,
              ),
            }
          }),
        }
      },
      attestExecution: async (executionInput, request) => {
        const execution = parseStageExecution(executionInput)
        if (execution.kind !== "completed_repeats") throw new Error("expected repeated execution")
        const repeats = buildStageRepeatRegistry(execution.repeats)
        return sealStageExecutionAttestation({
          schema: "goppi.stage_execution_attestation.v2",
          run_id: request.run_id,
          stage: request.stage,
          stage_input_digest: request.stage_input_digest,
          project_config_digest: request.project_config_digest,
          case_ids: execution.repeats[0]?.baseline.outcomes.map((outcome) => outcome.case_id),
          expected_repeats: expectedRepeats,
          repeats,
          repeat_set_digest: calculateRepeatSetDigest(repeats),
        })
      },
    },
  )
  const artifact = cycle.stage_artifacts[0]
  if (artifact?.schema !== "goppi.cycle_stage_artifact.v2") {
    throw new Error("expected repeated stage artifact")
  }
  return artifact
}

function bindVerifiers(
  bundle: ReturnType<typeof runBundle>,
  approved: ApprovedEvalsetBundle,
): ReturnType<typeof runBundle> {
  const payload = {
    ...bundle,
    outcomes: bundle.outcomes.map((outcome) => {
      const evalCase = approved.evalset.cases.find((item) => item.case_id === outcome.case_id)
      if (evalCase === undefined) throw new Error("missing repeated eval case")
      return {
        ...outcome,
        verifier: {
          verifier_id: evalCase.verifier.verifier_id,
          verifier_digest: evalCase.verifier.verifier_digest,
        },
      }
    }),
  }
  const { content_digest: _digest, ...unsealed } = payload
  return { ...unsealed, content_digest: calculateVerifierEvidenceDigest(unsealed) }
}
