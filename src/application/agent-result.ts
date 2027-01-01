import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { COMPARISON_LOCK_INPUT_CODES } from "../contracts/comparison-refusals.js"
import { TaskWorldAttemptEvaluationReasonSchema } from "../contracts/task-world-attempt-evaluation.js"
import {
  TaskWorldAcceptanceRunSchema,
  type TaskWorldAttemptOutcome,
  TaskWorldAttemptOutcomeSchema,
} from "../contracts/task-world-task.js"
import { printableJson } from "../project/display-text.js"
import { PI_INSTALLATION_CODES } from "../runtime/pi-installation.js"
import { RunOutcomeSchema } from "./local-run-classification.js"
import { ReadReasonCodeSchema } from "./read-reasons.js"

/**
 * The one result envelope of the agent surface, `goppi.agent_result.v1`, and the registries its
 * codes come from. Every MCP tool result and every
 * CLI `--json-envelope` output is one sealed envelope: `status` says whether the call did its job,
 * `verdict` what the evidence shows, `limits` what it does not establish and `next_actions` who may
 * act next, by which tool or command and with which effects. The envelope is a projection that is
 * never stored; the read model it wraps is its `subject`.
 */
const AGENT_RESULT_DOMAIN = "goppi:agent-result:v1"
const Digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u)

/** Every tool some MCP profile registers, in registration order. */
const AgentToolNameSchema = z.enum([
  "goppi_inspect_project",
  "goppi_get_world_check",
  "goppi_list_tasks",
  "goppi_get_task",
  "goppi_validate_plan",
  "goppi_list_runs",
  "goppi_get_run",
  "goppi_get_execution_state",
  "goppi_list_external",
  "goppi_get_external",
  "goppi_evaluate_plan",
])
export type AgentToolName = z.infer<typeof AgentToolNameSchema>

/** What a result answers. A verdict operation judges evidence; the others list or report state. */
const VERDICT_KINDS = {
  "plan.evaluate": "run_classification",
  "plan.validate": "plan_validity",
  "project.inspect": null,
  "run.get": "run_classification",
  "run.list": null,
  "run.state": null,
  "task.list": null,
  "task.result": "task_acceptance",
  "world.check": null,
  "external.list": null,
  "external.get": null,
} as const
export type AgentOperation = keyof typeof VERDICT_KINDS
const AGENT_OPERATIONS = Object.keys(VERDICT_KINDS) as [AgentOperation, ...AgentOperation[]]
const AgentOperationSchema = z.enum(AGENT_OPERATIONS)

/** A Pi attempt's outcome other than `completed`, as a second reason of a task verdict (M1). */
const ATTEMPT_OUTCOME_REASONS = TaskWorldAttemptOutcomeSchema.options
  .filter((outcome) => outcome !== "completed")
  .map((outcome) => `attempt_outcome_${outcome}` as const)

/**
 * Each verdict kind's values, authorities and reason codes: the vocabulary of the read model that
 * holds the judgment. A reason code says why the verdict has its value; a code that only states
 * how a record is stored is no reason.
 */
const VERDICTS = {
  plan_validity: {
    values: ["invalid", "valid"],
    authorities: ["local_checks_only"],
    reasons: ReadReasonCodeSchema.options,
  },
  run_classification: {
    values: [...RunOutcomeSchema.options, "unfinished"],
    authorities: ["local_result_authenticated", "local_run_recorded", "not_established"],
    reasons: ["gate_lock_missing", "run_fixed_program_changed", "run_unfinished"],
  },
  task_acceptance: {
    values: TaskWorldAcceptanceRunSchema.options,
    authorities: ["local_controls_unverified"],
    reasons: [...TaskWorldAttemptEvaluationReasonSchema.options, ...ATTEMPT_OUTCOME_REASONS],
  },
} as const satisfies Record<
  string,
  Readonly<{
    values: readonly string[]
    authorities: readonly string[]
    reasons: readonly string[]
  }>
>
type AgentVerdictKind = keyof typeof VERDICTS

/** The reason code a task verdict adds for its attempt's outcome, or null for a completed one. */
export function agentAttemptOutcomeReason(
  outcome: TaskWorldAttemptOutcome | null,
): (typeof ATTEMPT_OUTCOME_REASONS)[number] | null {
  return outcome === null || outcome === "completed" ? null : `attempt_outcome_${outcome}`
}

/** The reason codes that may explain a verdict of `kind`. */
export function agentVerdictReasons(kind: AgentVerdictKind): readonly string[] {
  return VERDICTS[kind].reasons
}

