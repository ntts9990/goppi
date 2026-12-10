import { tangoScoreInterval } from "../../measurement/fixed-horizon.js"
import { countPairedBinary } from "../../measurement/paired.js"
import { createDispositionCounts, recordDisposition } from "../../measurement/pairing-accounting.js"
import {
  plannedDisposition,
  unresolvedDisposition,
  verifierReasonOutcome,
} from "../../measurement/planned-disposition.js"
import type {
  LocalAaExecutionAssurance,
  LocalAaPairEnrollment,
  LocalAaParsedOutcome,
  LocalAaProcessObservation,
} from "./backend-contracts.js"
import {
  deriveLocalAaAttemptId,
  LocalAaExecutionAssuranceV1Schema,
  type LocalAaLimitation,
  type LocalAaPairProjectionV1,
  LocalAaPairProjectionV1Schema,
  type LocalAaUnitProjectionV1,
} from "./contracts.js"
import { LocalAaError } from "./errors.js"
import type { LocalAaArm } from "./identity-contracts.js"
import { createNativeAaAssurance } from "./native-assurance.js"

export type LocalAaPairProjectionInput = Readonly<{
  enrollment: LocalAaPairEnrollment
  processObservations: readonly LocalAaProcessObservation[]
  parsedOutcomes: readonly LocalAaParsedOutcome[]
}>

export function projectLocalAaPair(input: LocalAaPairProjectionInput): LocalAaPairProjectionV1 {
  const observations = indexObservations(input)
  const outcomes = indexOutcomes(input, observations)
  const dispositionCounts = createDispositionCounts()
  const pairs: (readonly [boolean, boolean])[] = []
  const cases = input.enrollment.ordered_case_ids.map((caseId) => {
    const baseline = projectUnit(input.enrollment, "baseline", caseId, observations, outcomes)
    const candidate = projectUnit(input.enrollment, "candidate", caseId, observations, outcomes)
    recordDisposition("baseline", baseline.disposition, dispositionCounts)
    recordDisposition("candidate", candidate.disposition, dispositionCounts)
    const baselineValue = binaryValue(baseline)
    const candidateValue = binaryValue(candidate)
    if (baselineValue !== undefined && candidateValue !== undefined) {
      pairs.push([baselineValue, candidateValue])
    }
    return { case_id: caseId, baseline, candidate }
  })
  const pairedCounts = countPairedBinary(pairs)
  const plannedPairs = input.enrollment.ordered_case_ids.length
  const completePairs = pairs.length
  const missingPairs = plannedPairs - completePairs
  const interval =
    completePairs === 0
      ? undefined
      : tangoScoreInterval(pairedCounts, input.enrollment.target_criterion.two_sided_alpha)
  const targetLimitations = [
    ...(missingPairs > 0 ? (["missing_pairs_present"] as const) : []),
    ...(completePairs < input.enrollment.target_criterion.minimum_pairs
      ? (["minimum_pairs_not_met"] as const)
      : []),
  ].sort()
  const eligible =
    missingPairs === 0 && completePairs >= input.enrollment.target_criterion.minimum_pairs
  return LocalAaPairProjectionV1Schema.parse({
    planned_pairs: plannedPairs,
    complete_pairs: completePairs,
    missing_pairs: missingPairs,
    paired_counts: pairedCounts,
    missing_units: dispositionCounts.missing,
    endpoint_failures: dispositionCounts.endpoint,
    cases,
    ...(interval === undefined ? {} : { descriptive_interval: interval }),
    target_improvement: {
      read: eligible
        ? interval !== undefined &&
          interval.low > input.enrollment.target_criterion.minimum_meaningful_improvement
          ? "pass"
          : "fail"
        : "not_measured",
      method: "tango_score_interval_v1",
      minimum_pairs: input.enrollment.target_criterion.minimum_pairs,
      minimum_meaningful_improvement:
        input.enrollment.target_criterion.minimum_meaningful_improvement,
      rule: "low_strictly_greater_than_minimum_meaningful_improvement",
      limitations: targetLimitations,
    },
  })
}

