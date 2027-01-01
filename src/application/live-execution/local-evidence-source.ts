import type { StageArtifactV1 } from "../../artifacts/contracts.js"
import { bindVerifierOutcomes } from "../../binding/bind.js"
import { getTraceIdentities } from "../../binding/identity.js"
import { calculateTraceDigest } from "../../binding/trace-digest.js"
import { type VerifierEvidenceBundle, VerifierEvidenceBundleSchema } from "../../binding/types.js"
import { DigestSchema } from "../../contracts/common.js"
import { CANDIDATE_JSON_SCORER_ID } from "../../evalset/candidate-call-contracts.js"
import { loadLocalPrivateCases } from "../../evalset/local-authoring.js"
import { orderedDevelopmentStageCaseIds } from "../../evalset/stage-partition.js"
import { loadApprovedEvalset } from "../../evalset/storage.js"
import { assertNotRemovedGoppiDocumentWithPolicy } from "../../measurement/document-version.js"
import {
  ProjectArtifactTooLargeError,
  ProjectReadBudgetExceededError,
  type ReadProjectByteBudget,
  readProjectFile,
} from "../../project/artifacts.js"
import { type ManualCycleResult, ManualCycleResultSchema } from "../../report/contracts.js"
import type { DockerProcessRequestV2 } from "../../runtime/docker-contracts.js"
import { createLocalVerifierExecutionPlanV2 } from "../../verifier/local-protocol.js"
import {
  candidateOutputRequest,
  deterministicDockerRunnerRequest,
  isolatedScorerRequest,
} from "./arm-requests.js"
import { finalizeArmUnit } from "./arm-unit-terminal.js"
import {
  createArmPendingVerifierOutcome,
  inspectArmVerifierRequest,
} from "./arm-verifier-preflight.js"
import { calculateLocalAttemptId } from "./attempt-identity.js"
import { CandidateOutputAdmissionError } from "./candidate-output-script.js"
import {
  type EvaluationUnitIdentity,
  EvaluationUnitIdentitySchema,
  type PreparedCaseCheckpoint,
} from "./evaluation-checkpoint-contracts.js"
import {
  readPreparedCaseCheckpoint,
  readProducerCheckpoint,
  readScorerSettlementCheckpoint,
} from "./evaluation-checkpoint-store.js"
import {
  FIXED_PROGRAM_VERSION,
  type FixedProgramVersion,
  isFixedProgramVersion,
  recordedFixedProgramVersion,
} from "./fixed-program-version.js"
import {
  LocalRunInventoryReadLimitError,
  MAX_LOCAL_RUN_INVENTORY_READ_BYTES,
} from "./inventory-file-names.js"
import { readLocalRunInventoryPresenceMarker } from "./inventory-presence.js"
import {
  auditIsolatedArmInventoryFromObservations,
  findRecordedDockerReceipt,
  verifyPreparedRunnerSourcesFromInventory,
  verifyProducerFailureSourceFromInventory,
  verifyProducerOutputSourceFromInventory,
  verifyScoredIsolatedSourceFromInventory,
} from "./isolated-source-validation.js"
import {
  type LocalStageEvidenceScope,
  LocalStageEvidenceScopeSchema,
} from "./local-evidence-scope-contract.js"
import { aggregateCaseTraces } from "./observation.js"
import { loadRequiredLocalObservations } from "./observation-store.js"
import { receiptDisposition } from "./paired-attempt-classification.js"
import { type LocalDockerCyclePlan, LocalDockerCyclePlanSchema } from "./plan.js"
import { findCandidateCodeFailureClaimInLocalRunEvidence } from "./repeat-replay.js"
import {
  type CurrentLocalRunReservation,
  CurrentLocalRunReservationSchema,
  type LocalReceiptObservation,
} from "./run-store.js"

const APPROVED_FILE_MAX_BYTES = 8 * 1_024 * 1_024
const LOCAL_EVIDENCE_MAX_UNITS = 400
const LOCAL_EVIDENCE_MAX_ENTRIES = 5_000
const LOCAL_EVIDENCE_MAX_MS = 5_000
type EvaluatedStageV1 = Extract<StageArtifactV1, { status: "evaluated" }>