/** A call status. Only `complete` and `pending` are not tool errors (R1). */
const AgentStatusSchema = z.enum([
  "complete",
  "pending",
  "blocked",
  "refused",
  "not_found",
  "unavailable",
])
export type AgentStatus = z.infer<typeof AgentStatusSchema>

/** R1: a result is a tool error exactly when its call did not do its job. */
export function agentResultIsError(status: AgentStatus): boolean {
  return status !== "complete" && status !== "pending"
}

const AgentEffectSchema = z.enum([
  "read_only",
  "writes_evidence",
  "starts_docker",
  "starts_native",
  "spends_model_budget",
])
type AgentEffect = z.infer<typeof AgentEffectSchema>

/**
 * One token of an action's command line: a word, a required argument's value, an optional flag
 * and its argument when the action has it, or the canonical project path.
 */
export type AgentCliToken =
  | string
  | Readonly<{ arg: string }>
  | Readonly<{ flag: string; arg: string }>
  | Readonly<{ project: true }>
type AgentNoneReason = "caller_input_required" | "human_judgment" | "no_command_in_this_build"

/**
 * An action: who may take it (not a security boundary), its effects, whether it can be undone, and
 * how: an MCP tool with the arguments it takes and its fixed ones, a CLI command line, or neither
 * and why. A command line with an angle-bracket word names a value only its operator chooses.
 */
export type AgentActionTraits = Readonly<{
  by: "agent" | "operator" | "person"
  effects: AgentEffect
  irreversible: boolean
  tool?: Readonly<{
    name: AgentToolName
    takes: readonly string[]
    fixed?: Readonly<Record<string, boolean>>
  }>
  cli?: readonly AgentCliToken[]
  none?: AgentNoneReason
}>

const project = { project: true } as const
const runAlias = { arg: "run_alias" } as const
const attemptId = { arg: "attempt_id" } as const
/** `goppi task <verb>` or `goppi world <verb>` for this action's task or attempt in the project. */
const taskCommand = (verb: string, ...rest: AgentCliToken[]): readonly AgentCliToken[] => [
  "goppi",
  "task",
  verb,
  "--project",
  project,
  "--task",
  { arg: "task_id" },
  ...rest,
]
const worldCommand = (verb: string): readonly AgentCliToken[] => [
  "goppi",
  "world",
  verb,
  "--project",
  project,
  "--attempt",
  attemptId,
  "--json-envelope",
]
const testCommand = ["goppi", "task", "test", "--help"] as const
const agentReads = (
  tool: AgentToolName,
  takes: readonly string[],
  cli?: readonly AgentCliToken[],
): AgentActionTraits => ({
  by: "agent",
  effects: "read_only",
  irreversible: false,
  tool: { name: tool, takes },
  ...(cli === undefined ? {} : { cli }),
})
const operatorRuns = (
  effects: AgentEffect,
  irreversible: boolean,
  cli: readonly AgentCliToken[],
): AgentActionTraits => ({ by: "operator", effects, irreversible, cli })
const personDecides: AgentActionTraits = {
  by: "person",
  effects: "read_only",
  irreversible: false,
  none: "human_judgment",
}

/**
 * The one next-action vocabulary. It gathers the run usability actions, the task view's next
 * actions and the task, world and list lookups' actions, so every result names its next step in it.
 */
