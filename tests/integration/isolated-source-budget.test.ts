import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "vitest"
import {
  createIsolatedEvidencePort,
  createIsolatedEvidenceReadBudget,
} from "../../src/application/live-execution/isolated-evidence-port.js"
import { recordLocalObservation } from "../../src/application/live-execution/observation-store.js"
import {
  createLocalRunReservation,
  reserveLocalRun,
} from "../../src/application/live-execution/run-store.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import {
  type DockerProcessRequestV2,
  sealDockerProcessReceipt,
  validateDockerProcessRequest,
} from "../../src/runtime/docker-contracts.js"
import {
  dockerObservationReceipt,
  dockerObservationRequest,
} from "../application/live-execution/docker-observation-fixture.js"
import {
  PREPARED_CASE_TEST_KEY as key,
  preparedCaseFixture,
} from "../application/live-execution/evaluation-checkpoint-fixtures.js"
import { DIGEST_A, DIGEST_B } from "../contracts/fixtures.js"

// biome-ignore lint/complexity/useLiteralKeys: TypeScript requires bracket access for this undeclared env key.
const describeStress = process.env["GOPPI_STRESS_TESTS"] === "1" ? describe : describe.skip
describeStress("isolated source budget", () => {
  it("prepares and resumes 200 small cases in both arms", { timeout: 120_000 }, async () => {
    await exerciseRoster(200, "private candidate patch")
  })

  it("prepares and resumes maximum-size answers in both arms", { timeout: 120_000 }, async () => {
    await exerciseRoster(20, "x".repeat(1_048_576))
  })
})

async function exerciseRoster(caseCount: number, answer: string): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "goppi-isolated-budget-"))
  try {
    const reservation = createLocalRunReservation({
      schema: "goppi.local_run_reservation.v3",
      backend: "docker",
      alias: "isolated-budget",
      plan_digest: DIGEST_A,
      execution_identity_digest: DIGEST_A,
      run_id: DIGEST_A,
      workspace_namespace: "b".repeat(64),
      baseline_snapshot_digest: DIGEST_A,
      candidate_snapshot_digest: DIGEST_B,
      result_contract: { schema: "goppi.local_run_result.v4", holdout_exposure: "prohibited" },
    })
    if (reservation.schema !== "goppi.local_run_reservation.v3")
      throw new Error("expected current reservation")
    await reserveLocalRun(root, reservation, key, null)
    const caseOrder = Array.from({ length: caseCount }, (_, index) => `budget-${index + 1}`)
    for (const arm of ["baseline", "candidate"] as const) {
      const initialBudget = createIsolatedEvidenceReadBudget({
        currentCaseCount: caseCount,
        plannedRepeatCount: 1,
        existingObservationEntries: 0,
      })
      const port = createIsolatedEvidencePort({
        projectRoot: root,
        reservation,
        key,
        readBudget: initialBudget,
      })
      const prepared = []
      for (const caseId of caseOrder) {
        const attemptId = calculateLengthPrefixedSha256(["budget-attempt", arm, caseId]).slice(7)
        const { schema: _oldSchema, ...base } = dockerObservationRequest({
          attempt_id: attemptId,
          operation: "runner",
        })
        const request: DockerProcessRequestV2 = {
          ...base,
          schema: "goppi.docker_process_request.v2",
          harness_snapshot: {
            source_leaf_relative: `.goppi/workspaces/budget/${arm}`,
            source_digest: DIGEST_A,
            target: "/goppi/harness",
            mode: "readonly",
          },
          work_tmpfs_bytes: 16_777_216,
          private_environment_names: [],
        }
        const validated = validateDockerProcessRequest(request)
        if (!validated.ok) throw new Error("invalid stress runner request")
        const { content_digest: _oldDigest, ...baseReceipt } = dockerObservationReceipt(
          dockerObservationRequest({ attempt_id: attemptId, operation: "runner" }),
          "completed",
          true,
        )
        const receipt = sealDockerProcessReceipt({
          ...baseReceipt,
          request_digest: validated.requestDigest,
        })
        await recordLocalObservation(
          root,
          reservation,
          { stage: "held_in", variant: arm, case_id: caseId, operation: "runner", receipt },
          key,
        )
        const payload = preparedCaseFixture({
          run_id: DIGEST_A,
          stage: "held_in",
          stage_input_digest: DIGEST_B,
          arm,
          case_id: caseId,
          runner_attempt_id: attemptId,
          runner_request_digest: validated.requestDigest,
          runner_receipt_digest: receipt.content_digest,
          answer,
        })
        await expect(port.readPrepared(payload, request, caseOrder)).resolves.toBeUndefined()
        prepared.push({ checkpoint: await port.writePrepared(payload, request), request })
      }
      const first = prepared[0]
      if (first === undefined) throw new Error("stress roster was empty")
      await port.auditArm(
        first.checkpoint,
        prepared.map(({ checkpoint }) => ({
          caseId: checkpoint.case_id,
          runnerAttemptId: checkpoint.runner_attempt_id,
        })),
      )
      expect(initialBudget.remainingBytes).toBeGreaterThan(0)

      const resumeBudget = createIsolatedEvidenceReadBudget({
        currentCaseCount: caseCount,
        plannedRepeatCount: 1,
        existingObservationEntries: 0,
      })
      const resumed = createIsolatedEvidencePort({
        projectRoot: root,
        reservation,
        key,
        readBudget: resumeBudget,
      })
      for (const { checkpoint, request } of prepared) {
        await expect(resumed.readPrepared(checkpoint, request, caseOrder)).resolves.toEqual(
          checkpoint,
        )
      }
      await resumed.auditArm(
        first.checkpoint,
        prepared.map(({ checkpoint }) => ({
          caseId: checkpoint.case_id,
          runnerAttemptId: checkpoint.runner_attempt_id,
        })),
      )
      expect(resumeBudget.remainingBytes).toBeGreaterThan(0)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}
