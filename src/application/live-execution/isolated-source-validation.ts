import type { StageArtifact } from "../../artifacts/contracts.js"
import {
  CANDIDATE_JSON_SCORER_ID,
  calculateCandidateJsonCallDigest,
} from "../../evalset/candidate-call-contracts.js"
import { type LocalPrivateCase, loadLocalPrivateCases } from "../../evalset/local-authoring.js"
import { orderedDevelopmentStageCaseIds } from "../../evalset/stage-partition.js"
import { loadApprovedEvalset } from "../../evalset/storage.js"
import type { EvalCase } from "../../evalset/types.js"
import { calculateRepeatRunId } from "../../measurement/repeat-evidence.js"
import type { ReadProjectByteBudget } from "../../project/artifacts.js"
import { CapturedStream } from "../../runtime/captured-stream.js"
import {
  type DockerProcessReceipt,
  type DockerProcessRequestV1,
  type DockerProcessRequestV2,
  validateDockerProcessRequest,
} from "../../runtime/docker-contracts.js"
import { producerCredentialScanMatchesReceipt } from "../../security/credential-leak-scan.js"
import { candidateOutputRequest } from "./arm-requests.js"
import { calculateLocalAttemptId } from "./attempt-identity.js"
import { CandidateOutputAdmissionError } from "./candidate-output-script.js"
import {
  type EvaluationUnitIdentity,
  EvaluationUnitIdentitySchema,
  type PreparedCaseCheckpoint,
  sameEvaluationUnitIdentity,
  verifyPreparedCase,
} from "./evaluation-checkpoint-contracts.js"
import {
  readPreparedCaseCheckpoint,
  readProducerCheckpoint,
} from "./evaluation-checkpoint-store.js"
import { assertLocalReceiptMatchesRequest } from "./execution-port.js"
import { MAX_LOCAL_RUN_INVENTORY_READ_BYTES } from "./inventory-file-names.js"
import { loadRequiredLocalObservations, readLocalObservation } from "./observation-store.js"
import { LocalDockerStageError } from "./paired-errors.js"
import type { LocalDockerCyclePlan } from "./plan.js"
import {
  type AnyProducerFailureCheckpoint,
  verifyAnyProducerFailure,
} from "./producer-failure-checkpoint.js"
import {
  type AnyProducerOutputCheckpoint,
  verifyAnyProducerOutput,
} from "./producer-output-checkpoint.js"
import type { CurrentLocalRunReservation, LocalReceiptObservation } from "./run-store.js"
import {
  type ScorerSettlementCheckpoint,
  type ScorerSettlementContext,
  verifyScorerSettlement,
} from "./scorer-settlement.js"

