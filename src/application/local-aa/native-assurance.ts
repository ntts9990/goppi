import type { LocalAaPairEnrollment, LocalAaProcessObservation } from "./backend-contracts.js"
import { deriveLocalAaAttemptId } from "./contracts.js"
import {
  type LocalAaExecutionAssuranceV2,
  LocalAaExecutionAssuranceV2Schema,
} from "./native-result.js"
export function createNativeAaAssurance(
  observations: readonly LocalAaProcessObservation[],
  enrollment: LocalAaPairEnrollment,
): LocalAaExecutionAssuranceV2 {
  const native = observations.flatMap((value) =>
    value.schema === "goppi.local_aa_process_observation.v2" ? [value] : [],
  )
  const started = native.filter((value) => value.receipt.observed_started_at !== null)
  const runners = started.filter((value) => value.operation === "runner")
  const verifiers = started.filter((value) => value.operation === "verifier")
  const runnerInstances = runners.flatMap((value) =>
    value.receipt.process_instance_id === null ? [] : [value.receipt.process_instance_id],
  )
  const verifierInstances = verifiers.flatMap((value) =>
    value.receipt.process_instance_id === null ? [] : [value.receipt.process_instance_id],
  )
  const allInstances = [...runnerInstances, ...verifierInstances]
  const expected = enrollment.arm_order.flatMap((arm, index) =>
    enrollment.ordered_case_ids.flatMap((caseId) =>
      (["runner", "verifier"] as const).map((operation) => ({
        arm,
        position: index === 0 ? (0 as const) : (1 as const),
        caseId,
        operation,
        attemptId: deriveLocalAaAttemptId(
          enrollment.aa_run_id,
          index === 0 ? 0 : 1,
          arm,
          caseId,
          operation,
          "native",
        ),
      })),
    ),
  )
  const fullyObserved =
    observations.length === expected.length &&
    expected.every((item) =>
      native.some(
        (value) =>
          value.aa_run_id === enrollment.aa_run_id &&
          value.enrollment_digest === enrollment.content_digest &&
          value.arm === item.arm &&
          value.arm_position === item.position &&
          value.case_id === item.caseId &&
          value.operation === item.operation &&
          value.receipt.attempt_id === item.attemptId &&
          value.receipt.process_instance_id !== null &&
          value.receipt.observed_started_at !== null &&
          value.receipt.observed_pid !== null &&
          value.receipt.observed_pgid !== null,
      ),
    ) &&
    allInstances.length === native.length &&
    new Set(allInstances).size === allInstances.length
  return LocalAaExecutionAssuranceV2Schema.parse({
    backend: "native",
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
    distinct_runner_process_instances: new Set(runnerInstances).size,
    started_verifier_attempts: verifiers.length,
    distinct_verifier_process_instances: new Set(verifierInstances).size,
    authenticated_attempt_ids: native.map((value) => value.receipt.attempt_id),
    native_isolation: "trusted_local_no_hostile_code_containment",
    confirmation_authorized: false,
    merge_authorized: false,
    revert_authorized: false,
  })
}
