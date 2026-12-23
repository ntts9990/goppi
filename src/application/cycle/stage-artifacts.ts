import type { z } from "zod"
import {
  type StageArtifact,
  type StageExecutionTimeSchema,
  sealStageArtifact,
} from "../../artifacts/contracts.js"
import type { DevelopmentStage } from "../../contracts/stage.js"
import { partitionForDevelopmentStage } from "../../evalset/stage-partition.js"
import type { ApprovedEvalsetBundle } from "../../evalset/storage.js"
import { assembleEvidence } from "../../evidence/assemble-evidence.js"
import { type GateClaimPolicy, requirementsForStage } from "../../evidence/gate-claim-policy.js"
import { evaluateAcceptance } from "../../gates/evaluate-acceptance.js"
import type { PatchLifecycleState } from "../../lifecycle/state.js"
import type { MeasurementPolicy } from "../../measurement/policy.js"
import type {
  MeasurementReceipt,
  MeasurementReceiptReference,
  StageExecutionAttestation,
} from "../../measurement/receipts.js"
import { measureSealedStage } from "../../measurement/sealed-provider.js"
import { verifyStageProvenance } from "./boundaries.js"
import type {
  CompletedStageExecution,
  ManualCycleRequest,
  StageExecutionResult,
} from "./contracts.js"
import { CycleError } from "./errors.js"
import type { CycleMachineState } from "./state-machine.js"

type EvaluatedStageInput = Readonly<{
  executionTime?: z.infer<typeof StageExecutionTimeSchema>
  request: ManualCycleRequest
  approved: ApprovedEvalsetBundle
  runId: string
  stage: DevelopmentStage
  stageInputDigest: string
  machine: CycleMachineState
  execution: CompletedStageExecution
  gatePolicy: GateClaimPolicy
  executionAttestation: StageExecutionAttestation
  projectConfigDigest: string
  measurementPolicy: MeasurementPolicy
  storeMeasurementReceipt: (receipt: MeasurementReceipt) => Promise<MeasurementReceiptReference>
}>

export async function createEvaluatedStageArtifact(
  input: EvaluatedStageInput,
): Promise<StageArtifact> {
  verifyStageProvenance(
    input.execution,
    input.approved,
    input.request.patch,
    input.projectConfigDigest,
    input.stage,
  )
  const expectedCases = input.approved.partition.assignments
    .filter((assignment) => assignment.split === partitionForDevelopmentStage(input.stage))
    .map((assignment) => assignment.case_id)
    .sort(compareText)
  const requiredClaims = new Set(
    requirementsForStage(input.gatePolicy, input.stage).map((claim) => claim.claim_id),
  )
  const evidenceInput =
    input.execution.kind === "completed"
      ? { baseline: input.execution.baseline, candidate: input.execution.candidate }
      : { repeats: input.execution.repeats }
  const receipt = measureSealedStage({
    runId: input.runId,
    stage: input.stage,
    stageInputDigest: input.stageInputDigest,
    projectConfigDigest: input.projectConfigDigest,
    expectedCaseIds: expectedCases,
    ...evidenceInput,
    policy: input.measurementPolicy,
    requiredClaimIds: requiredClaims,
  })
  const measurementReference = await input.storeMeasurementReceipt(receipt)
  if (
    measurementReference.run_id !== input.runId ||
    measurementReference.stage !== input.stage ||
    measurementReference.stage_input_digest !== input.stageInputDigest ||
    measurementReference.receipt_digest !== receipt.content_digest
  ) {
    throw new CycleError("STAGE_RESULT_INVALID", { reason: "measurement_reference" })
  }
  const evidence = assembleEvidence({
    patch: input.request.patch,
    policy: input.gatePolicy,
    baseline:
      input.execution.kind === "completed"
        ? input.execution.baseline
        : requiredPrimaryRepeat(input.execution).baseline,
    candidate:
      input.execution.kind === "completed"
        ? input.execution.candidate
        : requiredPrimaryRepeat(input.execution).candidate,
    observations: receipt.observations,
    signals: receipt.signals,
    hard_failures: [],
    limitations: receipt.limitations,
  })
  const decision = evaluateAcceptance({
    schema: "goppi.gate_evaluation_request.v1",
    policy: input.gatePolicy,
    evidence,
    current_state: input.machine.lifecycle,
  })
  return sealStageArtifact({
    schema:
      input.execution.kind === "completed"
        ? "goppi.cycle_stage_artifact.v1"
        : "goppi.cycle_stage_artifact.v2",
    run_id: input.runId,
    stage: input.stage,
    stage_input_digest: input.stageInputDigest,
    status: "evaluated",
    execution_attestation: input.executionAttestation,
    measurement_receipt: receipt,
    measurement_reference: measurementReference,
    from_state: input.machine.lifecycle,
    next_state: decision.next_state,
    evidence,
    decision,
    authority: authority(),
    ...(input.executionTime === undefined ? {} : { execution_time: input.executionTime }),
  })
}

type ClosedStageInput = Readonly<{
  executionTime?: z.infer<typeof StageExecutionTimeSchema>
  runId: string
  stage: DevelopmentStage
  stageInputDigest: string
  currentState: PatchLifecycleState
  execution: Extract<StageExecutionResult, { readonly kind: "stopped" }>
}>

export function createClosedStageArtifact(input: ClosedStageInput): StageArtifact {
  const receipt = input.execution.receipt
  if (
    receipt.run_id !== input.runId ||
    receipt.stage !== input.stage ||
    receipt.stage_input_digest !== input.stageInputDigest
  ) {
    throw new CycleError("STAGE_RESULT_INVALID", { reason: "stop_receipt" })
  }
  const rejected = receipt.reason !== "partial"
  return sealStageArtifact({
    schema: "goppi.cycle_stage_artifact.v1",
    run_id: input.runId,
    stage: input.stage,
    stage_input_digest: input.stageInputDigest,
    status: "closed",
    from_state: input.currentState,
    next_state: rejected ? "rejected" : input.currentState,
    classification: rejected ? "rejected" : "indeterminate",
    stop_receipt: receipt,
    reason_codes: [
      receipt.reason === "partial"
        ? "partial_stage"
        : receipt.reason === "budget"
          ? "budget_stop"
          : "hard_failure",
    ],
    hard_failures: receipt.hard_failures,
    limitations: receipt.limitations,
    decision: authority(),
    ...(input.executionTime === undefined ? {} : { execution_time: input.executionTime }),
  })
}

export function authority() {
  return {
    human_review: "required" as const,
    merge_authorized: false as const,
    revert_authorized: false as const,
  }
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function requiredPrimaryRepeat(
  execution: Extract<CompletedStageExecution, { readonly kind: "completed_repeats" }>,
) {
  const primary = execution.repeats[0]
  if (primary === undefined)
    throw new CycleError("STAGE_RESULT_INVALID", { reason: "repeat_primary" })
  return primary
}