/** A reused isolated stage must still prove every producer scan before a later stage may spend. */
export async function assertReusableStageProducerSources(
  input: Readonly<{
    projectRoot: string
    reservation: CurrentLocalRunReservation
    plan: LocalDockerCyclePlan
    artifact: StageArtifact
    observations: readonly LocalReceiptObservation[]
    key: Uint8Array
  }>,
): Promise<void> {
  if (input.artifact.status !== "evaluated" || input.reservation.backend !== "docker") return
  const budget: ReadProjectByteBudget = {
    remainingBytes: MAX_LOCAL_RUN_INVENTORY_READ_BYTES,
    maxBytes: MAX_LOCAL_RUN_INVENTORY_READ_BYTES,
  }
  const approved = await loadApprovedEvalset(
    `${input.projectRoot}/goppi.project.json`,
    input.plan.approved_draft,
    { maxBytes: 8 * 1_024 * 1_024, budget },
  )
  if (
    !approved.evalset.cases.every(
      (evalCase) =>
        evalCase.candidate_call_digest !== undefined &&
        evalCase.verifier.verifier_id === CANDIDATE_JSON_SCORER_ID,
    )
  )
    return
  const privateCases = await loadLocalPrivateCases(
    input.projectRoot,
    approved,
    input.artifact.stage,
    {
      readOptions: { maxBytes: 8 * 1_024 * 1_024, budget },
    },
  )
  const privateById = new Map(privateCases.map((item) => [item.case_id, item]))
  const publicById = new Map(approved.evalset.cases.map((item) => [item.case_id, item]))
  const caseIds = orderedDevelopmentStageCaseIds(approved.partition, input.artifact.stage)
  for (let repeatIndex = 0; repeatIndex < input.plan.repeats; repeatIndex += 1)
    for (const arm of ["baseline", "candidate"] as const)
      for (const caseId of caseIds) {
        const identity = EvaluationUnitIdentitySchema.parse({
          run_id: input.reservation.run_id,
          stage: input.artifact.stage,
          stage_input_digest: input.artifact.stage_input_digest,
          repeat_count: input.plan.repeats,
          repeat_index: repeatIndex,
          evidence_run_id:
            input.plan.repeats === 1
              ? input.reservation.run_id
              : calculateRepeatRunId({
                  runId: input.reservation.run_id,
                  stage: input.artifact.stage,
                  stageInputDigest: input.artifact.stage_input_digest,
                  repeatIndex,
                }),
          arm,
          case_id: caseId,
        })
        const prepared = await readPreparedCaseCheckpoint(
          input.projectRoot,
          identity,
          input.key,
          budget,
        )
        if (prepared === undefined) throw new TypeError("LOCAL_EVIDENCE_REQUIRED_SOURCE_MISSING")
        const privateCase = privateById.get(caseId)
        const evalCase = publicById.get(caseId)
        if (privateCase === undefined || evalCase === undefined)
          throw new TypeError("LOCAL_EVIDENCE_REQUIRED_SOURCE_MISSING")
        const producer = await readProducerCheckpoint(
          input.projectRoot,
          identity,
          input.key,
          budget,
        )
        if (producer === undefined) {
          if (prepared.disposition !== "completed" || prepared.answer === undefined) continue
          let request: ReturnType<typeof candidateOutputRequest>
          try {
            request = candidateOutputRequest(
              {
                runner: input.plan.runner,
                resources: input.plan.resources,
                harness: { bind: reusableSnapshotBind(input.reservation, arm) },
                ...(input.plan.case_images === undefined
                  ? {}
                  : { caseImages: input.plan.case_images }),
              },
              privateCase,
              evalCase,
              prepared.answer,
              calculateLocalAttemptId(
                { run_id: input.reservation.run_id, stage: input.artifact.stage },
                arm,
                caseId,
                "candidate_output",
                input.plan.repeats === 1 ? undefined : { runId: identity.evidence_run_id },
                "docker",
              ),
            )
          } catch (cause) {
            if (cause instanceof CandidateOutputAdmissionError) continue
            throw cause
          }
          const receipt = findRecordedDockerReceipt(
            input.reservation,
            prepared,
            request,
            "candidate_output",
            input.observations,
          )
          if (
            receipt === undefined ||
            (receipt.termination_reason === "completed" &&
              receipt.exit_code === 0 &&
              receipt.output_available)
          )
            throw new TypeError("ISOLATED_PRODUCER_SOURCE_MISSING")
          continue
        }
        if (
          producer.schema === "goppi.isolated_json_producer_output.v1" ||
          producer.schema === "goppi.isolated_json_producer_failure.v1"
        )
          throw new LocalDockerStageError("PRODUCER_CREDENTIAL_SCAN_UNATTESTED")
        const sourceInput = {
          projectRoot: input.projectRoot,
          reservation: input.reservation,
          key: input.key,
          budget,
          prepared,
          privateCase,
          evalCase,
          requestInput: {
            runner: input.plan.runner,
            resources: input.plan.resources,
            harness: { bind: reusableSnapshotBind(input.reservation, arm) },
            ...(input.plan.case_images === undefined ? {} : { caseImages: input.plan.case_images }),
          },
        }
        if (producer.schema === "goppi.isolated_json_producer_output.v2")
          verifyProducerOutputSourceFromInventory({ ...sourceInput, producer }, input.observations)
        else
          verifyProducerFailureSourceFromInventory({ ...sourceInput, producer }, input.observations)
      }
}

