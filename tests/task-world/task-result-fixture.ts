import {
  sealTaskWorldTaskView,
  type TaskWorldAcceptanceRun,
  TaskWorldAcceptanceRunSchema,
  type TaskWorldAttemptOutcome,
  type TaskWorldExecutionGate,
  TaskWorldExecutionGateSchema,
  type TaskWorldPatchReceipt,
  TaskWorldPatchReceiptSchema,
  taskWorldAttemptEvaluable,
  taskWorldAttemptEvaluationConsistent,
} from "../../src/contracts/task-world-task.js"
import {
  sealTaskWorldTaskResult,
  type TaskWorldTaskResult,
} from "../../src/contracts/task-world-task-result.js"

export const SYNTHETIC_TASK = `task-${"1".repeat(32)}`
export const SYNTHETIC_PI_ATTEMPT = `pi-${"2".repeat(32)}`
export const SYNTHETIC_ACCEPTANCE = `acc-${"3".repeat(32)}`
const JOURNALED: ReadonlySet<TaskWorldExecutionGate> = new Set([
  "attempt_in_progress",
  "attempt_owner_other_host",
  "attempt_recovery_needed",
  "attempt_recorded",
])

/** A sealed view whose policy, process and model fields agree with the gate, as the view requires. */
export function syntheticTaskView(
  gate: TaskWorldExecutionGate,
  patch: TaskWorldPatchReceipt,
  acceptance: TaskWorldAcceptanceRun,
  /** Fields that replace the derived ones, such as a recorded attempt's outcome. */
  overrides: Readonly<{ attempt_outcome?: TaskWorldAttemptOutcome }> = {},
) {
  const unknown = gate === "execution_evidence_invalid"
  const journaled = JOURNALED.has(gate)
  return sealTaskWorldTaskView({
    schema: "goppi.task_world_task_view.v1",
    task_id: SYNTHETIC_TASK,
    state: "workspace_ready",
    problem: "the service reports a damaged state",
    action: "show the service state",
    expected: "the state is pending",
    source_base_commit: "a".repeat(40),
    source_base_tree_oid: "b".repeat(40),
    derived_tree_oid: "c".repeat(40),
    selected_file_count: 1,
    workspace_path: "/candidate-workspaces/task",
    scope_digest: `sha256:${"d".repeat(64)}`,
    workspace_integrity: "not_checked",
    content_review: "declared_acceptable_unchecked",
    file_review_provenance: "operator_declared_unverified",
    independent_acceptance: "controls_match_local_unverified",
    acceptance_test_count: 1,
    execution_gate: gate,
    attempt_outcome: gate === "attempt_recorded" ? "completed" : null,
    policy_attempt: unknown
      ? "unknown"
      : gate === "not_prepared"
        ? "not_prepared"
        : gate === "policy_prepared"
          ? "available"
          : "consumed",
    candidate_access: "not_authorized",
    agent_execution: unknown ? "unknown" : journaled ? "pi_process_receipt_only" : "not_started",
    model_execution: unknown
      ? "unknown"
      : journaled
        ? "not_performed_fixture_provider"
        : "not_started",
    patch_receipt: patch,
    acceptance_run: acceptance,
    readiness: "blocked",
    missing: ["independent_acceptance"],
    next_action: taskWorldAttemptEvaluable(patch, acceptance)
      ? "evaluate_attempt"
      : "inspect_attempt_result",
    ...overrides,
  })
}

/** A sealed task result over `syntheticTaskView`; `attempt` replaces any attempt field. */
export function syntheticTaskResult(
  gate: TaskWorldExecutionGate,
  patch: TaskWorldPatchReceipt,
  acceptance: TaskWorldAcceptanceRun,
  attempt: Partial<TaskWorldTaskResult["attempt"]> = {},
  view: Parameters<typeof syntheticTaskView>[3] = {},
): TaskWorldTaskResult {
  const recorded = gate === "attempt_recorded"
  return sealTaskWorldTaskResult({
    schema: "goppi.task_world_task_result.v1",
    view: syntheticTaskView(gate, patch, acceptance, view),
    attempt: {
      attempt_id: gate === "not_prepared" ? null : SYNTHETIC_PI_ATTEMPT,
      evaluation_attempt_id: patch === "sealed" ? SYNTHETIC_ACCEPTANCE : null,
      provider: JOURNALED.has(gate) ? "fixture" : null,
      exit_code: recorded ? 0 : null,
      cleanup: recorded ? "removed" : "not_started",
      binding_check: recorded ? "caller_confirmed" : null,
      delta: {
        status: recorded ? "unattributed_workspace_delta" : "not_recorded",
        scope: recorded ? "within_allowed_paths" : "not_evaluated",
        changed_paths: recorded ? ["src/state.js"] : [],
        scope_violations: [],
      },
      ledger: recorded
        ? {
            status: "collected",
            summary: {
              admitted: 1,
              forwarded: 1,
              upstream_completed: 1,
              unknown_after_forward: 0,
              rejected_before_forward: 0,
              rejected_after_deadline: 0,
              unresolved: 0,
              deadline_reached: false,
            },
          }
        : { status: "not_recorded", summary: null },
      attribution: "unattributed",
      reason_code: null,
      ...attempt,
    },
    attempt_trace: {
      candidate_output: { state: "not_recorded", size_bytes: null, sha256: null },
      gateway_exchange: { state: "not_recorded", size_bytes: null, sha256: null },
    },
    world_prediction: "not_bound",
    limits: {
      acceptance_authority: "local_controls_unverified",
      merge_authorized: false,
      verdict_integrity: "candidate_code_shares_test_process",
      producer_authenticity: "project_local_not_established",
    },
  })
}

/** Every execution gate, patch receipt and acceptance run combination the view admits. */
export function consistentTaskStates() {
  return TaskWorldExecutionGateSchema.options.flatMap((gate) =>
    TaskWorldPatchReceiptSchema.options.flatMap((patch) =>
      TaskWorldAcceptanceRunSchema.options
        .filter((acceptance) => taskWorldAttemptEvaluationConsistent(gate, patch, acceptance))
        .map((acceptance) => ({ gate, patch, acceptance })),
    ),
  )
}