export async function inspectLocalEvidenceSources(
  input: Readonly<{
    projectRoot: string
    reservation: CurrentLocalRunReservation
    plan: LocalDockerCyclePlan
    cycle: ManualCycleResult
    key: Uint8Array
    limits?: Readonly<{ maxBytes?: number; maxEntries?: number; maxMs?: number }>
  }>,
): Promise<readonly LocalStageEvidenceScope[]> {
  const reservation = CurrentLocalRunReservationSchema.parse(input.reservation)
  assertNotRemovedGoppiDocumentWithPolicy(input.plan)
  const plan = LocalDockerCyclePlanSchema.parse(input.plan)
  const cycle = ManualCycleResultSchema.parse(input.cycle)
  assertSubjectBinding(reservation, plan, cycle)

  const artifacts = cycle.stage_artifacts
  if (plan.runner.profile !== "deterministic_node_conformance")
    return artifacts.map((artifact) => unsupportedStageFact(artifact, "unsupported_profile"))
  if (plan.repeats !== 1 || cycle.schema !== "goppi.manual_cycle_result.v1")
    return artifacts.map((artifact) => unsupportedStageFact(artifact, "unsupported_method"))

  const eligible = artifacts.filter(
    (artifact) =>
      artifact.status === "evaluated" &&
      (artifact.stage === "same_batch" || artifact.stage === "held_in"),
  )
  if (eligible.length === 0) return artifacts.map(negativeStageFact)

  const limits = parseLimits(input.limits)
  const budget: ReadProjectByteBudget = {
    remainingBytes: limits.maxBytes,
    maxBytes: limits.maxBytes,
  }
  const deadline = performance.now() + limits.maxMs
  try {
    assertWithinDeadline(deadline)
    const approved = await mapMaterialSizeLimit(() =>
      loadApprovedEvalset(`${input.projectRoot}/goppi.project.json`, plan.approved_draft, {
        maxBytes: APPROVED_FILE_MAX_BYTES,
        budget,
      }),
    )
    assertWithinDeadline(deadline)
    const isolatedDeclared = approved.evalset.cases.every(
      (evalCase) =>
        evalCase.candidate_call_digest !== undefined &&
        evalCase.verifier.verifier_id === CANDIDATE_JSON_SCORER_ID &&
        evalCase.verifier.outcome === "binary",
    )
    if (!isolatedDeclared) {
      const reasonCodes = approved.evalset.cases.every(
        (evalCase) => evalCase.candidate_call_digest === undefined,
      )
        ? (["legacy_shared_process", "unsupported_method"] as const)
        : (["unsupported_method"] as const)
      return artifacts.map((artifact) =>
        artifact.status === "closed"
          ? negativeStageFact(artifact)
          : unavailable(artifact, reasonCodes),
      )
    }
    const plannedByStage = new Map(
      eligible.map((artifact) => [
        artifact.stage,
        2 * orderedDevelopmentStageCaseIds(approved.partition, artifact.stage).length,
      ]),
    )
    const unavailableCandidateFailure = () =>
      artifacts.map((artifact) =>
        eligible.some((item) => item.stage === artifact.stage)
          ? unavailable(artifact, "incomplete_scored_source", plannedByStage.get(artifact.stage))
          : negativeStageFact(artifact),
      )
    const plannedUnits = [...plannedByStage.values()].reduce((sum, count) => sum + count, 0)
    if (plannedUnits > LOCAL_EVIDENCE_MAX_UNITS)
      return artifacts.map((artifact) =>
        artifact.status === "evaluated" && plannedByStage.has(artifact.stage)
          ? unavailable(artifact, "scope_unit_limit", plannedByStage.get(artifact.stage))
          : negativeStageFact(artifact),
      )
    const privateCases = await mapMaterialSizeLimit(() =>
      loadLocalPrivateCases(input.projectRoot, approved, "same_batch", {
        readOptions: { maxBytes: APPROVED_FILE_MAX_BYTES, budget },
      }),
    )
    assertWithinDeadline(deadline)
    // Requests are rebuilt with the fixed programs the run started with, which its inventory's
    // marker records; only a method that rebuilds them reads it, where the inventory is required
    // anyway. A run that records none, or a version this goppi has no bytes of, cannot have them
    // rebuilt.
    let fixedProgramVersion: number | null | undefined
    let markerFailure: unknown
    try {
      fixedProgramVersion = recordedFixedProgramVersion(
        await readLocalRunInventoryPresenceMarker(
          input.projectRoot,
          reservation,
          input.key,
          budget,
        ),
        reservation,
      )
    } catch (cause) {
      markerFailure = cause
    }
    const hasCandidateFailure =
      fixedProgramVersion !== FIXED_PROGRAM_VERSION || markerFailure !== undefined
        ? await findCandidateCodeFailureClaimInLocalRunEvidence({
            projectRoot: input.projectRoot,
            planDigest: reservation.plan_digest,
            backend: reservation.backend,
            cycle,
            readOptions: { maxBytes: APPROVED_FILE_MAX_BYTES, budget },
            loadedPlan: plan,
            deadline,
          })
        : false
    if (markerFailure !== undefined) {
      if (!hasCandidateFailure) throw markerFailure
      if (resourceReason(markerFailure) !== undefined) throw markerFailure
      return unavailableCandidateFailure()
    }
    if (
      fixedProgramVersion === null ||
      fixedProgramVersion === undefined ||
      !isFixedProgramVersion(fixedProgramVersion)
    ) {
      if (hasCandidateFailure) return unavailableCandidateFailure()
      return artifacts.map((artifact) => unsupportedStageFact(artifact, "unsupported_method"))
    }
    if (hasCandidateFailure && fixedProgramVersion !== FIXED_PROGRAM_VERSION)
      return unavailableCandidateFailure()
    const remainingMs = Math.floor(deadline - performance.now())
    if (remainingMs < 1) throw new ScopeResourceLimit("time")
    const observations = await loadRequiredLocalObservations(
      input.projectRoot,
      reservation,
      input.key,
      budget,
      { maxEntries: limits.maxEntries, maxMs: remainingMs },
    )
    assertWithinDeadline(deadline)

    const requiredEntries =
      observations.length +
      eligible.reduce(
        (sum, artifact) =>
          sum + 6 * orderedDevelopmentStageCaseIds(approved.partition, artifact.stage).length,
        0,
      )
    if (requiredEntries > limits.maxEntries) throw new ScopeResourceLimit("entries")

    const facts = new Map<string, LocalStageEvidenceScope>()
    for (const artifact of eligible as readonly EvaluatedStageV1[]) {
      assertWithinDeadline(deadline)
      const fact = await inspectEligibleStage({
        projectRoot: input.projectRoot,
        reservation,
        plan,
        artifact,
        approved,
        privateCases,
        observations,
        key: input.key,
        budget,
        deadline,
        fixedProgramVersion,
      })
      facts.set(artifact.stage, fact)
    }
    return artifacts.map((artifact) => facts.get(artifact.stage) ?? negativeStageFact(artifact))
  } catch (cause) {
    const reason = resourceReason(cause)
    if (reason === undefined) throw cause
    return artifacts.map((artifact) =>
      eligible.some((item) => item.stage === artifact.stage)
        ? unavailable(artifact, reason)
        : negativeStageFact(artifact),
    )
  }
}