function reusableSnapshotBind(
  reservation: CurrentLocalRunReservation,
  arm: "baseline" | "candidate",
) {
  return {
    source_leaf_relative: `.goppi/workspaces/${reservation.workspace_namespace}/${arm}`,
    source_digest:
      arm === "baseline"
        ? reservation.baseline_snapshot_digest
        : reservation.candidate_snapshot_digest,
    target: "/goppi/harness" as const,
    mode: "readonly" as const,
  }
}

/**
 * Resolve every prepared runner reference against the run's authenticated observation inventory.
 * Requests must be reconstructed from the approved case and sealed plan by the caller; this
 * check establishes their identity with the recorded receipts, not approval of their contents.
 */
export async function verifyPreparedRunnerSources(
  input: Readonly<{
    projectRoot: string
    reservation: CurrentLocalRunReservation
    key: Uint8Array
    budget: ReadProjectByteBudget
    preparedCases: readonly PreparedCaseCheckpoint[]
    runnerRequests: readonly DockerProcessRequestV2[]
  }>,
): Promise<void> {
  const observations: LocalReceiptObservation[] = []
  for (const request of input.runnerRequests) {
    const observation = await readLocalObservation(
      input.projectRoot,
      input.reservation,
      request.attempt_id,
      input.key,
      input.budget,
    )
    if (observation !== undefined) observations.push(observation)
  }
  verifyPreparedRunnerSourcesFromInventory(input, observations)
}

export function verifyPreparedRunnerSourcesFromInventory(
  input: Parameters<typeof verifyPreparedRunnerSources>[0],
  observations: readonly LocalReceiptObservation[],
): void {
  if (
    input.reservation.backend !== "docker" ||
    input.preparedCases.length === 0 ||
    input.preparedCases.length !== input.runnerRequests.length ||
    new Set(input.preparedCases.map((item) => item.case_id)).size !== input.preparedCases.length
  ) {
    throw new TypeError("ISOLATED_RUNNER_SOURCE_MISMATCH")
  }
  for (const [index, raw] of input.preparedCases.entries()) {
    const prepared = verifyPreparedCase(raw, input.key)
    const request = input.runnerRequests[index]
    if (
      request === undefined ||
      prepared.run_id !== input.reservation.run_id ||
      request.attempt_id !== prepared.runner_attempt_id ||
      (request.operation !== "runner" && request.operation !== "conformance")
    ) {
      throw new TypeError("ISOLATED_RUNNER_SOURCE_MISMATCH")
    }
    const validated = validateDockerProcessRequest(request)
    if (!validated.ok || validated.requestDigest !== prepared.runner_request_digest)
      throw new TypeError("ISOLATED_RUNNER_SOURCE_MISMATCH")
    const matching = observations.filter((observation) =>
      matchesUnitObservation(observation, prepared, "runner", prepared.runner_attempt_id),
    )
    const observation = matching[0]
    if (
      matching.length !== 1 ||
      observation === undefined ||
      observation.receipt.schema !== "goppi.docker_process_receipt.v1" ||
      observation.receipt.content_digest !== prepared.runner_receipt_digest
    ) {
      throw new TypeError("ISOLATED_RUNNER_SOURCE_MISSING")
    }
    assertLocalReceiptMatchesRequest(request, observation.receipt)
  }
}

/** Producer output is reusable only when its exact request and stdout bytes match a receipt. */
export async function verifyProducerOutputSource(
  input: Readonly<{
    projectRoot: string
    reservation: CurrentLocalRunReservation
    key: Uint8Array
    budget: ReadProjectByteBudget
    prepared: PreparedCaseCheckpoint
    producer: AnyProducerOutputCheckpoint
    privateCase: Pick<LocalPrivateCase, "case_id" | "candidate_call">
    evalCase: Pick<EvalCase, "budget">
    requestInput: Parameters<typeof candidateOutputRequest>[0]
  }>,
): Promise<void> {
  const observation = await readLocalObservation(
    input.projectRoot,
    input.reservation,
    input.producer.producer_attempt_id,
    input.key,
    input.budget,
  )
  verifyProducerOutputSourceFromInventory(input, observation === undefined ? [] : [observation])
}

