import { join } from "node:path"
import { createFileStageArtifactStore } from "../../artifacts/store.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { loadApprovedEvalset } from "../../evalset/storage.js"
import {
  type MeasurementReceipt,
  sealMeasurementReceiptReference,
  sealStageExecutionAttestation,
} from "../../measurement/receipts.js"
import { sealStoredArtifactAttestation } from "../../measurement/stored-artifact-attestation.js"
import { readProjectFile } from "../../project/artifacts.js"
import { ProjectConfigSchema } from "../../project/contracts.js"
import { writeImmutableProjectJson } from "../../project/immutable-artifacts.js"
import { parseStageExecution } from "../cycle/boundaries.js"
import { executionBindingDigest } from "../cycle/execution-attestation.js"
import {
  type ManualCycleResult,
  runManualCycle,
  type StageExecutionRequest,
} from "../cycle/service.js"
import {
  createFixturePatch,
  createFixturePolicy,
  FIXTURE_ATTESTATION_KEY,
  FIXTURE_LEDGER_DIGEST,
  FIXTURE_MEASUREMENT_POLICY,
} from "./data.js"
import { executeFixtureStage } from "./execution.js"

export type FixtureCycleOptions = Readonly<{
  readonly root: string
  readonly draftDigest: string
  readonly pauseAfter?: "same_batch" | "held_in" | "held_out"
  readonly resumeRunId?: string
}>

export async function runFixtureCycle(options: FixtureCycleOptions): Promise<ManualCycleResult> {
  const projectFile = join(options.root, ".goppi", "config.json")
  const config = ProjectConfigSchema.parse(
    JSON.parse(await readProjectFile(options.root, ".goppi/config.json")),
  )
  const artifactStore = createFileStageArtifactStore(join(options.root, ".goppi"))
  const input = {
    schema: "goppi.manual_cycle_request.v1",
    approved_draft_digest: options.draftDigest,
    patch: createFixturePatch(),
    ...(options.pauseAfter === undefined ? {} : { pause_after_stage: options.pauseAfter }),
    ...(options.resumeRunId === undefined ? {} : { resume_run_id: options.resumeRunId }),
  }
  return runManualCycle(input, {
    context: {
      projectFile,
      projectConfigDigest: config.content_digest,
      measurementPolicy: FIXTURE_MEASUREMENT_POLICY,
      gatePolicy: createFixturePolicy(),
      artifactAttestationKey: FIXTURE_ATTESTATION_KEY,
    },
    artifactStore,
    loadApproved: loadApprovedEvalset,
    executeStage: async (request) => executeFixtureStage(request),
    attestExecution: async (rawExecution, request) => attestExecution(rawExecution, request),
    attestStoredArtifact: async (artifact) =>
      sealStoredArtifactAttestation(
        {
          schema: "goppi.stored_artifact_attestation.v1",
          run_id: artifact.run_id,
          stage: artifact.stage,
          stage_input_digest: artifact.stage_input_digest,
          artifact_digest: artifact.content_digest,
          ledger_digest: FIXTURE_LEDGER_DIGEST,
        },
        FIXTURE_ATTESTATION_KEY,
      ),
    storeMeasurementReceipt: async (receipt) => storeMeasurementReceipt(options.root, receipt),
  })
}

function attestExecution(rawExecution: unknown, request: StageExecutionRequest) {
  const execution = parseStageExecution(rawExecution)
  if (execution.kind !== "completed") {
    throw new FixtureCycleError("EXECUTION_NOT_COMPLETED")
  }
  return sealStageExecutionAttestation({
    schema: "goppi.stage_execution_attestation.v1",
    run_id: request.run_id,
    stage: request.stage,
    stage_input_digest: request.stage_input_digest,
    project_config_digest: request.project_config_digest,
    case_ids: execution.baseline.outcomes.map((outcome) => outcome.case_id),
    baseline: {
      evidence_digest: execution.baseline.content_digest,
      trace_digest: execution.baseline.trace_digest,
      binding_digest: executionBindingDigest(execution.baseline),
    },
    candidate: {
      evidence_digest: execution.candidate.content_digest,
      trace_digest: execution.candidate.trace_digest,
      binding_digest: executionBindingDigest(execution.candidate),
    },
  })
}

async function storeMeasurementReceipt(root: string, receipt: MeasurementReceipt) {
  const digestName = receipt.content_digest.slice("sha256:".length)
  await writeImmutableProjectJson(root, `.goppi/evidence/measurements/${digestName}.json`, receipt)
  return sealMeasurementReceiptReference({
    schema: "goppi.measurement_receipt_reference.v1",
    run_id: receipt.run_id,
    stage: receipt.stage,
    stage_input_digest: receipt.stage_input_digest,
    receipt_digest: receipt.content_digest,
    storage_key_digest: calculateLengthPrefixedSha256([
      "goppi:fixture-measurement-storage:v1",
      receipt.content_digest,
    ]),
  })
}

class FixtureCycleError extends Error {
  constructor(readonly code: "EXECUTION_NOT_COMPLETED") {
    super(code)
    this.name = "FixtureCycleError"
  }
}