export const AGENT_ACTIONS = {
  calibrate_test: operatorRuns("starts_docker", false, testCommand),
  check_task: {
    ...agentReads(
      "goppi_get_task",
      ["task_id", "paths_offset"],
      taskCommand("check", { flag: "--paths-offset", arg: "paths_offset" }, "--json-envelope"),
    ),
    tool: {
      name: "goppi_get_task",
      takes: ["task_id", "paths_offset"],
      fixed: { check_workspace: true },
    },
  },
  create_new_task: operatorRuns("writes_evidence", false, ["goppi", "task", "create", "--help"]),
  create_new_test: operatorRuns("writes_evidence", false, testCommand),
  diagnose_run: operatorRuns("read_only", false, [
    "goppi",
    "run",
    "diagnose",
    "--run",
    runAlias,
    "--human",
  ]),
  edit_input: {
    by: "agent",
    effects: "read_only",
    irreversible: false,
    none: "caller_input_required",
  },
  // Spending model budget cannot be undone, as for run_attempt.
  evaluate: {
    ...operatorRuns("spends_model_budget", true, [
      "goppi",
      "cycle",
      { arg: "plan_flag" },
      { arg: "plan" },
      "--run",
      runAlias,
      { flag: "--for-self-improvement-gate", arg: "for_self_improvement_gate" },
    ]),
    tool: {
      name: "goppi_evaluate_plan",
      takes: ["plan", "run_alias", "for_self_improvement_gate"],
    },
  },
  evaluate_attempt: operatorRuns(
    "starts_docker",
    true,
    taskCommand("evaluate", "--workspace-root", "<evaluator-only-directory>"),
  ),
  get_execution_state: agentReads(
    "goppi_get_execution_state",
    ["run_alias"],
    ["goppi", "run", "state", "--run", runAlias],
  ),
  get_external: agentReads(
    "goppi_get_external",
    ["import_alias"],
    ["goppi", "external", "show", "--import", { arg: "import_alias" }, "--json"],
  ),
  get_run: agentReads(
    "goppi_get_run",
    ["run_alias", "include_attempts"],
    ["goppi", "run", "show", "--run", runAlias],
  ),
  get_task: agentReads(
    "goppi_get_task",
    ["task_id", "check_workspace", "paths_offset"],
    taskCommand("result", { flag: "--paths-offset", arg: "paths_offset" }, "--json-envelope"),
  ),
  inspect_attempt_result: agentReads("goppi_get_task", ["task_id"], taskCommand("result")),
  inspect_calibration: operatorRuns("read_only", false, testCommand),
  get_world_check: agentReads("goppi_get_world_check", ["attempt_id"], worldCommand("show-check")),
  // Which Pi to install and where is the user's choice; the refusal's remediation has the commands.
  install_pi: personDecides,
  inspect_partial_workspace: personDecides,
  inspect_project: agentReads("goppi_inspect_project", []),
  inspect_test_limit: personDecides,
  list_runs: agentReads(
    "goppi_list_runs",
    ["limit", "cursor"],
    [
      "goppi",
      "run",
      "list",
      { flag: "--limit", arg: "limit" },
      { flag: "--cursor", arg: "cursor" },
    ],
  ),
  list_external: agentReads("goppi_list_external", [], ["goppi", "external", "list", "--json"]),
  list_tasks: agentReads(
    "goppi_list_tasks",
    ["limit", "cursor"],
    [
      "goppi",
      "task",
      "list",
      "--project",
      project,
      { flag: "--limit", arg: "limit" },
      { flag: "--cursor", arg: "cursor" },
    ],
  ),
  prepare_independent_acceptance: operatorRuns("writes_evidence", false, testCommand),
  preserve_evidence: personDecides,
  // The CLI command of the failed call's read, which writes the whole result outside an MCP frame;
  // agentReadWithCli gives it that command line.
  read_with_cli: { by: "operator", effects: "read_only", irreversible: false },
  recover_attempt: operatorRuns("starts_docker", true, taskCommand("recover")),
  recover_on_owner_host: {
    by: "operator",
    effects: "starts_docker",
    irreversible: true,
    none: "human_judgment",
  },
  repair_workspace: personDecides,
  repair_evidence: personDecides,
  resolve_multiple_seals: personDecides,
  resolve_unstarted_claim: personDecides,
  retry_calibration: operatorRuns("starts_docker", false, testCommand),
  retry_test_create: operatorRuns("writes_evidence", false, testCommand),
  review_calibration: personDecides,
  review_files: operatorRuns("writes_evidence", false, taskCommand("files", "--human")),
  review_result: personDecides,
  review_test: operatorRuns("writes_evidence", false, testCommand),
  revise_plan: personDecides,
  revise_task: personDecides,
  run_attempt: {
    by: "operator",
    effects: "spends_model_budget",
    irreversible: true,
    none: "no_command_in_this_build",
  },
  run_doctor: operatorRuns("read_only", false, ["goppi", "doctor", "--human"]),
  // Only the account, host and host key that sealed the policy can run it; none is named here.
  run_on_policy_host: {
    by: "operator",
    effects: "spends_model_budget",
    irreversible: true,
    none: "human_judgment",
  },
  seal_test: operatorRuns("writes_evidence", false, testCommand),
  start_new_attempt: operatorRuns("starts_docker", false, [
    "goppi",
    "world",
    "check-docker",
    "--help",
  ]),
  try: operatorRuns("starts_native", false, ["goppi", "try", "--human"]),
  validate_plan: agentReads("goppi_validate_plan", ["plan"]),
  wait_for_attempt: agentReads("goppi_get_task", ["task_id"], taskCommand("show")),
} as const satisfies Record<string, AgentActionTraits>
export type AgentActionName = keyof typeof AGENT_ACTIONS
const AgentActionNameSchema = z.enum(
  Object.keys(AGENT_ACTIONS).sort() as [AgentActionName, ...AgentActionName[]],
)