export async function verifyProducerFailureSource(
  input: Omit<Parameters<typeof verifyProducerOutputSource>[0], "producer"> &
    Readonly<{ producer: AnyProducerFailureCheckpoint }>,
): Promise<void> {
  const observation = await readLocalObservation(
    input.projectRoot,
    input.reservation,
    input.producer.producer_attempt_id,
    input.key,
    input.budget,
  )
  verifyProducerFailureSourceFromInventory(input, observation === undefined ? [] : [observation])
}

/** An authenticated attempt without its output checkpoint is observable, never a fresh attempt. */
export async function inspectProducerSource(
  input: Omit<Parameters<typeof verifyProducerOutputSource>[0], "producer"> &
    Readonly<{ request: DockerProcessRequestV2; scorerAttemptId: string }>,
): Promise<
  Readonly<{
    receipt: DockerProcessReceipt | undefined
    scorerStarted: boolean
    verifyOutput(producer: AnyProducerOutputCheckpoint): void
    verifyFailure(failure: AnyProducerFailureCheckpoint): void
  }>
> {
  const producerObservation = await readLocalObservation(
    input.projectRoot,
    input.reservation,
    input.request.attempt_id,
    input.key,
    input.budget,
  )
  const scorerObservation = await readLocalObservation(
    input.projectRoot,
    input.reservation,
    input.scorerAttemptId,
    input.key,
    input.budget,
  )
  const observations = producerObservation === undefined ? [] : [producerObservation]
  if (
    scorerObservation !== undefined &&
    !matchesUnitObservation(scorerObservation, input.prepared, "verifier", input.scorerAttemptId)
  ) {
    throw new TypeError("ISOLATED_PRODUCER_HISTORY_CONFLICT")
  }
  const receipt = findRecordedDockerReceipt(
    input.reservation,
    input.prepared,
    input.request,
    "candidate_output",
    observations,
  )
  return {
    receipt,
    scorerStarted: scorerObservation !== undefined,
    verifyOutput: (producer) =>
      verifyProducerOutputSourceFromInventory({ ...input, producer }, observations),
    verifyFailure: (producer) =>
      verifyProducerFailureSourceFromInventory({ ...input, producer }, observations),
  }
}

export function verifyProducerOutputSourceFromInventory(
  input: Parameters<typeof verifyProducerOutputSource>[0],
  observations: readonly LocalReceiptObservation[],
): void {
  const producer = verifyAnyProducerOutput(input.producer, input.key)
  const observation = producerObservation({ ...input, producer }, observations)
  if (
    producer.schema !== "goppi.isolated_json_producer_output.v2" ||
    !producerCredentialScanMatchesReceipt(producer.credential_scan, observation.receipt) ||
    observation.receipt.termination_reason !== "completed" ||
    observation.receipt.exit_code !== 0 ||
    observation.receipt.oom_killed ||
    observation.receipt.container_id === null ||
    observation.receipt.output_available !== true ||
    observation.raw_stdout?.bytes !== producer.raw_stdout_bytes ||
    observation.raw_stdout.sha256 !== producer.raw_stdout_sha256 ||
    observation.receipt.stdout_digest !==
      CapturedStream.ofExactText(producer.output_text)?.digest("stdout")
  ) {
    throw new TypeError("ISOLATED_PRODUCER_SOURCE_MISMATCH")
  }
}

