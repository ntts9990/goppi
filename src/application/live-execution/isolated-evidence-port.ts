import type { DevelopmentStage } from "../../contracts/stage.js"
import type { LocalPrivateCase } from "../../evalset/local-authoring.js"
import type { EvalCase } from "../../evalset/types.js"
import { projectFileExists, type ReadProjectByteBudget } from "../../project/artifacts.js"
import type { CapturedOutput } from "../../runtime/captured-stream.js"
import type {
  DockerProcessReceipt,
  DockerProcessRequestV1,
  DockerProcessRequestV2,
} from "../../runtime/docker-contracts.js"
import {
  type ProducerCredentialScanAttestation,
  type ProducerCredentialScanResult,
  scanAndAttestProducerCredentials,
} from "../../security/credential-leak-scan.js"
import type { candidateOutputRequest } from "./arm-requests.js"
import {
  type EvaluationUnitIdentity,
  EvaluationUnitIdentityProjectionSchema,
  type PreparedCaseCheckpoint,
  type PreparedCasePayload,
  sameEvaluationUnitIdentity,
  sealPreparedCase,
  ValidatedEvaluationUnitIdentitySchema,
} from "./evaluation-checkpoint-contracts.js"
import {
  PREPARED_CASE_MAX_BYTES,
  PRODUCER_OUTPUT_CHECKPOINT_MAX_BYTES,
  readPreparedCaseCheckpoint,
  readProducerCheckpoint,
  readScorerSettlementCheckpoint,
  SCORER_SETTLEMENT_MAX_BYTES,
  scorerSettlementCheckpointPath,
  writePreparedCaseCheckpoint,
  writeProducerFailureCheckpointV3,
  writeProducerOutputCheckpointV2,
  writeScorerSettlementCheckpoint,
} from "./evaluation-checkpoint-store.js"
import { assertLocalReceiptMatchesRequest } from "./execution-port.js"
import { LOCAL_RUN_INVENTORY_PRESENCE_MAX_BYTES } from "./inventory-presence.js"
import {
  auditIsolatedArmInventory,
  createIsolatedHistoryGuard,
  type IsolatedArmAuditUnit,
  inspectProducerSource,
  inspectScorerSource,
  verifyPreparedRunnerSources,
  verifyProducerFailureSource,
  verifyProducerOutputSource,
  verifyScorerSettlementSource,
} from "./isolated-source-validation.js"
import { LOCAL_OBSERVATION_MAX_BYTES, recordLocalObservation } from "./observation-store.js"
import { LocalDockerStageError } from "./paired-errors.js"
import {
  type AnyProducerFailureCheckpoint,
  ProducerFailurePayloadV3Schema,
  type ProducerFailureWritePayload,
  sealProducerFailureV3,
} from "./producer-failure-checkpoint.js"
import {
  type AnyProducerOutputCheckpoint,
  ProducerOutputPayloadV2Schema,
  type ProducerOutputWritePayload,
  sealProducerOutputV2,
} from "./producer-output-checkpoint.js"
import type { CurrentLocalRunReservation } from "./run-store.js"
import {
  type ScorerSettlementCheckpoint,
  type ScorerSettlementContext,
  type ScorerSettlementInput,
  sealScorerSettlement,
} from "./scorer-settlement.js"

