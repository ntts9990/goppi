import { join } from "node:path"

import {
  ArtifactStoreError,
  ArtifactStoreMissingError,
  createFileStageArtifactStore,
} from "../../artifacts/store.js"
import { orderedDevelopmentStageCaseIds } from "../../evalset/stage-partition.js"
import { loadApprovedEvalset } from "../../evalset/storage.js"
import type { ReadProjectFileOptions } from "../../project/artifacts.js"
import { declaredCriteria } from "./criteria.js"
import { loadLocalCyclePlan } from "./local-plan.js"
import { declaresEvaluationCriteria } from "./plan.js"
import { verifyLocalRepeatedEvidence } from "./repeat-replay.js"
import type { LocalRunResult } from "./run-store.js"

/**
 * Loads the exact sealed plan bound by an authenticated run and validates the stored evidence
 * needed by every completed-run projection. This does not check current execution readiness.
 */
export async function loadLocalRunEvidenceContext(
  root: string,
  result: LocalRunResult,
  options: ReadProjectFileOptions = {},
) {
  const plan = await loadLocalCyclePlan(
    root,
    result.reservation.plan_digest,
    result.reservation.backend ?? "docker",
    options,
  )
  await verifyLocalRepeatedEvidence(root, result, options, plan)
  if (result.schema === "goppi.local_run_result.v4") {
    const stageStore = createFileStageArtifactStore(join(root, ".goppi"), {
      referenceMaxBytes: 1 * 1024 * 1024,
      ...(options.maxBytes === undefined ? {} : { artifactMaxBytes: options.maxBytes }),
      ...(options.budget === undefined ? {} : { budget: options.budget }),
    })
    for (const stage of result.cycle.stage_artifacts) {
      const stored = await stageStore.get(
        result.cycle.run_id,
        stage.stage,
        stage.stage_input_digest,
      )
      if (stored === undefined) throw new ArtifactStoreMissingError("stage_reference")
      if (stored.content_digest !== stage.content_digest)
        throw new ArtifactStoreError("STORED_ARTIFACT_INVALID", "stage_artifact")
    }
  }
  const criteria =
    plan.measurement_policy.schema === "goppi.measurement_policy.v2" &&
    (plan.schema === "goppi.local_native_cycle_plan.v1" || declaresEvaluationCriteria(plan))
      ? declaredCriteria(plan.measurement_policy, plan.measurement_policy_digest)
      : undefined
  if (
    criteria !== undefined &&
    result.cycle.stage_artifacts.some(
      (stage) =>
        stage.status === "evaluated" &&
        stage.measurement_receipt.measurement_policy_digest !== criteria.measurement_policy_digest,
    )
  ) {
    throw new Error("LOCAL_DECLARED_POLICY_MISMATCH")
  }
  return { plan, criteria, plannedCases: await plannedCases(root, plan, result, options) } as const
}

/** The cases that the plan has for the stages that this run opened, counted once for each stage. */
async function plannedCases(
  root: string,
  plan: Awaited<ReturnType<typeof loadLocalCyclePlan>>,
  result: LocalRunResult,
  options: ReadProjectFileOptions,
): Promise<number> {
  const stages = result.cycle.stage_artifacts
  // Only a stage that closed early does not state its number of cases.
  const approved = stages.some((stage) => stage.status === "closed")
    ? await loadApprovedEvalset(`${root}/goppi.project.json`, plan.approved_draft, options)
    : undefined
  return stages.reduce(
    (sum, stage) =>
      sum +
      (stage.status === "evaluated"
        ? stage.measurement_receipt.missingness_sensitivity.planned_cases
        : approved === undefined
          ? 0
          : orderedDevelopmentStageCaseIds(approved.partition, stage.stage).length),
    0,
  )
}