export function createLocalAaExecutionAssurance(
  observations: readonly LocalAaProcessObservation[],
  enrollment: LocalAaPairEnrollment,
): LocalAaExecutionAssurance {
  if (enrollment.schema === "goppi.local_aa_pair_enrollment.v2")
    return createNativeAaAssurance(observations, enrollment)
  const dockerObservations = observations.flatMap((value) =>
    value.schema === "goppi.local_aa_process_observation.v1" ? [value] : [],
  )
  const started = dockerObservations.filter(
    (observation) => observation.receipt.observed_started_at !== null,
  )
  const runners = started.filter((observation) => observation.operation === "runner")
  const verifiers = started.filter((observation) => observation.operation === "verifier")
  const runnerIds = runners.flatMap((observation) =>
    observation.receipt.container_id === null ? [] : [observation.receipt.container_id],
  )
  const verifierIds = verifiers.flatMap((observation) =>
    observation.receipt.container_id === null ? [] : [observation.receipt.container_id],
  )
  const allIds = [...runnerIds, ...verifierIds]
  const expectedFacts = enrollment.arm_order.flatMap((arm, armPosition) =>
    enrollment.ordered_case_ids.flatMap((caseId) =>
      (["runner", "verifier"] as const).map((operation) => ({
        arm,
        armPosition: armPosition as 0 | 1,
        caseId,
        operation,
        attemptId: deriveLocalAaAttemptId(
          enrollment.aa_run_id,
          armPosition as 0 | 1,
          arm,
          caseId,
          operation,
        ),
      })),
    ),
  )
  const fullyObserved =
    observations.length === expectedFacts.length &&
    expectedFacts.every((expected) =>
      dockerObservations.some(
        (observation) =>
          observation.aa_run_id === enrollment.aa_run_id &&
          observation.enrollment_digest === enrollment.content_digest &&
          observation.arm === expected.arm &&
          observation.arm_position === expected.armPosition &&
          observation.case_id === expected.caseId &&
          observation.operation === expected.operation &&
          observation.receipt.attempt_id === expected.attemptId &&
          observation.receipt.observed_started_at !== null &&
          observation.receipt.container_id !== null,
      ),
    ) &&
    runnerIds.length === runners.length &&
    verifierIds.length === verifiers.length &&
    new Set(allIds).size === allIds.length
  return LocalAaExecutionAssuranceV1Schema.parse({
    evidence_class: "trusted_local_operator_observation",
    profile: "conformance_only",
    assurance_scope: "single_project_same_harness_execution",
    same_harness_bytes: true,
    statistical_independence: "not_established",
    operator_independence: "not_established",
    scorer_independence: "not_established",
    empirical_aa_calibration: false,
    process_separation: fullyObserved ? "observed" : "not_fully_observed",
    started_runner_attempts: runners.length,
    distinct_runner_container_ids: new Set(runnerIds).size,
    started_verifier_attempts: verifiers.length,
    distinct_verifier_container_ids: new Set(verifierIds).size,
    confirmation_authorized: false,
    merge_authorized: false,
    revert_authorized: false,
  })
}

export function createLocalAaLimitations(
  input: Readonly<{
    projection: LocalAaPairProjectionV1
    executionAssurance: LocalAaExecutionAssurance
    terminalReason: "completed" | "budget" | "executor_unavailable" | "explicit_partial"
  }>,
): readonly LocalAaLimitation[] {
  const limitations: LocalAaLimitation[] = [
    "conformance_only_not_model_calibration",
    "local_integrity_not_external_attestation",
    "statistical_independence_not_established",
    "total_final_artifact_erasure_not_detectable",
  ]
  if (input.executionAssurance.process_separation === "not_fully_observed")
    limitations.push("process_separation_not_fully_observed")
  if (input.projection.missing_pairs > 0) limitations.push("missing_pairs_present")
  if (input.projection.complete_pairs < input.projection.target_improvement.minimum_pairs)
    limitations.push("minimum_pairs_not_met")
  const dispositions = input.projection.cases.flatMap((entry) => [entry.baseline, entry.candidate])
  if (
    dispositions.some(
      (unit) => unit.disposition.kind === "missing" && unit.disposition.reason === "infra",
    )
  )
    limitations.push("runner_output_unavailable")
  if (
    dispositions.some(
      (unit) => unit.disposition.kind === "missing" && unit.disposition.reason === "verifier_infra",
    )
  )
    limitations.push("verifier_output_unavailable")
  if (
    dispositions.some(
      (unit) => unit.disposition.kind === "missing" && unit.disposition.reason === "not_started",
    )
  )
    limitations.push("runner_not_started")
  if (input.projection.endpoint_failures.total > 0) limitations.push("runner_endpoint_failure")
  if (input.terminalReason === "budget") limitations.push("execution_budget_exhausted")
  if (input.terminalReason === "executor_unavailable") limitations.push("executor_unavailable")
  return [...new Set(limitations)].sort()
}