export type IsolatedEvidencePort = Readonly<{
  auditArm(identity: EvaluationUnitIdentity, units: readonly IsolatedArmAuditUnit[]): Promise<void>
  readPrepared(
    identity: EvaluationUnitIdentity,
    runnerRequest: DockerProcessRequestV2,
    caseOrder: readonly string[],
  ): Promise<PreparedCaseCheckpoint | undefined>
  writePrepared(
    payload: PreparedCasePayload,
    runnerRequest: DockerProcessRequestV2,
  ): Promise<PreparedCaseCheckpoint>
  recordCandidateOutput(
    identity: EvaluationUnitIdentity,
    request: DockerProcessRequestV2,
    receipt: DockerProcessReceipt,
    rawStdout?: Readonly<{ bytes: number; sha256: string }>,
  ): Promise<void>
  scanProducerOutput(
    credentials: Readonly<Record<string, string>>,
    output: CapturedOutput,
    receipt: DockerProcessReceipt,
  ):
    | Exclude<ProducerCredentialScanResult, { status: "clean" }>
    | Readonly<{ status: "clean"; handle: object }>
  inspectProducer(
    identity: EvaluationUnitIdentity,
    material: IsolatedProducerMaterial,
    request: DockerProcessRequestV2,
    scorerAttemptId: string,
  ): Promise<
    | Readonly<{ kind: "not_started" }>
    | Readonly<{ kind: "receipt_only"; receipt: DockerProcessReceipt }>
    | Readonly<{ kind: "completed"; checkpoint: AnyProducerOutputCheckpoint }>
    | Readonly<{ kind: "failed"; checkpoint: AnyProducerFailureCheckpoint }>
  >
  writeProducer(
    payload: ProducerOutputWritePayload,
    material: IsolatedProducerMaterial,
    handle: object,
  ): Promise<AnyProducerOutputCheckpoint>
  writeProducerFailure(
    payload: ProducerFailureWritePayload,
    material: IsolatedProducerMaterial,
    handle: object,
  ): Promise<AnyProducerFailureCheckpoint>
  recordScorer(
    identity: EvaluationUnitIdentity,
    request: DockerProcessRequestV1,
    receipt: DockerProcessReceipt,
  ): Promise<void>
  inspectScorer(
    context: Omit<ScorerSettlementContext, "scorer_receipt">,
    sources: IsolatedScoredSources,
  ): Promise<
    | Readonly<{ kind: "not_started" }>
    | Readonly<{ kind: "receipt_only"; receipt: DockerProcessReceipt }>
    | Readonly<{
        kind: "settled"
        checkpoint: ScorerSettlementCheckpoint
        receipt: DockerProcessReceipt
      }>
  >
  writeScorer(
    input: ScorerSettlementInput,
    sources: IsolatedScoredSources,
  ): Promise<ScorerSettlementCheckpoint>
}>

export type IsolatedProducerMaterial = Readonly<{
  prepared: PreparedCaseCheckpoint
  privateCase: Pick<LocalPrivateCase, "case_id" | "candidate_call">
  evalCase: Pick<EvalCase, "budget">
  requestInput: Parameters<typeof candidateOutputRequest>[0]
}>

export type IsolatedScoredSources = Readonly<{
  runnerRequests: readonly DockerProcessRequestV2[]
  producerMaterial: IsolatedProducerMaterial
}>

/** A finite allowance for one repeat plus every observation the run can contain by stage end. */
export function createIsolatedEvidenceReadBudget(
  input: Readonly<{
    currentCaseCount: number
    plannedRepeatCount: number
    existingObservationEntries: number
  }>,
): ReadProjectByteBudget {
  const { currentCaseCount, plannedRepeatCount, existingObservationEntries } = input
  if (!Number.isInteger(currentCaseCount) || currentCaseCount < 1 || currentCaseCount > 200)
    throw new TypeError("ISOLATED_CASE_COUNT_INVALID")
  if (!Number.isInteger(plannedRepeatCount) || plannedRepeatCount < 1 || plannedRepeatCount > 100)
    throw new TypeError("ISOLATED_REPEAT_COUNT_INVALID")
  if (!Number.isSafeInteger(existingObservationEntries) || existingObservationEntries < 0)
    throw new TypeError("ISOLATED_OBSERVATION_COUNT_INVALID")
  const perCasePerArm =
    PREPARED_CASE_MAX_BYTES +
    2 * PRODUCER_OUTPUT_CHECKPOINT_MAX_BYTES +
    2 * SCORER_SETTLEMENT_MAX_BYTES +
    16 * (LOCAL_OBSERVATION_MAX_BYTES + LOCAL_RUN_INVENTORY_PRESENCE_MAX_BYTES)
  const maxRunObservationEntries =
    existingObservationEntries + 3 * 2 * currentCaseCount * plannedRepeatCount
  const maxBytes =
    32 * 1_024 * 1_024 +
    2 * currentCaseCount * perCasePerArm +
    3 * maxRunObservationEntries * LOCAL_OBSERVATION_MAX_BYTES
  if (!Number.isSafeInteger(maxBytes) || maxBytes > 8 * 1_024 * 1_024 * 1_024)
    throw new LocalDockerStageError("ISOLATED_EVIDENCE_READ_BUDGET_UNSUPPORTED")
  return { remainingBytes: maxBytes, maxBytes }
}

