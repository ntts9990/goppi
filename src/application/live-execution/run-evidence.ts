import { join } from "node:path"
import {
  ArtifactStoreError,
  ArtifactStoreMissingError,
  createFileStageArtifactStore,
} from "../../artifacts/store.js"
import { orderedDevelopmentStageCaseIds } from "../../evalset/stage-partition.js"
import { loadApprovedEvalset } from "../../evalset/storage.js"
import { comparisonConclusion } from "../../measurement/comparison-question.js"
import type { ReadProjectFileOptions } from "../../project/artifacts.js"
import { comparisonInputs, localComparisonRows, pairedComparisonAnswer } from "./comparison-run.js"
import { declaredCriteria } from "./criteria.js"
import { loadLocalCyclePlan } from "./local-plan.js"
import { authenticatePairedStages } from "./paired-run-projection.js"
import { assertGatePlan } from "./plan-policy.js"
import {
  type AuthenticatedPairedStageEvidence,
  verifyLocalRepeatedEvidence,
} from "./repeat-replay.js"
import type { LocalRunResult } from "./run-store.js"
import { assertStoppedStageGradesMatchPlan } from "./stopped-stage-grades.js"
import { countUnplannedImageFailures } from "./unplanned-image-failures.js"

/**
 * Loads the exact sealed plan bound by an authenticated run and validates the stored evidence
 * needed by every completed-run projection. This does not check current execution readiness.
 */
export async function loadLocalRunEvidenceContext(
  root: string,
  result: LocalRunResult,
  options: ReadProjectFileOptions = {},
  loadedPlan?: Awaited<ReturnType<typeof loadLocalCyclePlan>>,
) {
  const plan =
    loadedPlan ??
    (await loadLocalCyclePlan(
      root,
      result.reservation.plan_digest,
      result.reservation.backend ?? "docker",
      options,
    ))
  assertGatePlan(plan)
  const stages: AuthenticatedPairedStageEvidence[] = []
  await verifyLocalRepeatedEvidence(root, result, options, plan, (stage) => stages.push(stage))
  const stageStore = createFileStageArtifactStore(join(root, ".goppi"), {
    referenceMaxBytes: 1 * 1024 * 1024,
    ...(options.maxBytes === undefined ? {} : { artifactMaxBytes: options.maxBytes }),
    ...(options.budget === undefined ? {} : { budget: options.budget }),
  })
  for (const stage of result.cycle.stage_artifacts) {
    const stored = await stageStore.get(result.cycle.run_id, stage.stage, stage.stage_input_digest)
    if (stored === undefined) throw new ArtifactStoreMissingError("stage_reference")
    if (stored.content_digest !== stage.content_digest)
      throw new ArtifactStoreError("STORED_ARTIFACT_INVALID", "stage_artifact")
  }
  // Grades of a stopped stage decide nothing, but a result that carries them for a task outside
  // the stage of its own approved plan is not this run's result: every reader refuses it here.
  let stoppedStageSessionsPerArm: number | undefined
  if (result.stopped_stage_grades !== undefined) {
    const approved = await loadApprovedEvalset(
      `${root}/goppi.project.json`,
      plan.approved_draft,
      options,
    )
    const stageCaseIds = orderedDevelopmentStageCaseIds(
      approved.partition,
      result.stopped_stage_grades.stage,
    )
    assertStoppedStageGradesMatchPlan(result.stopped_stage_grades, {
      repeats: plan.repeats,
      stageCaseIds,
    })
    stoppedStageSessionsPerArm = stageCaseIds.length * plan.repeats
  }
  const criteria = declaredCriteria(plan.measurement_policy, plan.measurement_policy_digest)
  if (
    result.cycle.stage_artifacts.some(
      (stage) =>
        stage.status === "evaluated" &&
        (stage.measurement_receipt.missingness_sensitivity?.worst_case_interval === null ||
          stage.measurement_receipt.measurement_policy_digest !==
            criteria.measurement_policy_digest),
    )
  ) {
    throw new Error("LOCAL_DECLARED_POLICY_MISMATCH")
  }
  return {
    plan,
    criteria,
    plannedCases: await plannedCases(root, plan, result, options),
    unplannedImageFailures: countUnplannedImageFailures(plan, result, stages),
    ...(stoppedStageSessionsPerArm === undefined ? {} : { stoppedStageSessionsPerArm }),
  } as const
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

/** A caller must have authenticated the result and reservation before asking for an answer. */
export async function loadAuthenticatedRunEvidence(
  root: string,
  result: LocalRunResult,
  key: Uint8Array,
  options: ReadProjectFileOptions = {},
) {
  const plan = await loadLocalCyclePlan(
    root,
    result.reservation.plan_digest,
    result.reservation.backend,
    options,
  )
  if (plan.measurement_policy.schema === "goppi.measurement_policy.v2")
    return {
      kind: "gate" as const,
      context: await loadLocalRunEvidenceContext(root, result, options, plan),
    }
  const alias = result.reservation.alias
  const source = await authenticatePairedStages(
    { projectRoot: root, alias, comparison: true, includeLocalStageAttestations: true },
    alias,
    result,
    plan,
    key,
    options.budget ?? { remainingBytes: 64 * 1024 * 1024 },
  )
  const rows = localComparisonRows(source)
  const comparison = comparisonInputs(source, rows)
  const stages = plan.arm_schedule.stages.map((stage) => {
    const artifact = source.stages.find((value) => value.artifact.stage === stage.stage)?.artifact
    return {
      stage: stage.stage,
      planned_case_count: stage.case_ids.length,
      execution_status: artifact?.status ?? ("not_run" as const),
      ...(artifact?.status === "closed"
        ? { stop_reason: artifact.stop_receipt.reason, reason_code: artifact.reason_codes[0] }
        : {}),
    }
  })
  const answer = pairedComparisonAnswer({ comparison, stages }, rows)
  const { kind: _kind, ...facts } = answer
  return {
    kind: "comparison" as const,
    plan,
    comparison: {
      ...facts,
      decided_stage: answer.stage,
      stages,
      locked: comparison,
      mixed_order_kept: comparison.mixed_order_kept,
      other_repeats:
        (answer.counts?.other_repeat_outcomes ?? 0) +
        (answer.other_stage_counts?.other_repeat_outcomes ?? 0),
      gate: comparisonConclusion(answer, null),
    },
  }
}