export function verifyProducerFailureSourceFromInventory(
  input: Omit<Parameters<typeof verifyProducerOutputSource>[0], "producer"> &
    Readonly<{ producer: AnyProducerFailureCheckpoint }>,
  observations: readonly LocalReceiptObservation[],
): void {
  const producer = verifyAnyProducerFailure(input.producer, input.key)
  const observation = producerObservation({ ...input, producer }, observations)
  // Output within the cap is bound to the receipt by its kept bytes. Output over it keeps none, and
  // its observation then keeps no raw stdout either (`admitCandidateOutput`); the credential scan
  // still binds the record to the receipt's stream digests. Empty output keeps no raw stdout in
  // its observation, which records at least a byte, so the receipt's digest of it binds it.
  const raw =
    producer.raw_stdout_base64 === undefined
      ? undefined
      : Buffer.from(producer.raw_stdout_base64, "base64")
  if (
    producer.schema === "goppi.isolated_json_producer_failure.v1" ||
    !producerCredentialScanMatchesReceipt(producer.credential_scan, observation.receipt) ||
    observation.receipt.termination_reason !== "completed" ||
    observation.receipt.exit_code !== 0 ||
    observation.receipt.oom_killed ||
    observation.receipt.container_id === null ||
    observation.receipt.output_available !== true ||
    (raw === undefined
      ? observation.raw_stdout !== undefined
      : raw.byteLength === 0
        ? observation.raw_stdout !== undefined ||
          observation.receipt.stdout_digest !== CapturedStream.of(raw).digest("stdout")
        : observation.raw_stdout?.bytes !== producer.raw_stdout_bytes ||
          observation.raw_stdout.sha256 !== producer.raw_stdout_sha256 ||
          observation.receipt.stdout_digest !== CapturedStream.of(raw).digest("stdout"))
  ) {
    throw new TypeError("ISOLATED_PRODUCER_SOURCE_MISMATCH")
  }
}

function producerObservation(
  input: Omit<Parameters<typeof verifyProducerOutputSource>[0], "producer"> &
    Readonly<{ producer: AnyProducerOutputCheckpoint | AnyProducerFailureCheckpoint }>,
  observations: readonly LocalReceiptObservation[],
): LocalReceiptObservation & Readonly<{ receipt: DockerProcessReceipt }> {
  const prepared = verifyPreparedCase(input.prepared, input.key)
  const producer = input.producer
  if (
    input.reservation.backend !== "docker" ||
    prepared.run_id !== input.reservation.run_id ||
    prepared.disposition !== "completed" ||
    prepared.answer === undefined ||
    !sameEvaluationUnitIdentity(prepared, producer) ||
    producer.prepared_case_digest !== prepared.content_digest ||
    producer.evalset_digest !== prepared.evalset_digest ||
    producer.candidate_call_digest !== prepared.candidate_call_digest ||
    input.privateCase.case_id !== prepared.case_id ||
    input.privateCase.candidate_call === undefined ||
    calculateCandidateJsonCallDigest(input.privateCase.candidate_call) !==
      producer.candidate_call_digest
  ) {
    throw new TypeError("ISOLATED_PRODUCER_SOURCE_MISMATCH")
  }
  const request = candidateOutputRequest(
    input.requestInput,
    input.privateCase,
    input.evalCase,
    prepared.answer,
    producer.producer_attempt_id,
  )
  const validated = validateDockerProcessRequest(request)
  if (!validated.ok || validated.requestDigest !== producer.producer_request_digest)
    throw new TypeError("ISOLATED_PRODUCER_SOURCE_MISMATCH")
  const matching = observations.filter((observation) =>
    matchesUnitObservation(observation, producer, "candidate_output", producer.producer_attempt_id),
  )
  const observation = matching[0]
  if (
    matching.length !== 1 ||
    observation === undefined ||
    observation.receipt.schema !== "goppi.docker_process_receipt.v1" ||
    observation.receipt.content_digest !== producer.producer_receipt_digest
  ) {
    throw new TypeError("ISOLATED_PRODUCER_SOURCE_MISSING")
  }
  assertLocalReceiptMatchesRequest(request, observation.receipt)
  return observation as LocalReceiptObservation & Readonly<{ receipt: DockerProcessReceipt }>
}

/** A signed scorer result must also name the authenticated local verifier observation. */
export async function verifyScorerSettlementSource(
  input: Readonly<{
    projectRoot: string
    reservation: CurrentLocalRunReservation
    key: Uint8Array
    budget: ReadProjectByteBudget
    context: ScorerSettlementContext
    settlement: ScorerSettlementCheckpoint
  }>,
): Promise<void> {
  const observation = await readLocalObservation(
    input.projectRoot,
    input.reservation,
    input.context.scorer_request.attempt_id,
    input.key,
    input.budget,
  )
  assertScorerSettlementSource(input, observation === undefined ? [] : [observation])
}