function consumeProducerScan(
  scans: WeakMap<
    object,
    Readonly<{
      credentials: Readonly<Record<string, string>>
      output: CapturedOutput
      receipt: DockerProcessReceipt
    }>
  >,
  handle: object,
  receiptDigest: string,
  key: Uint8Array,
): ProducerCredentialScanAttestation {
  const snapshot = scans.get(handle)
  scans.delete(handle)
  if (snapshot === undefined || snapshot.receipt.content_digest !== receiptDigest)
    throw new TypeError("ISOLATED_PRODUCER_SCAN_HANDLE_INVALID")
  const scan = scanAndAttestProducerCredentials({ ...snapshot, integrityKey: key })
  if (scan.status === "credential_detected")
    throw new LocalDockerStageError("CREDENTIAL_LEAK_DETECTED")
  if (scan.status === "scan_failed") throw new LocalDockerStageError("CREDENTIAL_SCAN_FAILED")
  return scan.attestation
}

/** Plan all stages from zero so an already completed stage is never charged twice on resume. */
export function createIsolatedRunReadScopes(
  stageCaseCounts: Readonly<Record<DevelopmentStage, number>>,
  plannedRepeatCount: number,
): ReadonlyMap<DevelopmentStage, Parameters<typeof createIsolatedEvidenceReadBudget>[0]> {
  const scopes = new Map<DevelopmentStage, Parameters<typeof createIsolatedEvidenceReadBudget>[0]>()
  let projectedObservations = 0
  for (const stage of ["same_batch", "held_in", "held_out"] as const) {
    const currentCaseCount = stageCaseCounts[stage]
    if (!Number.isInteger(currentCaseCount) || currentCaseCount < 1 || currentCaseCount > 200)
      throw new LocalDockerStageError("ISOLATED_JSON_METHOD_INVALID")
    const scope = {
      currentCaseCount,
      plannedRepeatCount,
      existingObservationEntries: projectedObservations,
    }
    createIsolatedEvidenceReadBudget(scope)
    scopes.set(stage, scope)
    projectedObservations += 3 * 2 * currentCaseCount * plannedRepeatCount
  }
  return scopes
}

