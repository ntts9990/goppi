import type { StageArtifact } from "../../artifacts/contracts.js"
import type { StageArtifactStore } from "../../artifacts/store.js"
import type { DevelopmentStage } from "../../contracts/stage.js"
import { partitionForDevelopmentStage } from "../../evalset/stage-partition.js"
import { type ApprovedEvalsetBundle, loadApprovedEvalset } from "../../evalset/storage.js"
import type { GateClaimPolicy } from "../../evidence/gate-claim-policy.js"
import type { PatchLifecycleState } from "../../lifecycle/state.js"
import type { MeasurementPolicy } from "../../measurement/policy.js"
import type { MeasurementReceipt, MeasurementReceiptReference } from "../../measurement/receipts.js"
import {
  StoredArtifactAttestationSchema,
  verifyStoredArtifactAuthentication,
} from "../../measurement/stored-artifact-attestation.js"
import {
  type ComparisonContext,
  calculateRunId,
  calculateStageInputDigest,
  loadAndVerifyApproved,
  parseCycleRequest,
  parseStageExecution,
  verifyReusableStageArtifact,
} from "./boundaries.js"
import type { ManualCycleRequest } from "./contracts.js"
import { CycleError } from "./errors.js"
import { parseExecutionAttestation, verifyExecutionAttestation } from "./execution-attestation.js"
import { type ManualCycleResult, sealCycleResult } from "./result.js"
import { createClosedStageArtifact, createEvaluatedStageArtifact } from "./stage-artifacts.js"
import {
  advanceCycle,
  type CycleMachineState,
  currentCycleStage,
  initialCycleState,
  stageClassification,
} from "./state-machine.js"

export type StageExecutionRequest = Readonly<{
  readonly run_id: string
  readonly stage: DevelopmentStage
  readonly stage_input_digest: string
  readonly current_state: PatchLifecycleState
  readonly approved: ApprovedEvalsetBundle
  readonly patch: ManualCycleRequest["patch"]
  readonly policy: GateClaimPolicy
  readonly project_config_digest: string
}>

export type CyclePorts = Readonly<{
  readonly context: Readonly<{
    readonly projectFile: string
    readonly projectConfigDigest: string
    readonly measurementPolicy: MeasurementPolicy
    readonly gatePolicy: GateClaimPolicy
    readonly artifactAttestationKey: Uint8Array
  }>
  readonly comparison?: Readonly<{
    repeats: number
    independenceDeclared: boolean | null
    unplannedImage: (
      stage: DevelopmentStage,
      caseId: string,
      arm: "baseline" | "candidate",
      repeatIndex: number,
    ) => boolean
    primary: (
      stage: Exclude<StageArtifact, { status: "closed" }>,
      approved: ApprovedEvalsetBundle,
    ) => Promise<ComparisonContext["primary"]>
  }>
  readonly artifactStore: StageArtifactStore
  readonly executeStage: (request: StageExecutionRequest) => Promise<unknown>
  /** Direct local monotonic observation; absent for external or historical execution. */
  readonly observeStageMicroseconds?: () => number
  readonly attestExecution: (execution: unknown, request: StageExecutionRequest) => Promise<unknown>
  readonly loadApproved?: (projectFile: string, draftDigest: string) => Promise<unknown>
  readonly storeMeasurementReceipt: (
    receipt: MeasurementReceipt,
  ) => Promise<MeasurementReceiptReference>
  readonly attestStoredArtifact: (artifact: StageArtifact) => Promise<unknown>
  readonly onReusedStage?: (
    stage: DevelopmentStage,
    approved: ApprovedEvalsetBundle,
  ) => Promise<void> | void
}>

export type { ManualCycleResult } from "./result.js"

function comparisonContext(ports: CyclePorts, stage: DevelopmentStage) {
  const comparison = ports.comparison
  if (!comparison) throw new CycleError("STAGE_RESULT_INVALID", { reason: "comparison_context" })
  return {
    repeats: comparison.repeats,
    independenceDeclared: comparison.independenceDeclared,
    unplannedImage: (id: string, arm: "baseline" | "candidate", repeatIndex = 0) =>
      comparison.unplannedImage(stage, id, arm, repeatIndex),
  }
}

function repeatCount(ports: CyclePorts) {
  const policy = ports.context.measurementPolicy
  if (policy.schema === "goppi.measurement_policy.v2") return policy.expected_repeats
  if (!ports.comparison)
    throw new CycleError("STAGE_RESULT_INVALID", { reason: "comparison_repeats" })
  return ports.comparison.repeats
}