function assertScorerSettlementSource(
  input: Parameters<typeof verifyScorerSettlementSource>[0],
  observations: readonly LocalReceiptObservation[],
): ScorerSettlementCheckpoint {
  const settlement = verifyScorerSettlement(input.settlement, input.context, input.key)
  if (input.reservation.backend !== "docker" || settlement.run_id !== input.reservation.run_id) {
    throw new TypeError("ISOLATED_SCORER_SOURCE_MISMATCH")
  }
  const matching = observations.filter((observation) =>
    matchesUnitObservation(observation, settlement, "verifier", settlement.scorer_attempt_id),
  )
  const observation = matching[0]
  if (
    matching.length !== 1 ||
    observation === undefined ||
    observation.receipt.schema !== "goppi.docker_process_receipt.v1" ||
    observation.receipt.content_digest !== settlement.scorer_receipt_digest
  ) {
    throw new TypeError("ISOLATED_SCORER_SOURCE_MISSING")
  }
  assertLocalReceiptMatchesRequest(input.context.scorer_request, observation.receipt)
  return settlement
}

/** One authenticated snapshot supports both scorer recovery and its complete source check. */
export async function inspectScorerSource(
  input: Omit<Parameters<typeof verifyScoredIsolatedSource>[0], "context" | "settlement"> &
    Readonly<{ identity: EvaluationUnitIdentity; request: DockerProcessRequestV1 }>,
): Promise<
  Readonly<{
    receipt: DockerProcessReceipt | undefined
    verifySettlement(
      context: ScorerSettlementContext,
      settlement: ScorerSettlementCheckpoint,
    ): ScorerSettlementCheckpoint
  }>
> {
  const observation = await readLocalObservation(
    input.projectRoot,
    input.reservation,
    input.request.attempt_id,
    input.key,
    input.budget,
  )
  const observations = observation === undefined ? [] : [observation]
  const receipt = findRecordedDockerReceipt(
    input.reservation,
    input.identity,
    input.request,
    "verifier",
    observations,
  )
  return {
    receipt,
    verifySettlement: (context, settlement) =>
      assertScorerSettlementSource({ ...input, context, settlement }, observations),
  }
}

export function findRecordedDockerReceipt(
  reservation: CurrentLocalRunReservation,
  identity: EvaluationUnitIdentity,
  request: DockerProcessRequestV1 | DockerProcessRequestV2,
  operation: "candidate_output" | "verifier",
  observations: readonly LocalReceiptObservation[],
): DockerProcessReceipt | undefined {
  if (
    request.operation !== operation ||
    (operation === "candidate_output") !== (request.schema === "goppi.docker_process_request.v2")
  ) {
    throw new TypeError("ISOLATED_PROCESS_SOURCE_MISMATCH")
  }
  const matching = observations.filter(
    (observation) => observation.receipt.attempt_id === request.attempt_id,
  )
  if (matching.length === 0) return undefined
  const observation = matching[0]
  if (
    matching.length !== 1 ||
    observation === undefined ||
    reservation.backend !== "docker" ||
    observation.receipt.schema !== "goppi.docker_process_receipt.v1" ||
    !matchesUnitObservation(observation, identity, operation, request.attempt_id)
  ) {
    throw new TypeError("ISOLATED_PROCESS_SOURCE_MISMATCH")
  }
  assertLocalReceiptMatchesRequest(request, observation.receipt)
  return observation.receipt
}