function projectUnit(
  enrollment: LocalAaPairEnrollment,
  arm: LocalAaArm,
  caseId: string,
  observations: ReadonlyMap<string, LocalAaProcessObservation>,
  outcomes: ReadonlyMap<string, LocalAaParsedOutcome>,
): LocalAaUnitProjectionV1 {
  const armPosition = enrollment.arm_order.indexOf(arm) as 0 | 1
  const runnerId = deriveLocalAaAttemptId(
    enrollment.aa_run_id,
    armPosition,
    arm,
    caseId,
    "runner",
    enrollment.schema === "goppi.local_aa_pair_enrollment.v2" ? "native" : "docker",
  )
  const verifierId = deriveLocalAaAttemptId(
    enrollment.aa_run_id,
    armPosition,
    arm,
    caseId,
    "verifier",
    enrollment.schema === "goppi.local_aa_pair_enrollment.v2" ? "native" : "docker",
  )
  const runner = observations.get(runnerId)
  if (runner === undefined) {
    return { disposition: unresolvedDisposition("not_started", ZERO_DIGEST) }
  }
  const verifier = observations.get(verifierId)
  const outcome = outcomes.get(verifierId)
  const runnerCompleted =
    runner.receipt.termination_reason === "completed" &&
    runner.receipt.output_available &&
    runner.receipt.exit_code === 0
  if (!runnerCompleted && (verifier !== undefined || outcome !== undefined)) {
    throw new LocalAaError("LOCAL_AA_HISTORY_INVALID")
  }
  const runnerDigest = runner.content_digest
  if (runner.receipt.termination_reason === "timeout") {
    return {
      disposition: unresolvedDisposition("agent_timeout", runner.receipt.content_digest),
      runner_observation_digest: runnerDigest,
    }
  }
  if (runner.receipt.termination_reason === "output_limit") {
    return {
      disposition: unresolvedDisposition("agent_budget", runner.receipt.content_digest),
      runner_observation_digest: runnerDigest,
    }
  }
  if (
    runner.receipt.termination_reason !== "completed" ||
    !runner.receipt.output_available ||
    runner.receipt.exit_code !== 0
  ) {
    return {
      disposition: unresolvedDisposition("infra", runner.receipt.content_digest),
      runner_observation_digest: runnerDigest,
    }
  }
  if (verifier === undefined) {
    return {
      disposition: unresolvedDisposition("infra", runner.receipt.content_digest),
      runner_observation_digest: runnerDigest,
    }
  }
  const verifierCompleted =
    verifier.receipt.termination_reason === "completed" &&
    verifier.receipt.output_available &&
    verifier.receipt.exit_code === 0
  if (!verifierCompleted && outcome !== undefined) {
    throw new LocalAaError("LOCAL_AA_HISTORY_INVALID")
  }
  if (outcome === undefined) {
    return {
      disposition: unresolvedDisposition("verifier_infra", verifier.receipt.content_digest),
      runner_observation_digest: runnerDigest,
      verifier_observation_digest: verifier.content_digest,
    }
  }
  const value = outcome.outcome.outcome
  if (value.kind === "scalar") throw new LocalAaError("LOCAL_AA_ARTIFACT_INVALID")
  // A recorded non-binary outcome is the verifier refusing the answer on admission. It is
  // routed by the same rule the paired run applies, so both read the same unit the same way.
  const routed = value.kind === "binary" ? undefined : verifierReasonOutcome(value.reason)
  if (routed !== undefined && routed.reason !== "agent_answer") {
    throw new LocalAaError("LOCAL_AA_ARTIFACT_INVALID")
  }
  return {
    disposition:
      routed === undefined
        ? plannedDisposition(value, verifier.receipt.content_digest)
        : unresolvedDisposition(routed.reason, verifier.receipt.content_digest, routed.detail),
    runner_observation_digest: runnerDigest,
    verifier_observation_digest: verifier.content_digest,
    parsed_outcome_digest: outcome.content_digest,
  }
}