async function inspectEligibleStage(input: {
  projectRoot: string
  reservation: CurrentLocalRunReservation
  plan: LocalDockerCyclePlan
  artifact: EvaluatedStageV1
  approved: Awaited<ReturnType<typeof loadApprovedEvalset>>
  privateCases: Awaited<ReturnType<typeof loadLocalPrivateCases>>
  observations: readonly LocalReceiptObservation[]
  key: Uint8Array
  budget: ReadProjectByteBudget
  deadline: number
  fixedProgramVersion: FixedProgramVersion
}): Promise<LocalStageEvidenceScope> {
  const caseIds = orderedDevelopmentStageCaseIds(input.approved.partition, input.artifact.stage)
  if (caseIds.length === 0) throw new TypeError("LOCAL_EVIDENCE_STAGE_CASES_INVALID")
  const recordedOutcomes = {
    baseline: await loadRecordedStageOutcomes(input, "baseline", caseIds),
    candidate: await loadRecordedStageOutcomes(input, "candidate", caseIds),
  }
  if (!sameCaseIds(input.artifact.execution_attestation.case_ids, caseIds))
    throw new TypeError("LOCAL_EVIDENCE_STAGE_CASES_MISMATCH")
  const privateById = new Map(
    input.privateCases.map((privateCase) => [privateCase.case_id, privateCase]),
  )
  const publicById = new Map(
    input.approved.evalset.cases.map((evalCase) => [evalCase.case_id, evalCase]),
  )
  const scorerAttemptIds = new Set<string>()
  let incomplete = false
  let checkedUnits = 0

  for (const [armPosition, arm] of (["baseline", "candidate"] as const).entries()) {
    let armIncomplete = false
    let armScoredCount = 0
    const position: 0 | 1 = armPosition === 0 ? 0 : 1
    const requestInput = {
      runner: input.plan.runner,
      resources: input.plan.resources,
      harness: { bind: snapshotBind(input.reservation, arm) },
      ...(input.plan.case_images === undefined ? {} : { caseImages: input.plan.case_images }),
      fixedProgramVersion: input.fixedProgramVersion,
    }
    const preparedCases: PreparedCaseCheckpoint[] = []
    const runnerRequests: DockerProcessRequestV2[] = []
    for (const caseId of caseIds) {
      assertWithinDeadline(input.deadline)
      const identity = unitIdentity(input, arm, caseId)
      const privateCase = required(privateById, caseId)
      const evalCase = required(publicById, caseId)
      const prepared = await readPreparedCaseCheckpoint(
        input.projectRoot,
        identity,
        input.key,
        input.budget,
      )
      if (prepared === undefined) requiredSourceMissing()
      const request = deterministicDockerRunnerRequest(requestInput, {
        privateCase,
        evalCase,
        attemptId: calculateLocalAttemptId(
          { run_id: input.reservation.run_id, stage: input.artifact.stage },
          arm,
          caseId,
          "runner",
          undefined,
          "docker",
        ),
      })
      preparedCases.push(prepared)
      runnerRequests.push(request)
    }
    verifyPreparedRunnerSourcesFromInventory(
      {
        projectRoot: input.projectRoot,
        reservation: input.reservation,
        key: input.key,
        budget: input.budget,
        preparedCases,
        runnerRequests,
      },
      input.observations,
    )

    const trace = aggregateCaseTraces(preparedCases.map((prepared) => prepared.trace))
    const traceDigest = calculateTraceDigest(trace)
    const outcomes = []
    const units: Array<{
      caseId: string
      runnerAttemptId: string
      producerAttemptId?: string
      scorerAttemptId?: string
    }> = []
    for (const [index, caseId] of caseIds.entries()) {
      assertWithinDeadline(input.deadline)
      const recorded = required(recordedOutcomes[arm], caseId)
      const prepared = preparedCases[index]
      const runnerRequest = runnerRequests[index]
      if (prepared === undefined || runnerRequest === undefined)
        throw new TypeError("LOCAL_EVIDENCE_PREPARED_SET_INVALID")
      const unit: (typeof units)[number] = {
        caseId,
        runnerAttemptId: prepared.runner_attempt_id,
      }
      units.push(unit)
      const privateCase = required(privateById, caseId)
      const evalCase = required(publicById, caseId)
      const producer = await readProducerCheckpoint(
        input.projectRoot,
        prepared,
        input.key,
        input.budget,
      )
      if (producer === undefined) {
        if (prepared.disposition === "completed" && prepared.answer !== undefined) {
          let request: ReturnType<typeof candidateOutputRequest>
          try {
            request = candidateOutputRequest(
              requestInput,
              privateCase,
              evalCase,
              prepared.answer,
              calculateLocalAttemptId(
                { run_id: input.reservation.run_id, stage: input.artifact.stage },
                arm,
                caseId,
                "candidate_output",
                undefined,
                "docker",
              ),
            )
          } catch (cause) {
            if (
              !(cause instanceof CandidateOutputAdmissionError) ||
              recorded.outcome.kind !== "unknown" ||
              recorded.outcome.reason !== "agent_answer" ||
              recorded.outcome.detail !== cause.detail
            )
              throw new TypeError("LOCAL_EVIDENCE_PRODUCER_ADMISSION_MISMATCH", { cause })
            incomplete = true
            armIncomplete = true
            continue
          }
          const receipt = findRecordedDockerReceipt(
            input.reservation,
            prepared,
            request,
            "candidate_output",
            input.observations,
          )
          // A captured invalid answer writes a failure checkpoint; receipt-only failures are process dispositions.
          if (
            receipt === undefined ||
            recorded.outcome.kind !== "unknown" ||
            recorded.outcome.reason !== receiptDisposition(receipt)
          )
            requiredSourceMissing()
          unit.producerAttemptId = request.attempt_id
        } else if (
          recorded.outcome.kind !== "unknown" ||
          recorded.outcome.reason !== prepared.disposition ||
          (prepared.disposition === "agent_answer" && recorded.outcome.detail !== prepared.detail)
        ) {
          requiredSourceMissing()
        }
        incomplete = true
        armIncomplete = true
        continue
      }
      if (
        producer.schema === "goppi.isolated_json_producer_output.v1" ||
        producer.schema === "goppi.isolated_json_producer_failure.v1"
      ) {
        // Historical v1 bytes stay readable and untouched, but do not prove that the producer's
        // two streams passed the current credential scan before this result was consumed.
        return unavailable(
          input.artifact,
          "incomplete_scored_source",
          caseIds.length * 2,
          checkedUnits,
        )
      }
      if (
        producer.schema === "goppi.isolated_json_producer_failure.v2" ||
        producer.schema === "goppi.isolated_json_producer_failure.v3"
      ) {
        unit.producerAttemptId = producer.producer_attempt_id
        if (
          recorded.outcome.kind !== "unknown" ||
          recorded.outcome.reason !== "agent_answer" ||
          recorded.outcome.detail !== "candidate_output_invalid"
        )
          requiredSourceMissing()
        verifyProducerFailureSourceFromInventory(
          {
            projectRoot: input.projectRoot,
            reservation: input.reservation,
            key: input.key,
            budget: input.budget,
            prepared,
            producer,
            privateCase,
            evalCase,
            requestInput,
          },
          input.observations,
        )
        incomplete = true
        armIncomplete = true
        continue
      }
      unit.producerAttemptId = producer.producer_attempt_id
      const verifyProducer = () =>
        verifyProducerOutputSourceFromInventory(
          {
            projectRoot: input.projectRoot,
            reservation: input.reservation,
            key: input.key,
            budget: input.budget,
            prepared,
            producer,
            privateCase,
            evalCase,
            requestInput,
          },
          input.observations,
        )
      const identity = armIdentity(input, prepared, position)
      const expected = createArmPendingVerifierOutcome(identity, privateCase, traceDigest)
      const inspected = inspectArmVerifierRequest(
        identity,
        privateCase,
        producer.output_text,
        expected,
      )
      if (inspected.overflow !== "none") {
        if (
          inspected.overflow !== "answer" ||
          recorded.outcome.kind !== "unknown" ||
          recorded.outcome.reason !== "agent_answer" ||
          recorded.outcome.detail !== "answer_byte_limit"
        )
          throw new TypeError("LOCAL_EVIDENCE_SCORER_REQUEST_INVALID")
        verifyProducer()
        incomplete = true
        armIncomplete = true
        continue
      }
      const scorerRequest = isolatedScorerRequest(
        input.plan,
        privateCase,
        evalCase,
        createLocalVerifierExecutionPlanV2(inspected.planInput),
        calculateLocalAttemptId(
          { run_id: input.reservation.run_id, stage: input.artifact.stage },
          arm,
          caseId,
          "verifier",
          undefined,
          "docker",
        ),
      )
      unit.scorerAttemptId = scorerRequest.attempt_id
      const scorerReceipt = findRecordedDockerReceipt(
        input.reservation,
        prepared,
        scorerRequest,
        "verifier",
        input.observations,
      )
      if (scorerReceipt === undefined) requiredSourceMissing()
      const context = {
        approved: input.approved,
        prepared,
        prepared_case_set: preparedCases,
        producer,
        expected: inspected.expected,
        scorer_request: scorerRequest,
        scorer_receipt: scorerReceipt,
      }
      const settlement = await readScorerSettlementCheckpoint(
        input.projectRoot,
        context,
        input.key,
        input.budget,
      )
      if (settlement === undefined) {
        if (
          recorded.outcome.kind !== "unknown" ||
          recorded.outcome.reason !== "verifier_infra" ||
          (scorerReceipt.termination_reason === "completed" &&
            scorerReceipt.exit_code === 0 &&
            scorerReceipt.output_available)
        )
          requiredSourceMissing()
        verifyProducer()
        incomplete = true
        armIncomplete = true
        continue
      }
      verifyScoredIsolatedSourceFromInventory(
        {
          projectRoot: input.projectRoot,
          reservation: input.reservation,
          key: input.key,
          budget: input.budget,
          context,
          settlement,
          runnerRequests,
          privateCase,
          evalCase,
          requestInput,
        },
        input.observations,
      )
      if (scorerAttemptIds.has(settlement.scorer_attempt_id))
        throw new TypeError("LOCAL_EVIDENCE_SCORER_ATTEMPT_REUSED")
      scorerAttemptIds.add(settlement.scorer_attempt_id)
      const terminal =
        "outcome" in settlement.parsed_result
          ? ({
              kind: "verifier_result",
              outcome: settlement.parsed_result.outcome.outcome,
            } as const)
          : ({ kind: "verifier_protocol_failure" } as const)
      if (terminal.kind === "verifier_protocol_failure") incomplete = true
      else armScoredCount += 1
      outcomes.push(finalizeArmUnit(expected, terminal).outcome)
    }
    const first = preparedCases[0]
    if (first === undefined) throw new TypeError("LOCAL_EVIDENCE_PREPARED_SET_INVALID")
    // A terminal failure still has an exact attempted-process roster, as it did at publication.
    auditIsolatedArmInventoryFromObservations(
      { reservation: input.reservation, identity: first, units },
      input.observations,
    )
    if (armIncomplete) continue
    const bundle = bindVerifierOutcomes({
      trace,
      evalset: input.approved.evalset,
      receipt: input.approved.partition,
      outcomes,
    })
    const attestation = input.artifact.execution_attestation
    const attestedDigest =
      arm === "baseline"
        ? attestation.baseline.evidence_digest
        : attestation.candidate.evidence_digest
    const referencedDigest =
      arm === "baseline"
        ? input.artifact.evidence.baseline.verifier_evidence_digest
        : input.artifact.evidence.candidate.verifier_evidence_digest
    if (bundle.content_digest !== attestedDigest || bundle.content_digest !== referencedDigest)
      throw new TypeError("LOCAL_EVIDENCE_STAGE_OUTCOME_MISMATCH")
    checkedUnits += armScoredCount
  }

  if (incomplete)
    return unavailable(input.artifact, "incomplete_scored_source", caseIds.length * 2, checkedUnits)
  return LocalStageEvidenceScopeSchema.parse({
    stage: input.artifact.stage,
    artifact_digest: input.artifact.content_digest,
    source_binding: "checked",
    evidence_kind: "isolated_json_comparison",
    coverage: {
      status: "measured",
      unit: "case_arm_repeat",
      planned: caseIds.length * 2,
      checked: caseIds.length * 2,
    },
    scorer_attempt_separation: "distinct_docker_attempts_observed",
    reason_codes: [],
  })
}

