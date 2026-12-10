import {
  buildPairedTrajectoryCapture,
  calculatePairedTrajectoryRosterDigest,
  createUnavailablePairedTrajectoryResolvedUnit,
  type PairedTrajectoryCapture,
  PairedTrajectoryCaptureSchema,
  type PairedTrajectoryResolvedUnit,
  type PairedTrajectoryUnitIdentity,
  pairedTrajectoryCaptureProfileForRunner,
  resolveCaptureForBundle,
  resolvePairedTrajectoryUnit,
} from "../../binding/paired-trajectory.js"
import type { VerifierEvidenceBundle } from "../../binding/types.js"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import type { ReadProjectByteBudget } from "../../project/artifacts.js"
import { isMissing } from "../../project/private-filesystem.js"
import { calculateNativeVerifierRuntimeDigest } from "../../verifier/native-runtime-identity.js"
import { loadLocalIntegrityKey } from "./integrity-key.js"
import { receiptDisposition } from "./paired-attempt-classification.js"
import type { AuthenticatedNativePairedRun } from "./paired-run-projection.js"
import { createPairedTrajectorySourceContext } from "./paired-trajectory-context.js"
import {
  authenticatePairedTrajectoryAdmission,
  loadPairedTrajectoryCaptureEnvelope,
  PairedTrajectoryStoreError,
} from "./paired-trajectory-store.js"
import {
  calculateLocalRunReservationCoreDigest,
  type LocalReceiptObservation,
} from "./run-store.js"

export async function loadPairedTrajectoryForRun(
  input: Readonly<{
    projectRoot: string
    source: AuthenticatedNativePairedRun
    budget: ReadProjectByteBudget
    deadline: number
  }>,
): Promise<readonly PairedTrajectoryResolvedUnit[]> {
  assertWithinDeadline(input.deadline)
  const key = await loadLocalIntegrityKey(input.projectRoot, {
    create: false,
    budget: input.budget,
  })
  const reservation = input.source.result.reservation
  const admission =
    reservation.schema === "goppi.local_run_reservation.v2"
      ? authenticatePairedTrajectoryAdmission(reservation.trajectory_admission, key)
      : reservation.schema === "goppi.local_run_reservation.v3" &&
          reservation.trajectory_admission !== undefined
        ? authenticatePairedTrajectoryAdmission(reservation.trajectory_admission, key)
        : undefined
  if (
    admission !== undefined &&
    (admission.core_reservation_digest !== calculateLocalRunReservationCoreDigest(reservation) ||
      admission.cycle_run_id !== input.source.result.cycle.run_id ||
      admission.plan_digest !== input.source.plan.content_digest ||
      admission.execution_identity_digest !== reservation.execution_identity_digest ||
      admission.planned_repeat_count !== input.source.plan.repeats)
  )
    throw new PairedTrajectoryStoreError("PAIRED_TRAJECTORY_ADMISSION_MISMATCH")

  const units: PairedTrajectoryResolvedUnit[] = []
  for (const stage of input.source.stages) {
    assertWithinDeadline(input.deadline)
    if (stage.executionStatus !== "evaluated") continue
    for (const repeat of stage.facts.repeats) {
      for (const arm of ["baseline", "candidate"] as const) {
        const bundle = repeat[arm]
        const unit: PairedTrajectoryUnitIdentity = {
          cycle_run_id: input.source.result.cycle.run_id,
          stage_run_id: stage.facts.stageRunId,
          stage: stage.facts.stage,
          stage_input_digest: stage.facts.stageInputDigest,
          repeat_index: repeat.repeatIndex,
          repeat_run_id: repeat.repeatRunId,
          arm,
        }
        if (admission === undefined) {
          units.push(
            createUnavailablePairedTrajectoryResolvedUnit({
              unit,
              bundle,
              expected_case_ids: stage.facts.plannedCaseIds,
              source_availability: isSupportedTrajectoryRunner(input.source.plan.runner.profile)
                ? "not_retained"
                : "unsupported",
              unavailable_reason: isSupportedTrajectoryRunner(input.source.plan.runner.profile)
                ? "capture_policy_unrecorded"
                : "profile_not_supported",
            }),
          )
          continue
        }
        if (!isSupportedTrajectoryRunner(input.source.plan.runner.profile))
          throw new PairedTrajectoryStoreError("PAIRED_TRAJECTORY_ADMISSION_MISMATCH")
        if (
          admission.capture_profile !==
          pairedTrajectoryCaptureProfileForRunner(input.source.plan.runner.profile)
        )
          throw new PairedTrajectoryStoreError("PAIRED_TRAJECTORY_ADMISSION_MISMATCH")
        const context = sourceContext(input.source, stage.facts.plannedCaseIds, bundle)
        let capture: PairedTrajectoryCapture
        try {
          const envelope = await loadPairedTrajectoryCaptureEnvelope({
            projectRoot: input.projectRoot,
            unit,
            maxBytes: admission.retention_policy.slot_quota_bytes,
            key,
            readBudget: input.budget,
          })
          if (envelope.admission_digest !== admission.content_digest)
            throw new PairedTrajectoryStoreError("PAIRED_TRAJECTORY_ADMISSION_MISMATCH")
          capture = envelope.capture
        } catch (cause) {
          if (!isMissing(cause)) throw cause
          capture = PairedTrajectoryCaptureSchema.parse({
            unit,
            context,
            bundle_digest: bundle.content_digest,
            roster_count: stage.facts.plannedCaseIds.length,
            roster_digest: calculatePairedTrajectoryRosterDigest(stage.facts.plannedCaseIds),
            source_availability: "interrupted",
            unavailable_reason: "capture_completion_missing",
            capture_completeness: "incomplete",
          })
        }
        if (canonicalJson(capture.context) !== canonicalJson(context))
          throw new PairedTrajectoryStoreError("PAIRED_TRAJECTORY_ADMISSION_MISMATCH")
        capture = resolveCurrentCapture({
          source: input.source,
          capture,
          unit,
          context,
          bundle,
          caseIds: stage.facts.plannedCaseIds,
          policy: admission.retention_policy,
        })
        units.push(resolvePairedTrajectoryUnit(capture, bundle, stage.facts.plannedCaseIds))
      }
    }
  }
  assertWithinDeadline(input.deadline)
  return units
}