/** One authenticated inventory read must support all three sources before a scored result is used. */
export async function verifyScoredIsolatedSource(
  input: Readonly<{
    projectRoot: string
    reservation: CurrentLocalRunReservation
    key: Uint8Array
    budget: ReadProjectByteBudget
    context: ScorerSettlementContext
    settlement: ScorerSettlementCheckpoint
    runnerRequests: readonly DockerProcessRequestV2[]
    privateCase: Pick<LocalPrivateCase, "case_id" | "candidate_call">
    evalCase: Pick<EvalCase, "budget">
    requestInput: Parameters<typeof candidateOutputRequest>[0]
  }>,
): Promise<ScorerSettlementCheckpoint> {
  const observations = await loadRequiredLocalObservations(
    input.projectRoot,
    input.reservation,
    input.key,
    input.budget,
  )
  return assertScoredIsolatedSource(input, observations)
}

/** Reuse one authenticated observation enumeration across every scored unit in a read-only view. */
export function verifyScoredIsolatedSourceFromInventory(
  input: Parameters<typeof verifyScoredIsolatedSource>[0],
  observations: readonly LocalReceiptObservation[],
): ScorerSettlementCheckpoint {
  return assertScoredIsolatedSource(input, observations)
}

function assertScoredIsolatedSource(
  input: Parameters<typeof verifyScoredIsolatedSource>[0],
  observations: readonly LocalReceiptObservation[],
): ScorerSettlementCheckpoint {
  verifyPreparedRunnerSourcesFromInventory(
    {
      ...input,
      preparedCases: input.context.prepared_case_set,
      runnerRequests: input.runnerRequests,
    },
    observations,
  )
  verifyProducerOutputSourceFromInventory(
    {
      ...input,
      prepared: input.context.prepared,
      producer: input.context.producer,
    },
    observations,
  )
  return assertScorerSettlementSource(input, observations)
}

export type IsolatedArmAuditUnit = Readonly<{
  caseId: string
  runnerAttemptId: string
  producerAttemptId?: string
  scorerAttemptId?: string
}>

/** One final authenticated inventory read rejects missing or extra attempts before publication. */
export async function auditIsolatedArmInventory(
  input: Readonly<{
    projectRoot: string
    reservation: CurrentLocalRunReservation
    key: Uint8Array
    budget: ReadProjectByteBudget
    identity: EvaluationUnitIdentity
    units: readonly IsolatedArmAuditUnit[]
  }>,
): Promise<void> {
  const observations = await loadRequiredLocalObservations(
    input.projectRoot,
    input.reservation,
    input.key,
    input.budget,
  )
  assertIsolatedArmInventory(input, observations)
}

function assertIsolatedArmInventory(
  input: Readonly<{
    reservation: CurrentLocalRunReservation
    identity: EvaluationUnitIdentity
    units: readonly IsolatedArmAuditUnit[]
  }>,
  observations: readonly LocalReceiptObservation[],
): void {
  if (
    input.reservation.backend !== "docker" ||
    input.identity.run_id !== input.reservation.run_id ||
    input.units.length === 0 ||
    new Set(input.units.map((unit) => unit.caseId)).size !== input.units.length
  ) {
    throw new TypeError("ISOLATED_ARM_INVENTORY_MISMATCH")
  }
  const expected = new Map<string, string>()
  const attemptIds = new Set<string>()
  for (const unit of input.units) {
    for (const [operation, attemptId] of [
      ["runner", unit.runnerAttemptId],
      ["candidate_output", unit.producerAttemptId],
      ["verifier", unit.scorerAttemptId],
    ] as const) {
      if (attemptId === undefined) continue
      if (attemptIds.has(attemptId)) throw new TypeError("ISOLATED_ARM_INVENTORY_MISMATCH")
      attemptIds.add(attemptId)
      expected.set(`${unit.caseId}\0${operation}`, attemptId)
    }
  }
  let matched = 0
  for (const observation of observations) {
    if (observation.stage !== input.identity.stage || observation.variant !== input.identity.arm)
      continue
    const repeated = "repeat_index" in observation
    // A different repeat can be present, but an incompatible observation shape cannot.
    if (
      repeated !== input.identity.repeat_count > 1 ||
      (repeated && observation.repeat_index >= input.identity.repeat_count) ||
      (repeated &&
        observation.repeat_index === input.identity.repeat_index &&
        observation.repeat_run_id !== input.identity.evidence_run_id)
    )
      throw new TypeError("ISOLATED_ARM_INVENTORY_MISMATCH")
    if (!matchesArmScope(observation, input.identity)) continue
    const key = `${observation.case_id}\0${observation.operation}`
    if (expected.get(key) !== observation.receipt.attempt_id)
      throw new TypeError("ISOLATED_ARM_INVENTORY_MISMATCH")
    expected.delete(key)
    matched += 1
  }
  if (expected.size !== 0 || matched !== attemptIds.size)
    throw new TypeError("ISOLATED_ARM_INVENTORY_MISMATCH")
}