/** R6: an action that changes anything, or that only a person can take, needs a user decision. */
export function agentActionNeedsDecision(traits: AgentActionTraits): boolean {
  return traits.effects !== "read_only" || traits.by === "person"
}

/** What a result does not establish, as codes instead of sentences (§3.2). */
const AgentLimitCodeSchema = z.enum([
  "acceptance_local_unverified",
  "acceptance_not_established",
  "activity_unknown",
  "agent_execution_not_observed",
  "billing_settlement_unknown",
  "candidate_code_shares_test_process",
  "cleanup_unknown",
  "delta_unattributed",
  "deployment_not_observed",
  "evaluator_only_output",
  "evidence_refs_not_proof",
  "execution_readiness_unknown",
  "file_review_unverified",
  "inventory_incomplete",
  "local_authentication_not_portable",
  "not_merge_approval",
  "producer_origin_not_established",
  "result_not_sealed",
  "source_provenance_unverified",
  "subject_omitted",
  "subject_paged",
  "synthetic_example_not_evaluation",
  "test_execution_not_observed",
  "world_prediction_not_bound",
])
export type AgentLimitCode = z.infer<typeof AgentLimitCodeSchema>

/**
 * An error's class. The last four name an evaluation that stopped, as google.rpc.Code names the
 * same conditions: a budget it exceeds, a time limit, a cancellation and a facility unavailable.
 */
const ErrorCategorySchema = z.enum([
  "input_invalid",
  "not_found",
  "precondition_unmet",
  "conflict",
  "busy",
  "integrity_unverifiable",
  "too_large",
  "internal",
  "resource_exhausted",
  "deadline_exceeded",
  "cancelled",
  "unavailable",
])
const RetryableSchema = z.enum(["no", "after_change", "after_wait", "yes"])

/**
 * An error's next step that is the failed call itself: the registry action that makes that call,
 * with its arguments and so with its own effects (R6).
 */
export type AgentSameCall = "same_call"

/**
 * An error code's class, its retry rule, the call status it implies and the actions that answer it.
 * Existing codes keep their spelling for their consumers; a new code is UPPER_SNAKE (§3.4). A
 * sentence is given only where no feature owns the error's wording.
 */
export type AgentErrorTraits = Readonly<{
  category: z.infer<typeof ErrorCategorySchema>
  retryable: z.infer<typeof RetryableSchema>
  retry_after_ms?: number
  status: Exclude<AgentStatus, "complete" | "pending">
  actions: readonly [AgentActionName | AgentSameCall, ...(AgentActionName | AgentSameCall)[]]
  sentence?: string
}>

/** The user's Pi cannot be used, so the plan was not judged and nothing started. */
const PI_INSTALLATION_ERROR = {
  category: "precondition_unmet",
  retryable: "after_change",
  status: "blocked",
  actions: ["install_pi"],
} as const satisfies AgentErrorTraits

const comparisonInputError = {
  category: "input_invalid",
  retryable: "after_change",
  status: "refused",
  actions: ["edit_input"],
} as const satisfies AgentErrorTraits
const comparisonInputErrors = Object.fromEntries(
  COMPARISON_LOCK_INPUT_CODES.map((code) => [code, comparisonInputError]),
) as Record<(typeof COMPARISON_LOCK_INPUT_CODES)[number], typeof comparisonInputError>

export function isComparisonInputError(
  value: unknown,
): value is keyof typeof comparisonInputErrors {
  return typeof value === "string" && Object.hasOwn(comparisonInputErrors, value)
}