function binaryValue(unit: LocalAaUnitProjectionV1): boolean | undefined {
  switch (unit.disposition.kind) {
    case "observed":
      if (unit.disposition.outcome.kind !== "binary")
        throw new LocalAaError("LOCAL_AA_ARTIFACT_INVALID")
      return unit.disposition.outcome.value
    case "endpoint_failure":
      return false
    case "missing":
      return undefined
  }
}

function indexObservations(
  input: LocalAaPairProjectionInput,
): ReadonlyMap<string, LocalAaProcessObservation> {
  const indexed = new Map<string, LocalAaProcessObservation>()
  for (const observation of input.processObservations) {
    const expectedPosition = input.enrollment.arm_order.indexOf(observation.arm)
    const expectedAttempt = deriveLocalAaAttemptId(
      input.enrollment.aa_run_id,
      expectedPosition as 0 | 1,
      observation.arm,
      observation.case_id,
      observation.operation,
      input.enrollment.schema === "goppi.local_aa_pair_enrollment.v2" ? "native" : "docker",
    )
    if (
      observation.aa_run_id !== input.enrollment.aa_run_id ||
      observation.enrollment_digest !== input.enrollment.content_digest ||
      observation.arm_position !== expectedPosition ||
      observation.receipt.attempt_id !== expectedAttempt ||
      !input.enrollment.ordered_case_ids.includes(observation.case_id) ||
      indexed.has(expectedAttempt)
    ) {
      throw new LocalAaError("LOCAL_AA_HISTORY_INVALID")
    }
    indexed.set(expectedAttempt, observation)
  }
  return indexed
}

function indexOutcomes(
  input: LocalAaPairProjectionInput,
  observations: ReadonlyMap<string, LocalAaProcessObservation>,
): ReadonlyMap<string, LocalAaParsedOutcome> {
  const indexed = new Map<string, LocalAaParsedOutcome>()
  for (const outcome of input.parsedOutcomes) {
    const expectedPosition = input.enrollment.arm_order.indexOf(outcome.arm)
    const expectedAttempt = deriveLocalAaAttemptId(
      input.enrollment.aa_run_id,
      expectedPosition as 0 | 1,
      outcome.arm,
      outcome.case_id,
      "verifier",
      input.enrollment.schema === "goppi.local_aa_pair_enrollment.v2" ? "native" : "docker",
    )
    const observation = observations.get(expectedAttempt)
    if (
      outcome.aa_run_id !== input.enrollment.aa_run_id ||
      outcome.enrollment_digest !== input.enrollment.content_digest ||
      outcome.arm_position !== expectedPosition ||
      outcome.verifier_attempt_id !== expectedAttempt ||
      !input.enrollment.ordered_case_ids.includes(outcome.case_id) ||
      indexed.has(expectedAttempt) ||
      observation === undefined ||
      observation.operation !== "verifier" ||
      outcome.verifier_observation_digest !== observation.content_digest ||
      outcome.expected_public_identity_digest !==
        observation.request_commitment.expected_public_identity_digest
    ) {
      throw new LocalAaError("LOCAL_AA_HISTORY_INVALID")
    }
    indexed.set(expectedAttempt, outcome)
  }
  return indexed
}

const ZERO_DIGEST = `sha256:${"0".repeat(64)}`