function resolveCurrentCapture(
  input: Readonly<{
    source: AuthenticatedNativePairedRun
    capture: PairedTrajectoryCapture
    unit: PairedTrajectoryUnitIdentity
    context: ReturnType<typeof sourceContext>
    bundle: VerifierEvidenceBundle
    caseIds: readonly string[]
    policy: Parameters<typeof buildPairedTrajectoryCapture>[1]
  }>,
): PairedTrajectoryCapture {
  if (input.capture.bundle_digest === input.bundle.content_digest) {
    if (input.capture.source_availability === "retained") {
      validateVerifierObservationReferences(input.source, input.unit, input.capture, input.bundle)
      const rebound = buildPairedTrajectoryCapture(
        {
          unit: input.unit,
          context: input.context,
          bundle: input.bundle,
          trace: input.capture.trace,
          evalset: input.source.approved.evalset,
          receipt: input.source.approved.partition,
          expected_case_ids: input.caseIds,
          case_origins: input.caseIds.map((case_id) => ({ case_id, origin: "pi_lifecycle" })),
          verifier_observations: input.capture.verifier_observations,
        },
        input.policy,
      )
      if (canonicalJson(rebound) !== canonicalJson(input.capture))
        throw new PairedTrajectoryStoreError("PAIRED_TRAJECTORY_ADMISSION_MISMATCH")
    }
    return input.capture
  }

  const origins = currentReceiptOrigins(input.source, input.unit, input.caseIds)
  const candidate = PairedTrajectoryCaptureSchema.parse({
    unit: input.unit,
    context: input.context,
    bundle_digest: input.bundle.content_digest,
    roster_count: input.caseIds.length,
    roster_digest: calculatePairedTrajectoryRosterDigest(input.caseIds),
    source_availability: "not_retained",
    unavailable_reason: "receipt_derived_trace",
    capture_completeness: "incomplete",
  })
  // The authenticated stage reader and pure resolver validate this current bundle against its
  // exact unit and roster before any historical capture can be preserved.
  resolvePairedTrajectoryUnit(candidate, input.bundle, input.caseIds)
  const resolved = resolveCaptureForBundle({
    expected_unit: input.unit,
    expected_context: input.context,
    candidate,
    existing: input.capture,
    current_case_origins: origins,
    resume_evidence: {
      observations: origins.flatMap((origin) =>
        origin.origin === "receipt_derived"
          ? [
              {
                unit: input.unit,
                case_id: origin.case_id,
                operation: "runner" as const,
                attempt_id: origin.runner_attempt_id,
                recorded_disposition: requiredMatchingRunnerDisposition(
                  input.source,
                  input.unit,
                  origin.case_id,
                ),
              },
            ]
          : [],
      ),
      replay_attempt_ids: input.source.result.resume_replays ?? [],
    },
  })
  if (resolved.action !== "preserved_prior_capture")
    throw new PairedTrajectoryStoreError("PAIRED_TRAJECTORY_CAPTURE_CONFLICT")
  return PairedTrajectoryCaptureSchema.parse({
    ...candidate,
    source_availability: resolved.effective_source_availability,
    unavailable_reason: resolved.effective_unavailable_reason,
  })
}