/** Compose the existing authenticated stores and attempt inventory under one cycle owner. */
export function createIsolatedEvidencePort(
  input: Readonly<{
    projectRoot: string
    reservation: CurrentLocalRunReservation
    key: Uint8Array
    readBudget: ReadProjectByteBudget
  }>,
): IsolatedEvidencePort {
  const scans = new WeakMap<
    object,
    Readonly<{
      credentials: Readonly<Record<string, string>>
      output: CapturedOutput
      receipt: DockerProcessReceipt
    }>
  >()
  let historyGuard: ReturnType<typeof createIsolatedHistoryGuard> | undefined
  const sources = (checkpoint: PreparedCaseCheckpoint, request: DockerProcessRequestV2) =>
    verifyPreparedRunnerSources({
      projectRoot: input.projectRoot,
      reservation: input.reservation,
      key: input.key,
      budget: input.readBudget,
      preparedCases: [checkpoint],
      runnerRequests: [request],
    })
  const producerSource = (
    producer: AnyProducerOutputCheckpoint,
    material: IsolatedProducerMaterial,
  ) =>
    verifyProducerOutputSource({
      projectRoot: input.projectRoot,
      reservation: input.reservation,
      key: input.key,
      budget: input.readBudget,
      producer,
      ...material,
    })
  const producerFailureSource = (
    producer: AnyProducerFailureCheckpoint,
    material: IsolatedProducerMaterial,
  ) =>
    verifyProducerFailureSource({
      projectRoot: input.projectRoot,
      reservation: input.reservation,
      key: input.key,
      budget: input.readBudget,
      producer,
      ...material,
    })
  const scoredPrerequisites = async (
    context: ScorerSettlementContext,
    sources: IsolatedScoredSources,
  ) => {
    const runnerRequest = sources.runnerRequests.find(
      (request) => request.attempt_id === context.prepared.runner_attempt_id,
    )
    if (runnerRequest === undefined) throw new TypeError("ISOLATED_RUNNER_SOURCE_MISSING")
    await verifyPreparedRunnerSources({
      projectRoot: input.projectRoot,
      reservation: input.reservation,
      key: input.key,
      budget: input.readBudget,
      preparedCases: [context.prepared],
      runnerRequests: [runnerRequest],
    })
    await producerSource(context.producer, sources.producerMaterial)
  }
  const scoredSource = async (
    context: ScorerSettlementContext,
    settlement: ScorerSettlementCheckpoint,
    sources: IsolatedScoredSources,
  ) => {
    await scoredPrerequisites(context, sources)
    await verifyScorerSettlementSource({
      projectRoot: input.projectRoot,
      reservation: input.reservation,
      key: input.key,
      budget: input.readBudget,
      context,
      settlement,
    })
  }
  const recordAttempt = async (
    identityInput: EvaluationUnitIdentity,
    request: DockerProcessRequestV1 | DockerProcessRequestV2,
    receipt: DockerProcessReceipt,
    operation: "candidate_output" | "verifier",
    rawStdout?: Readonly<{ bytes: number; sha256: string }>,
  ) => {
    const identity = ValidatedEvaluationUnitIdentitySchema.parse(
      EvaluationUnitIdentityProjectionSchema.parse(identityInput),
    )
    if (
      identity.run_id !== input.reservation.run_id ||
      request.operation !== operation ||
      (request.schema === "goppi.docker_process_request.v2") !== (operation === "candidate_output")
    ) {
      throw new TypeError("ISOLATED_PROCESS_SOURCE_MISMATCH")
    }
    assertLocalReceiptMatchesRequest(request, receipt)
    await recordLocalObservation(
      input.projectRoot,
      input.reservation,
      {
        ...(identity.repeat_count === 1
          ? {}
          : {
              schema: "goppi.local_process_observation.v2" as const,
              repeat_index: identity.repeat_index,
              repeat_run_id: identity.evidence_run_id,
            }),
        stage: identity.stage,
        variant: identity.arm,
        case_id: identity.case_id,
        operation,
        receipt,
        ...(rawStdout === undefined ? {} : { raw_stdout: rawStdout }),
      },
      input.key,
    )
  }
  return {
    auditArm(identity, units) {
      return auditIsolatedArmInventory({
        projectRoot: input.projectRoot,
        reservation: input.reservation,
        key: input.key,
        budget: input.readBudget,
        identity,
        units,
      })
    },
    async readPrepared(identity, runnerRequest, caseOrder) {
      const checkpoint = await readPreparedCaseCheckpoint(
        input.projectRoot,
        identity,
        input.key,
        input.readBudget,
      )
      if (checkpoint === undefined) {
        historyGuard ??= createIsolatedHistoryGuard({
          projectRoot: input.projectRoot,
          reservation: input.reservation,
          key: input.key,
          budget: input.readBudget,
        })
        const guard = await historyGuard
        guard(identity, caseOrder)
      } else {
        await sources(checkpoint, runnerRequest)
      }
      return checkpoint
    },
    async writePrepared(payload, runnerRequest) {
      const checkpoint = sealPreparedCase(payload, input.key)
      await sources(checkpoint, runnerRequest)
      return writePreparedCaseCheckpoint(input.projectRoot, payload, input.key, input.readBudget)
    },
    async recordCandidateOutput(identityInput, request, receipt, rawStdout) {
      await recordAttempt(identityInput, request, receipt, "candidate_output", rawStdout)
    },
    scanProducerOutput(credentials, output, receipt) {
      const snapshot = {
        credentials: Object.freeze({ ...credentials }),
        output,
        receipt,
      }
      const scan = scanAndAttestProducerCredentials({ ...snapshot, integrityKey: input.key })
      if (scan.status !== "clean") return scan
      const handle = Object.freeze({})
      scans.set(handle, snapshot)
      return { status: "clean", handle }
    },
    async inspectProducer(identity, material, request, scorerAttemptId) {
      if (
        identity.run_id !== input.reservation.run_id ||
        !sameEvaluationUnitIdentity(identity, material.prepared)
      ) {
        throw new TypeError("ISOLATED_PRODUCER_SOURCE_MISMATCH")
      }
      const inspection = await inspectProducerSource({
        projectRoot: input.projectRoot,
        reservation: input.reservation,
        key: input.key,
        budget: input.readBudget,
        prepared: material.prepared,
        privateCase: material.privateCase,
        evalCase: material.evalCase,
        requestInput: material.requestInput,
        request,
        scorerAttemptId,
      })
      const checkpoint = await readProducerCheckpoint(
        input.projectRoot,
        identity,
        input.key,
        input.readBudget,
      )
      if (checkpoint !== undefined) {
        if (checkpoint.schema === "goppi.isolated_json_producer_output.v1")
          throw new LocalDockerStageError("PRODUCER_CREDENTIAL_SCAN_UNATTESTED")
        if (checkpoint.schema === "goppi.isolated_json_producer_output.v2") {
          inspection.verifyOutput(checkpoint)
          return { kind: "completed", checkpoint }
        }
        if (checkpoint.schema === "goppi.isolated_json_producer_failure.v1")
          throw new LocalDockerStageError("PRODUCER_CREDENTIAL_SCAN_UNATTESTED")
        inspection.verifyFailure(checkpoint)
        return { kind: "failed", checkpoint }
      }
      if (inspection.scorerStarted) throw new TypeError("ISOLATED_PRODUCER_HISTORY_CONFLICT")
      return inspection.receipt === undefined
        ? { kind: "not_started" }
        : { kind: "receipt_only", receipt: inspection.receipt }
    },
    async writeProducer(payload, material, handle) {
      const credential_scan = consumeProducerScan(
        scans,
        handle,
        payload.producer_receipt_digest,
        input.key,
      )
      const stored = ProducerOutputPayloadV2Schema.parse({
        ...payload,
        schema: "goppi.isolated_json_producer_output.v2",
        credential_scan,
      })
      const checkpoint = sealProducerOutputV2(stored, input.key)
      await producerSource(checkpoint, material)
      return writeProducerOutputCheckpointV2(input.projectRoot, stored, input.key, input.readBudget)
    },
    async writeProducerFailure(payload, material, handle) {
      const credential_scan = consumeProducerScan(
        scans,
        handle,
        payload.producer_receipt_digest,
        input.key,
      )
      const stored = ProducerFailurePayloadV3Schema.parse({
        ...payload,
        schema: "goppi.isolated_json_producer_failure.v3",
        credential_scan,
      })
      const checkpoint = sealProducerFailureV3(stored, input.key)
      await producerFailureSource(checkpoint, material)
      return writeProducerFailureCheckpointV3(
        input.projectRoot,
        stored,
        input.key,
        input.readBudget,
      )
    },
    async recordScorer(identity, request, receipt) {
      await recordAttempt(identity, request, receipt, "verifier")
    },
    async inspectScorer(contextInput, sources) {
      const inspection = await inspectScorerSource({
        projectRoot: input.projectRoot,
        reservation: input.reservation,
        key: input.key,
        budget: input.readBudget,
        identity: contextInput.producer,
        request: contextInput.scorer_request,
        runnerRequests: sources.runnerRequests,
        privateCase: sources.producerMaterial.privateCase,
        evalCase: sources.producerMaterial.evalCase,
        requestInput: sources.producerMaterial.requestInput,
      })
      const { receipt } = inspection
      if (receipt === undefined) {
        if (
          await projectFileExists(
            input.projectRoot,
            scorerSettlementCheckpointPath(contextInput.producer),
          )
        ) {
          throw new TypeError("ISOLATED_SCORER_SOURCE_MISSING")
        }
        return { kind: "not_started" }
      }
      const context = { ...contextInput, scorer_receipt: receipt }
      const checkpoint = await readScorerSettlementCheckpoint(
        input.projectRoot,
        context,
        input.key,
        input.readBudget,
      )
      if (checkpoint === undefined) return { kind: "receipt_only", receipt }
      await scoredPrerequisites(context, sources)
      inspection.verifySettlement(context, checkpoint)
      return { kind: "settled", checkpoint, receipt }
    },
    async writeScorer(settlementInput, sources) {
      const checkpoint = sealScorerSettlement(settlementInput, input.key)
      await scoredSource(settlementInput, checkpoint, sources)
      return writeScorerSettlementCheckpoint(
        input.projectRoot,
        settlementInput,
        input.key,
        input.readBudget,
      )
    },
  }
}