export async function runManualCycle(
  input: unknown,
  ports: CyclePorts,
): Promise<ManualCycleResult> {
  const request = parseCycleRequest(input)
  const repeats = repeatCount(ports)
  const approved = await loadAndVerifyApproved(
    request,
    ports.context.projectFile,
    ports.loadApproved ?? loadApprovedEvalset,
  )
  const runId = calculateRunId({
    request,
    approval: approved.receipt,
    projectConfigDigest: ports.context.projectConfigDigest,
    gatePolicy: ports.context.gatePolicy,
    measurementPolicy: ports.context.measurementPolicy,
  })
  if (request.resume_run_id !== undefined && request.resume_run_id !== runId) {
    throw new CycleError("STALE_CYCLE_INPUT", {
      expected_run_id: runId,
      actual_run_id: request.resume_run_id,
    })
  }

  let machine = initialCycleState("proposed")
  while (currentCycleStage(machine) !== undefined) {
    const stage = currentCycleStage(machine)
    if (stage === undefined) break
    const stageInputDigest = calculateStageInputDigest(runId, stage, machine)
    const stored = await ports.artifactStore.get(runId, stage, stageInputDigest)
    if (stored !== undefined) {
      const attestation = StoredArtifactAttestationSchema.safeParse(
        await ports.attestStoredArtifact(stored),
      )
      const valid =
        attestation.success &&
        attestation.data.run_id === runId &&
        attestation.data.stage === stage &&
        attestation.data.stage_input_digest === stageInputDigest &&
        attestation.data.artifact_digest === stored.content_digest &&
        verifyStoredArtifactAuthentication(attestation.data, ports.context.artifactAttestationKey)
      if (!valid) {
        throw new CycleError("STALE_CYCLE_INPUT", { stage, reason: "artifact_not_attested" })
      }
    }
    const artifact =
      stored ??
      (await executeAndStoreStage(
        request,
        approved,
        runId,
        stage,
        stageInputDigest,
        machine,
        ports,
      ))
    verifyReusableStageArtifact(request, approved, ports.context.gatePolicy, artifact, {
      runId,
      stage,
      stageInputDigest,
      state: machine,
      projectConfigDigest: ports.context.projectConfigDigest,
      measurementPolicy: ports.context.measurementPolicy,
      ...(ports.context.measurementPolicy.schema === "goppi.measurement_policy.v3" &&
      ports.comparison &&
      artifact.status === "evaluated"
        ? {
            comparison: {
              ...comparisonContext(ports, stage),
              primary: await ports.comparison.primary(artifact, approved),
            },
          }
        : {}),
    })
    const advanced = advanceCycle(machine, artifact)
    if (stored !== undefined && advanced.kind !== "terminal")
      await ports.onReusedStage?.(stage, approved)
    machine = advanced.state
    if (advanced.kind === "terminal") {
      return sealCycleResult("stoppedOrCompleted", advanced.classification, machine, runId, repeats)
    }
    if (request.pause_after_stage === stage) {
      return sealCycleResult("paused", stageClassification(artifact), machine, runId, repeats)
    }
  }
  throw new CycleError("STAGE_RESULT_INVALID", { reason: "cycle_exhausted_without_terminal" })
}

async function executeAndStoreStage(
  request: ManualCycleRequest,
  approved: ApprovedEvalsetBundle,
  runId: string,
  stage: DevelopmentStage,
  stageInputDigest: string,
  machine: CycleMachineState,
  ports: CyclePorts,
): Promise<StageArtifact> {
  const stageRequest = {
    run_id: runId,
    stage,
    stage_input_digest: stageInputDigest,
    current_state: machine.lifecycle,
    approved,
    patch: request.patch,
    policy: ports.context.gatePolicy,
    project_config_digest: ports.context.projectConfigDigest,
  }
  const startedUs = ports.observeStageMicroseconds?.()
  const raw = await ports.executeStage(stageRequest)
  const finishedUs = ports.observeStageMicroseconds?.()
  const executionTime =
    startedUs !== undefined &&
    finishedUs !== undefined &&
    Number.isSafeInteger(startedUs) &&
    Number.isSafeInteger(finishedUs) &&
    startedUs >= 0 &&
    finishedUs >= startedUs &&
    Number.isSafeInteger(finishedUs - startedUs)
      ? {
          source: "local_monotonic_clock" as const,
          boundary: "execute_stage_call" as const,
          unit: "microseconds" as const,
          started_us: startedUs,
          finished_us: finishedUs,
          elapsed_us: finishedUs - startedUs,
        }
      : undefined
  const execution = parseStageExecution(raw)
  const executionAttestation =
    execution.kind !== "stopped"
      ? parseExecutionAttestation(await ports.attestExecution(execution, stageRequest))
      : undefined
  if (execution.kind !== "stopped" && executionAttestation !== undefined) {
    verifyExecutionAttestation(execution, executionAttestation, {
      runId,
      stage,
      stageInputDigest,
      projectConfigDigest: ports.context.projectConfigDigest,
      caseIds: approved.partition.assignments
        .filter((assignment) => assignment.split === partitionForDevelopmentStage(stage))
        .map((assignment) => assignment.case_id),
      expectedRepeats: repeatCount(ports),
    })
  }
  let artifact: StageArtifact
  if (execution.kind !== "stopped") {
    if (executionAttestation === undefined) {
      throw new CycleError("STAGE_RESULT_INVALID", { reason: "execution_attestation" })
    }
    artifact = await createEvaluatedStageArtifact({
      request,
      approved,
      runId,
      stage,
      stageInputDigest,
      machine,
      execution,
      executionAttestation,
      gatePolicy: ports.context.gatePolicy,
      projectConfigDigest: ports.context.projectConfigDigest,
      ...(ports.context.measurementPolicy.schema === "goppi.measurement_policy.v3"
        ? {
            measurementPolicy: ports.context.measurementPolicy,
            comparison: comparisonContext(ports, stage),
          }
        : { measurementPolicy: ports.context.measurementPolicy }),
      storeMeasurementReceipt: ports.storeMeasurementReceipt,
      ...(executionTime === undefined ? {} : { executionTime }),
    })
  } else {
    artifact = createClosedStageArtifact({
      runId,
      stage,
      stageInputDigest,
      currentState: machine.lifecycle,
      execution,
      ...(executionTime === undefined ? {} : { executionTime }),
    })
  }
  await ports.artifactStore.put(artifact)
  return artifact
}