function currentReceiptOrigins(
  source: AuthenticatedNativePairedRun,
  unit: PairedTrajectoryUnitIdentity,
  caseIds: readonly string[],
) {
  return caseIds.map((case_id) => {
    const observations = matchingObservations(source.result.observations, unit, case_id, "runner")
    if (observations.length !== 1) return { case_id, origin: "interrupted" as const }
    const observation = observations[0]
    if (observation === undefined) return { case_id, origin: "interrupted" as const }
    return {
      case_id,
      origin: "receipt_derived" as const,
      runner_attempt_id: observation.receipt.attempt_id,
      recovery:
        recordedDisposition(observation) === "infra"
          ? ("replayed_missing_answer" as const)
          : ("preserved_recorded_endpoint" as const),
    }
  })
}

function requiredMatchingRunnerDisposition(
  source: AuthenticatedNativePairedRun,
  unit: PairedTrajectoryUnitIdentity,
  caseId: string,
) {
  const matches = matchingObservations(source.result.observations, unit, caseId, "runner")
  if (matches.length !== 1 || matches[0] === undefined)
    throw new PairedTrajectoryStoreError("PAIRED_TRAJECTORY_ADMISSION_MISMATCH")
  return recordedDisposition(matches[0])
}

function recordedDisposition(observation: LocalReceiptObservation) {
  return observation.unknown_cost?.kind === "transport_error"
    ? ("agent_transport" as const)
    : receiptDisposition(observation.receipt)
}

function validateVerifierObservationReferences(
  source: AuthenticatedNativePairedRun,
  unit: PairedTrajectoryUnitIdentity,
  capture: Extract<PairedTrajectoryCapture, { source_availability: "retained" }>,
  bundle: VerifierEvidenceBundle,
): void {
  for (const reference of capture.verifier_observations) {
    const matches = matchingObservations(
      source.result.observations,
      unit,
      reference.case_id,
      "verifier",
    )
    if (reference.status === "not_observed") {
      if (matches.length !== 0)
        throw new PairedTrajectoryStoreError("PAIRED_TRAJECTORY_ADMISSION_MISMATCH")
      continue
    }
    if (matches.length !== 1 || matches[0] === undefined)
      throw new PairedTrajectoryStoreError("PAIRED_TRAJECTORY_ADMISSION_MISMATCH")
    const observation = matches[0]
    const outcome = bundle.outcomes.find(({ case_id }) => case_id === reference.case_id)
    if (
      outcome === undefined ||
      reference.attempt_id !== observation.receipt.attempt_id ||
      reference.receipt_identity_digest !==
        calculateLengthPrefixedSha256([
          "goppi:paired-trajectory-verifier-receipt:v1",
          canonicalJson(observation.receipt),
        ]) ||
      reference.expected_public_identity_digest !==
        calculateLengthPrefixedSha256([
          "goppi:local-aa-expected-public-identity:v1",
          canonicalJson({
            runId: outcome.run_id,
            logicalStage: unit.stage,
            arm: unit.arm,
            armPosition: unit.arm === "baseline" ? 0 : 1,
            caseId: outcome.case_id,
            configDigest: outcome.config_hash,
            harness: {
              harnessVersion: outcome.agent.version,
              manifest: outcome.agent.manifest,
            },
            traceDigest: outcome.trace_digest,
            verifier: {
              verifierId: outcome.verifier.verifier_id,
              verifierDigest: outcome.verifier.verifier_digest,
              verifierRuntimeDigest: calculateNativeVerifierRuntimeDigest({
                verifierLogicDigest: outcome.verifier.verifier_digest,
                executable: source.plan.verifier.executable,
                profileIdentityDigest: source.plan.verifier.profile_identity_digest,
                argv: source.plan.verifier.argv,
              }),
            },
            evalsetDigest: outcome.evalset_digest,
            splitPolicyDigest: outcome.split_policy_digest,
            assignmentDigest: outcome.assignment_digest,
          }),
        ])
    )
      throw new PairedTrajectoryStoreError("PAIRED_TRAJECTORY_ADMISSION_MISMATCH")
  }
}