function armIdentity(
  input: Parameters<typeof inspectEligibleStage>[0],
  prepared: PreparedCaseCheckpoint,
  armPosition: 0 | 1,
) {
  const identities = getTraceIdentities(prepared.trace)
  const traceIdentity = identities.get(prepared.case_id)
  if (identities.size !== 1 || traceIdentity === undefined)
    throw new TypeError("LOCAL_EVIDENCE_TRACE_IDENTITY_INVALID")
  return {
    approved: input.approved,
    privateCases: input.privateCases,
    arm: prepared.arm,
    armPosition,
    identity: {
      evidenceRunId: prepared.evidence_run_id,
      progressRunId: prepared.run_id,
      logicalStage: prepared.stage,
      stageInputDigest: prepared.stage_input_digest,
      repeat: { count: 1, index: 0 },
      projectConfigDigest: traceIdentity.config_hash,
      harness: {
        harnessVersion: traceIdentity.agent.version,
        manifest: traceIdentity.agent.manifest,
      },
      attemptId: (caseId: string, operation: "runner" | "verifier") =>
        calculateLocalAttemptId(
          { run_id: prepared.run_id, stage: prepared.stage },
          prepared.arm,
          caseId,
          operation,
          undefined,
          "docker",
        ),
    },
    verifierVariantIds: ["baseline", "candidate"] as const,
    verifier: input.plan.verifier,
    ...(input.plan.case_images === undefined ? {} : { caseImages: input.plan.case_images }),
  }
}