/** The one error code registry of the agent surface. */
export const AGENT_ERRORS = {
  COMMAND_FAILED: {
    category: "precondition_unmet",
    retryable: "after_change",
    status: "blocked",
    actions: ["get_execution_state", "run_doctor"],
  },
  COMMAND_INPUT_INVALID: {
    category: "input_invalid",
    retryable: "after_change",
    status: "refused",
    actions: ["edit_input"],
  },
  // A refused evaluation's failure family (application/live-execution/failure-family.ts): one row
  // each, so the five read apart on error.code, category and retry rule (AX-1 review H1). Among
  // them, EVALUATION_RUN_PROGRAM_CHANGED is no family but the row of one refusal.
  EVALUATION_BUDGET_EXCEEDED: {
    category: "resource_exhausted",
    retryable: "after_change",
    status: "blocked",
    actions: ["revise_plan", "get_execution_state"],
  },
  EVALUATION_CANCELLED: {
    category: "cancelled",
    retryable: "after_wait",
    status: "blocked",
    actions: ["get_execution_state", "evaluate"],
  },
  EVALUATION_EVIDENCE_UNVERIFIABLE: {
    category: "integrity_unverifiable",
    retryable: "no",
    status: "unavailable",
    actions: ["preserve_evidence", "get_execution_state"],
  },
  EVALUATION_INFRASTRUCTURE_UNAVAILABLE: {
    category: "unavailable",
    retryable: "after_change",
    status: "blocked",
    actions: ["run_doctor", "get_execution_state"],
  },
  // A Docker create whose outcome stayed unknown: the run has no terminal result and Docker
  // may have started its container. A final evaluation runs only natively, so this run is never
  // one: after a wait, the same plan and alias recover it without creating or starting again.
  EVALUATION_RECOVERY_REQUIRED: {
    category: "unavailable",
    retryable: "after_wait",
    status: "blocked",
    actions: ["get_execution_state", "evaluate"],
  },
  // The alias names a run that goppi's current fixed programs cannot resume: its charges are
  // read first, then the plan is evaluated under a new alias, as the operator is told.
  EVALUATION_RUN_PROGRAM_CHANGED: {
    category: "input_invalid",
    retryable: "after_change",
    status: "refused",
    actions: ["get_execution_state", "edit_input"],
  },
  EVALUATION_TIME_LIMIT: {
    category: "deadline_exceeded",
    retryable: "no",
    status: "blocked",
    actions: ["get_execution_state", "preserve_evidence"],
  },
  ISOLATED_EXECUTION_UNAVAILABLE: {
    category: "precondition_unmet",
    retryable: "after_change",
    status: "blocked",
    actions: ["run_doctor"],
  },
  // The alias is reserved for a run that another plan, Goppi version or input started: its charges
  // are read first, then the plan is evaluated under a new alias.
  LOCAL_RUN_IDENTITY_CONFLICT: {
    category: "input_invalid",
    retryable: "after_change",
    status: "refused",
    actions: ["get_execution_state", "edit_input"],
  },
  MCP_EVALUATION_FAILED: {
    category: "internal",
    retryable: "no",
    status: "unavailable",
    actions: ["get_execution_state", "preserve_evidence"],
    sentence:
      "The evaluation stopped on an unexpected error after it started, so it may have reserved the run alias or charged model budget. Read its execution state before deciding anything else.",
  },
  MCP_EVALUATION_IN_PROGRESS: {
    category: "conflict",
    retryable: "after_wait",
    status: "refused",
    actions: ["get_execution_state"],
    sentence:
      "An evaluation with this run alias is already running in this server; read its execution state instead of starting another or choosing a new alias.",
  },
  MCP_INPUT_INVALID: {
    category: "input_invalid",
    retryable: "after_change",
    status: "refused",
    actions: ["edit_input"],
  },
  MCP_RESULT_INVALID: {
    category: "integrity_unverifiable",
    retryable: "no",
    status: "unavailable",
    actions: ["preserve_evidence"],
    sentence:
      "The stored evidence or this server's result could not be read or verified, so no result is given. Preserve the project directory for diagnosis.",
  },
  MCP_RESULT_TOO_LARGE: {
    category: "too_large",
    retryable: "after_change",
    status: "refused",
    actions: ["edit_input", "read_with_cli"],
    sentence:
      "The result does not fit one MCP frame. Call again with a smaller page, or have an operator read it with the CLI command this tool mirrors.",
  },
  MCP_SERVER_BUSY: {
    category: "busy",
    retryable: "after_wait",
    retry_after_ms: 1_000,
    status: "unavailable",
    actions: ["same_call"],
    sentence:
      "This server is handling its maximum number of calls; make the same call again later.",
  },
  NATIVE_PI_INSTALLATION_INVALID: PI_INSTALLATION_ERROR,
  NATIVE_PI_NOT_FOUND: PI_INSTALLATION_ERROR,
  NATIVE_PI_PROFILE_IDENTITY_MISMATCH: {
    category: "input_invalid",
    retryable: "after_change",
    status: "refused",
    actions: ["edit_input"],
  },
  // Another installation changed a Pi file during the read: after it ends, the same call can pass.
  NATIVE_PI_RUNTIME_CHANGED: {
    category: "precondition_unmet",
    retryable: "after_wait",
    status: "blocked",
    actions: ["same_call"],
  },
  NATIVE_PI_VERSION_UNSUPPORTED: PI_INSTALLATION_ERROR,
  PROJECT_UNTRUSTED: {
    category: "precondition_unmet",
    retryable: "no",
    status: "refused",
    actions: ["run_doctor"],
  },
  ...comparisonInputErrors,
  VERSION_ONLY_FOR_THE_GATE: {
    category: "input_invalid",
    retryable: "after_change",
    status: "refused",
    actions: ["edit_input"],
  },
  VERSION_NOT_READ: {
    category: "input_invalid",
    retryable: "no",
    status: "refused",
    actions: ["preserve_evidence"],
  },
  run_not_found: {
    category: "not_found",
    retryable: "after_change",
    status: "not_found",
    actions: ["list_runs"],
  },
  external_import_not_found: {
    category: "not_found",
    retryable: "after_change",
    status: "not_found",
    actions: ["list_external"],
    sentence:
      "This external import alias is not stored in the project. List the stored external imports first.",
  },
  run_read_failed: {
    category: "integrity_unverifiable",
    retryable: "no",
    status: "unavailable",
    actions: ["preserve_evidence", "diagnose_run"],
  },
  task_list_failed: {
    category: "integrity_unverifiable",
    retryable: "no",
    status: "unavailable",
    actions: ["preserve_evidence"],
  },
  task_not_found: {
    category: "not_found",
    retryable: "after_change",
    status: "not_found",
    actions: ["list_tasks"],
  },
  task_read_failed: {
    category: "integrity_unverifiable",
    retryable: "no",
    status: "unavailable",
    actions: ["preserve_evidence"],
  },
  world_attempt_not_found: {
    category: "not_found",
    retryable: "after_change",
    status: "not_found",
    actions: ["start_new_attempt"],
  },
  world_attempt_read_failed: {
    category: "integrity_unverifiable",
    retryable: "no",
    status: "unavailable",
    actions: ["preserve_evidence"],
  },
  WORLD_CHECK_INCOMPLETE: {
    category: "integrity_unverifiable",
    retryable: "after_wait",
    retry_after_ms: 1_000,
    status: "unavailable",
    actions: ["get_world_check", "preserve_evidence"],
  },
  world_observation_read_failed: {
    category: "integrity_unverifiable",
    retryable: "no",
    status: "unavailable",
    actions: ["preserve_evidence"],
  },
} as const satisfies Record<string, AgentErrorTraits>
export type AgentErrorCode = keyof typeof AGENT_ERRORS