function matchingObservations(
  observations: readonly LocalReceiptObservation[],
  unit: PairedTrajectoryUnitIdentity,
  caseId: string,
  operation: "runner" | "verifier",
): readonly LocalReceiptObservation[] {
  return observations.filter(
    (observation) =>
      observation.stage === unit.stage &&
      observation.variant === unit.arm &&
      observation.case_id === caseId &&
      observation.operation === operation &&
      ("repeat_index" in observation
        ? observation.repeat_index === unit.repeat_index &&
          observation.repeat_run_id === unit.repeat_run_id
        : unit.repeat_index === 0 && unit.repeat_run_id === unit.stage_run_id),
  )
}

function sourceContext(
  source: AuthenticatedNativePairedRun,
  caseIds: readonly string[],
  bundle: VerifierEvidenceBundle,
) {
  if (!isSupportedTrajectoryRunner(source.plan.runner.profile))
    throw new PairedTrajectoryStoreError("PAIRED_TRAJECTORY_ADMISSION_MISMATCH")
  if (!("model" in source.plan.runner))
    throw new PairedTrajectoryStoreError("PAIRED_TRAJECTORY_ADMISSION_MISMATCH")
  const harnesses = new Set(bundle.outcomes.map(({ agent }) => canonicalJson(agent)))
  if (harnesses.size !== 1 || bundle.outcomes[0] === undefined)
    throw new PairedTrajectoryStoreError("PAIRED_TRAJECTORY_ADMISSION_MISMATCH")
  return createPairedTrajectorySourceContext({
    planDigest: source.plan.content_digest,
    executionIdentityDigest: source.result.reservation.execution_identity_digest,
    approvedDraftDigest: source.plan.approved_draft,
    evalsetDigest: source.approved.evalset.content_digest,
    splitPolicyDigest: source.approved.partition.split_policy_digest,
    assignmentDigest: source.approved.partition.assignment_digest,
    configDigest: source.config.content_digest,
    runnerProfile: source.plan.runner.profile,
    runnerModel: source.plan.runner.model,
    runnerBaseIdentityDigest: source.plan.runner.profile_identity_digest,
    verifier: source.plan.verifier,
    baselineSnapshotDigest: source.result.reservation.baseline_snapshot_digest,
    candidateSnapshotDigest: source.result.reservation.candidate_snapshot_digest,
    harness: {
      harnessVersion: bundle.outcomes[0].agent.version,
      manifest: bundle.outcomes[0].agent.manifest,
    },
    primaryPolicyDigest: source.plan.measurement_policy_digest,
    rolloutBudget: source.proposal.manifest.constraints.rollout_budget,
    declaredRepeats: source.plan.repeats,
    caseIds,
  })
}

function isSupportedTrajectoryRunner(profile: string): profile is "pi_1_3_0" | "pi_1_5_0" {
  return profile === "pi_1_3_0" || profile === "pi_1_5_0"
}

function assertWithinDeadline(deadline: number): void {
  if (!Number.isFinite(deadline) || performance.now() > deadline)
    throw new PairedTrajectoryStoreError("PAIRED_TRAJECTORY_LIMIT_EXCEEDED")
}