async function loadRecordedStageOutcomes(
  input: Parameters<typeof inspectEligibleStage>[0],
  arm: "baseline" | "candidate",
  caseIds: readonly string[],
): Promise<ReadonlyMap<string, VerifierEvidenceBundle["outcomes"][number]>> {
  assertWithinDeadline(input.deadline)
  const expectedDigest = input.artifact.evidence[arm].verifier_evidence_digest
  const bundle = VerifierEvidenceBundleSchema.parse(
    JSON.parse(
      await readProjectFile(
        input.projectRoot,
        `.goppi/evidence/verifier/${DigestSchema.parse(expectedDigest).slice(7)}.json`,
        { maxBytes: APPROVED_FILE_MAX_BYTES, budget: input.budget },
      ),
    ),
  )
  assertWithinDeadline(input.deadline)
  const outcomes = new Map(bundle.outcomes.map((outcome) => [outcome.case_id, outcome]))
  if (
    bundle.content_digest !== expectedDigest ||
    outcomes.size !== caseIds.length ||
    caseIds.some((caseId) => !outcomes.has(caseId)) ||
    bundle.outcomes.some(
      (outcome) =>
        outcome.run_id !== input.reservation.run_id ||
        outcome.variant_id !== arm ||
        outcome.split !== input.artifact.stage ||
        outcome.evalset_digest !== input.approved.evalset.content_digest,
    )
  )
    throw new TypeError("LOCAL_EVIDENCE_RECORDED_OUTCOME_MISMATCH")
  return outcomes
}