/** Apply the final arm audit to an inventory already authenticated by the caller. */
export function auditIsolatedArmInventoryFromObservations(
  input: Omit<Parameters<typeof auditIsolatedArmInventory>[0], "projectRoot" | "key" | "budget">,
  observations: readonly LocalReceiptObservation[],
): void {
  assertIsolatedArmInventory(input, observations)
}

/** A missing preparation may be a receipt-only prefix only before any later arm process ran. */
export async function assertNoIsolatedDownstreamAttempt(
  input: Readonly<{
    projectRoot: string
    reservation: CurrentLocalRunReservation
    key: Uint8Array
    budget: ReadProjectByteBudget
    identity: EvaluationUnitIdentity
    caseOrder: readonly string[]
  }>,
): Promise<void> {
  const guard = await createIsolatedHistoryGuard(input)
  guard(input.identity, input.caseOrder)
}

/** Reuse the authenticated pre-arm history during one ordered preparation pass. */
export async function createIsolatedHistoryGuard(
  input: Omit<Parameters<typeof assertNoIsolatedDownstreamAttempt>[0], "identity" | "caseOrder">,
): Promise<(identity: EvaluationUnitIdentity, caseOrder: readonly string[]) => void> {
  const observations = await loadRequiredLocalObservations(
    input.projectRoot,
    input.reservation,
    input.key,
    input.budget,
  )
  return (identity, caseOrder) =>
    assertNoDownstreamInObservations({ ...input, identity, caseOrder }, observations)
}

function assertNoDownstreamInObservations(
  input: Parameters<typeof assertNoIsolatedDownstreamAttempt>[0],
  observations: readonly LocalReceiptObservation[],
): void {
  const caseIndex = input.caseOrder.indexOf(input.identity.case_id)
  if (
    caseIndex < 0 ||
    new Set(input.caseOrder).size !== input.caseOrder.length ||
    input.reservation.backend !== "docker"
  ) {
    throw new TypeError("ISOLATED_PREPARED_HISTORY_CONFLICT")
  }
  if (
    observations.some(
      (observation) =>
        matchesArmScope(observation, input.identity) &&
        (observation.operation === "candidate_output" ||
          observation.operation === "verifier" ||
          (observation.operation === "runner" &&
            (input.caseOrder.indexOf(observation.case_id) > caseIndex ||
              !input.caseOrder.includes(observation.case_id)))),
    )
  ) {
    throw new TypeError("ISOLATED_PREPARED_HISTORY_CONFLICT")
  }
}

function matchesUnitObservation(
  observation: LocalReceiptObservation,
  unit: EvaluationUnitIdentity,
  operation: LocalReceiptObservation["operation"],
  attemptId: string,
): boolean {
  if (
    !matchesArmScope(observation, unit) ||
    observation.case_id !== unit.case_id ||
    observation.operation !== operation ||
    observation.receipt.attempt_id !== attemptId
  ) {
    return false
  }
  return true
}

function matchesArmScope(
  observation: LocalReceiptObservation,
  unit: EvaluationUnitIdentity,
): boolean {
  if (observation.stage !== unit.stage || observation.variant !== unit.arm) return false
  if ("repeat_index" in observation) {
    return (
      unit.repeat_count > 1 &&
      observation.repeat_index === unit.repeat_index &&
      observation.repeat_run_id === unit.evidence_run_id
    )
  }
  return unit.repeat_count === 1 && unit.repeat_index === 0 && unit.evidence_run_id === unit.run_id
}