/** The errors any call can end in: its input, its result's integrity or size, a busy server. */
const CALL_ERRORS = [
  "MCP_INPUT_INVALID",
  "MCP_RESULT_INVALID",
  "MCP_RESULT_TOO_LARGE",
  "MCP_SERVER_BUSY",
] as const satisfies readonly AgentErrorCode[]

/** The errors each operation can end in, which its outputSchema names. */
const OPERATION_ERRORS = {
  "plan.evaluate": [
    ...CALL_ERRORS,
    ...PI_INSTALLATION_CODES,
    "COMMAND_FAILED",
    "COMMAND_INPUT_INVALID",
    "EVALUATION_BUDGET_EXCEEDED",
    "EVALUATION_CANCELLED",
    "EVALUATION_EVIDENCE_UNVERIFIABLE",
    "EVALUATION_INFRASTRUCTURE_UNAVAILABLE",
    "EVALUATION_RECOVERY_REQUIRED",
    "EVALUATION_RUN_PROGRAM_CHANGED",
    "EVALUATION_TIME_LIMIT",
    "ISOLATED_EXECUTION_UNAVAILABLE",
    "LOCAL_RUN_IDENTITY_CONFLICT",
    "MCP_EVALUATION_FAILED",
    "MCP_EVALUATION_IN_PROGRESS",
    "NATIVE_PI_PROFILE_IDENTITY_MISMATCH",
    "PROJECT_UNTRUSTED",
    "VERSION_NOT_READ",
    "VERSION_ONLY_FOR_THE_GATE",
  ],
  "plan.validate": [
    ...COMPARISON_LOCK_INPUT_CODES,
    ...CALL_ERRORS,
    ...PI_INSTALLATION_CODES,
    "VERSION_NOT_READ",
    "VERSION_ONLY_FOR_THE_GATE",
  ],
  "project.inspect": CALL_ERRORS,
  "run.get": [...CALL_ERRORS, "VERSION_NOT_READ", "run_not_found", "run_read_failed"],
  "run.list": CALL_ERRORS,
  "run.state": [...CALL_ERRORS, "VERSION_NOT_READ", "run_not_found"],
  "task.list": [...CALL_ERRORS, "task_list_failed"],
  "task.result": [...CALL_ERRORS, "task_not_found", "task_read_failed"],
  "world.check": [
    ...CALL_ERRORS,
    "world_attempt_not_found",
    "world_attempt_read_failed",
    "WORLD_CHECK_INCOMPLETE",
    "world_observation_read_failed",
  ],
  "external.list": CALL_ERRORS,
  "external.get": [...CALL_ERRORS, "external_import_not_found"],
} as const satisfies Record<AgentOperation, readonly AgentErrorCode[]>