function unitIdentity(
  input: Parameters<typeof inspectEligibleStage>[0],
  arm: "baseline" | "candidate",
  caseId: string,
): EvaluationUnitIdentity {
  return EvaluationUnitIdentitySchema.parse({
    run_id: input.reservation.run_id,
    stage: input.artifact.stage,
    stage_input_digest: input.artifact.stage_input_digest,
    repeat_count: 1,
    repeat_index: 0,
    evidence_run_id: input.reservation.run_id,
    arm,
    case_id: caseId,
  })
}

function snapshotBind(reservation: CurrentLocalRunReservation, arm: "baseline" | "candidate") {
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

function assertSubjectBinding(
  reservation: CurrentLocalRunReservation,
  plan: LocalDockerCyclePlan,
  cycle: ManualCycleResult,
): void {
  if (
    reservation.backend !== "docker" ||
    reservation.plan_digest !== plan.content_digest ||
    reservation.run_id !== cycle.run_id ||
    cycle.stage_artifacts.some((artifact) => artifact.run_id !== reservation.run_id) ||
    (cycle.schema === "goppi.manual_cycle_result.v2"
      ? cycle.expected_repeats !== plan.repeats
      : plan.repeats !== 1)
  )
    throw new TypeError("LOCAL_EVIDENCE_SUBJECT_MISMATCH")
}

function negativeStageFact(
  artifact: ManualCycleResult["stage_artifacts"][number],
): LocalStageEvidenceScope {
  return artifact.status === "closed"
    ? notCaptured(artifact, "closed_stage")
    : artifact.stage === "held_out"
      ? unavailable(artifact, "unsupported_stage")
      : unavailable(artifact, "unsupported_method")
}

function unsupportedStageFact(
  artifact: ManualCycleResult["stage_artifacts"][number],
  reason: LocalStageEvidenceScope["reason_codes"][number],
): LocalStageEvidenceScope {
  return artifact.status === "closed"
    ? notCaptured(artifact, "closed_stage")
    : unavailable(artifact, reason)
}

function unavailable(
  artifact: ManualCycleResult["stage_artifacts"][number],
  reason:
    | LocalStageEvidenceScope["reason_codes"][number]
    | readonly LocalStageEvidenceScope["reason_codes"][number][],
  planned?: number,
  checked = 0,
): LocalStageEvidenceScope {
  return LocalStageEvidenceScopeSchema.parse({
    stage: artifact.stage,
    artifact_digest: artifact.content_digest,
    source_binding: "unavailable",
    coverage:
      planned === undefined
        ? { status: "not_measured", unit: "case_arm_repeat" }
        : { status: "measured", unit: "case_arm_repeat", planned, checked },
    scorer_attempt_separation: "not_established",
    reason_codes: Array.isArray(reason) ? reason : [reason],
  })
}

function notCaptured(
  artifact: ManualCycleResult["stage_artifacts"][number],
  reason: LocalStageEvidenceScope["reason_codes"][number],
): LocalStageEvidenceScope {
  return LocalStageEvidenceScopeSchema.parse({
    stage: artifact.stage,
    artifact_digest: artifact.content_digest,
    source_binding: "not_captured",
    coverage: { status: "not_measured", unit: "case_arm_repeat" },
    scorer_attempt_separation: "not_established",
    reason_codes: [reason],
  })
}

function parseLimits(
  input: Readonly<{ maxBytes?: number; maxEntries?: number; maxMs?: number }> | undefined,
) {
  const limits = {
    maxBytes: input?.maxBytes ?? MAX_LOCAL_RUN_INVENTORY_READ_BYTES,
    maxEntries: input?.maxEntries ?? LOCAL_EVIDENCE_MAX_ENTRIES,
    maxMs: input?.maxMs ?? LOCAL_EVIDENCE_MAX_MS,
  }
  if (
    !Number.isSafeInteger(limits.maxBytes) ||
    limits.maxBytes < 1 ||
    limits.maxBytes > MAX_LOCAL_RUN_INVENTORY_READ_BYTES ||
    !Number.isSafeInteger(limits.maxEntries) ||
    limits.maxEntries < 1 ||
    limits.maxEntries > LOCAL_EVIDENCE_MAX_ENTRIES ||
    !Number.isSafeInteger(limits.maxMs) ||
    limits.maxMs < 1 ||
    limits.maxMs > LOCAL_EVIDENCE_MAX_MS
  )
    throw new TypeError("LOCAL_EVIDENCE_LIMIT_INVALID")
  return limits
}

function assertWithinDeadline(deadline: number): void {
  if (performance.now() > deadline) throw new ScopeResourceLimit("time")
}

class ScopeResourceLimit extends Error {
  constructor(readonly kind: "bytes" | "entries" | "time") {
    super(`LOCAL_EVIDENCE_${kind.toUpperCase()}_LIMIT`)
  }
}

function resourceReason(
  cause: unknown,
): "scope_read_budget_exceeded" | "scope_time_limit" | undefined {
  if (cause instanceof ScopeResourceLimit)
    return cause.kind === "time" ? "scope_time_limit" : "scope_read_budget_exceeded"
  if (cause instanceof ProjectReadBudgetExceededError) return "scope_read_budget_exceeded"
  if (cause instanceof LocalRunInventoryReadLimitError)
    return cause.code.endsWith("TIME_LIMIT") ? "scope_time_limit" : "scope_read_budget_exceeded"
  return undefined
}

async function mapMaterialSizeLimit<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read()
  } catch (cause) {
    if (cause instanceof ProjectArtifactTooLargeError) throw new ScopeResourceLimit("bytes")
    throw cause
  }
}

function sameCaseIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((caseId, index) => caseId === right[index])
}

function required<K, V>(map: ReadonlyMap<K, V>, key: K): V {
  const value = map.get(key)
  if (value === undefined) throw new TypeError("LOCAL_EVIDENCE_APPROVED_MATERIAL_MISMATCH")
  return value
}

function requiredSourceMissing(): never {
  throw new TypeError("LOCAL_EVIDENCE_REQUIRED_SOURCE_MISSING")
}