// One JSON value schema for every field that holds one: Zod writes a `$defs` entry for each
// z.json() call, so a second call would put a second copy of the same definition in every
// outputSchema.
const JsonValueSchema = z.json()

const ViaSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("mcp_tool"),
      tool: AgentToolNameSchema,
      arguments: z.record(z.string(), JsonValueSchema),
      available: z.boolean(),
    })
    .strict(),
  // An argument vector to start as it is, in `cwd` when given (the project an application command
  // reads from its working directory); never a shell string.
  z
    .object({
      kind: z.literal("cli"),
      argv: z.array(z.string().min(1).max(4_096)).min(2).max(32),
      cwd: z.string().min(1).max(4_096).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("none"),
      reason: z.enum(["caller_input_required", "human_judgment", "no_command_in_this_build"]),
    })
    .strict(),
])

const NextActionSchema = z
  .object({
    action: AgentActionNameSchema,
    by: z.enum(["agent", "operator", "person"]),
    via: z.array(ViaSchema).min(1).max(2),
    requires_user_decision: z.boolean(),
    effects: AgentEffectSchema,
    irreversible: z.boolean(),
  })
  .strict()
  .superRefine((next, context) => {
    const traits: AgentActionTraits = AGENT_ACTIONS[next.action]
    if (
      next.by !== traits.by ||
      next.effects !== traits.effects ||
      next.irreversible !== traits.irreversible ||
      next.requires_user_decision !== agentActionNeedsDecision(traits)
    )
      context.addIssue({ code: "custom", message: "next action traits differ from the registry" })
    // R5: a tool this process does not register is followed at once by its CLI command.
    for (const [index, via] of next.via.entries())
      if (via.kind === "mcp_tool" && !via.available && next.via[index + 1]?.kind !== "cli")
        context.addIssue({
          code: "custom",
          message: "an unavailable tool needs a CLI command next",
        })
  })
export type AgentNextAction = z.infer<typeof NextActionSchema>

const SortedUnique = <T extends z.ZodType<string>>(item: T, max: number) =>
  z
    .array(item)
    .max(max)
    .refine(
      (values) => values.every((value, index) => index === 0 || (values[index - 1] ?? "") < value),
      "values must be sorted and unique",
    )

/** A verdict of one of `kinds`: its value, authority and reason codes from their vocabularies. */
function verdictSchema(kinds: readonly AgentVerdictKind[]) {
  const all = <K extends "values" | "authorities" | "reasons">(key: K) =>
    z.enum(
      [...new Set(kinds.flatMap((kind) => VERDICTS[kind][key]))].sort() as [string, ...string[]],
    )
  return z
    .object({
      kind: z.enum(kinds as [AgentVerdictKind, ...AgentVerdictKind[]]),
      value: all("values"),
      authority: all("authorities"),
      reason_codes: SortedUnique(all("reasons"), 16),
    })
    .strict()
}

/** An error of one of `codes`, with the categories and retry rules those codes have. */
function errorSchema(codes: readonly AgentErrorCode[]) {
  const traits = codes.map((code): AgentErrorTraits => AGENT_ERRORS[code])
  const sorted = <T extends string>(values: readonly T[]) =>
    [...new Set(values)].sort() as unknown as [T, ...T[]]
  return z
    .object({
      code: z.enum(sorted(codes)),
      category: z.enum(sorted(traits.map((trait) => trait.category))),
      retryable: z.enum(sorted(traits.map((trait) => trait.retryable))),
      ...(traits.some((trait) => trait.retry_after_ms !== undefined)
        ? { retry_after_ms: z.number().int().min(1).max(3_600_000).optional() }
        : {}),
    })
    .strict()
}

const AgentResultObject = z
  .object({
    schema: z.literal("goppi.agent_result.v1"),
    operation: AgentOperationSchema,
    status: AgentStatusSchema,
    verdict: verdictSchema(Object.keys(VERDICTS) as AgentVerdictKind[]).nullable(),
    evidence: z
      .array(
        z
          .object({
            kind: z.literal("project_file"),
            ref: z.string().min(1).max(512),
            check: z.literal("not_checked"),
          })
          .strict(),
      )
      .max(32),
    limits: z
      .object({
        // outputSchema constants: tools/list alone shows that no result authorizes a merge (§3.2).
        merge_authorized: z.literal(false),
        human_review: z.literal("required"),
        codes: SortedUnique(AgentLimitCodeSchema, 32),
      })
      .strict(),
    next_actions: z.array(NextActionSchema).max(5),
    sealed_refs: z
      .array(
        z
          .object({
            // A paged subject names the sealed whole result it is a page of as `paged_result`.
            role: z.enum([
              "docker_request",
              "mount_check",
              "paged_result",
              "plan",
              "process_receipt",
              "run",
              "subject",
              "world_observation",
            ]),
            schema: z.string().min(1).max(128).optional(),
            digest: Digest,
          })
          .strict(),
      )
      .max(16),
    error: errorSchema(Object.keys(AGENT_ERRORS) as AgentErrorCode[]).optional(),
    summary: z.string().min(1).max(400),
    subject: JsonValueSchema.nullable(),
    content_digest: Digest,
  })
  .strict()
export type AgentResult = z.infer<typeof AgentResultObject>
export type AgentResultPayload = Omit<AgentResult, "content_digest">

function refineAgentResult(result: AgentResult, context: z.RefinementCtx): void {
  const fail = (message: string) => context.addIssue({ code: "custom", message })
  const kind = VERDICT_KINDS[result.operation]
  // R3: a list or state result has no verdict; a completed judgment always has one.
  if (kind === null ? result.verdict !== null : result.status === "complete" && !result.verdict)
    fail("verdict presence does not match the operation and status")
  if (result.verdict !== null) {
    const vocabulary: Readonly<Record<"values" | "authorities" | "reasons", readonly string[]>> =
      VERDICTS[result.verdict.kind]
    if (
      result.verdict.kind !== kind ||
      !vocabulary.values.includes(result.verdict.value) ||
      !vocabulary.authorities.includes(result.verdict.authority) ||
      !result.verdict.reason_codes.every((reason) => vocabulary.reasons.includes(reason))
    )
      fail("verdict kind, value, authority or reasons are not the operation's")
  }
  // R7: an error is a failed call with at least one next action, and only an error fails a call.
  if ((result.error !== undefined) !== agentResultIsError(result.status))
    fail("an error and a failed status go together")
  if (result.error !== undefined) {
    const traits: AgentErrorTraits = AGENT_ERRORS[result.error.code]
    const codes: readonly AgentErrorCode[] = OPERATION_ERRORS[result.operation]
    if (
      !codes.includes(result.error.code) ||
      result.error.category !== traits.category ||
      result.error.retryable !== traits.retryable ||
      result.error.retry_after_ms !== traits.retry_after_ms ||
      result.status !== traits.status ||
      result.next_actions.length === 0
    )
      fail(
        "error is not the operation's, its traits differ from the registry or it names no next action",
      )
  }
  if (result.content_digest !== agentResultDigest(result)) fail("agent result digest mismatch")
}

/** The envelope schema; a tool declares it narrowed to its own operation as its outputSchema. */
export const AgentResultSchema = AgentResultObject.superRefine(refineAgentResult)

/**
 * The envelope narrowed to one operation, a tool's outputSchema: a list or state operation's
 * verdict is null, a judgment's verdict takes its kind's values, authorities and reasons, and an
 * error is one the operation can end in.
 */
export function agentResultSchemaFor(operation: AgentOperation) {
  const kind = VERDICT_KINDS[operation]
  return AgentResultObject.extend({
    operation: z.literal(operation),
    verdict: kind === null ? z.null() : verdictSchema([kind]).nullable(),
    error: errorSchema(OPERATION_ERRORS[operation]).optional(),
  }).superRefine(refineAgentResult)
}

/** The verdict kind of an operation, or null for a list or state operation. */
export function agentVerdictKind(operation: AgentOperation): AgentVerdictKind | null {
  return VERDICT_KINDS[operation]
}

/**
 * An agent result as its MCP text block and its CLI `--json-envelope` line: JSON that parses to
 * the same value with every Cc, Cf, Zl and Zp character, which only its strings can hold, written
 * as its \uXXXX escape (R2), so no candidate-chosen name reaches a reader as a control, bidi
 * formatting or a line break.
 */
export function agentResultText(result: AgentResult): string {
  return printableJson(result)
}

export function sealAgentResult(payload: AgentResultPayload): AgentResult {
  return AgentResultSchema.parse({ ...payload, content_digest: agentResultDigest(payload) })
}

function agentResultDigest(input: AgentResultPayload | AgentResult): string {
  const { content_digest: _digest, ...payload } = input as AgentResult
  return calculateLengthPrefixedSha256([AGENT_RESULT_DOMAIN, canonicalJson(payload)])
}
