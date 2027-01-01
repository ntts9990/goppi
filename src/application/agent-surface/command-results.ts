import type { z } from "zod"

import { isPiInstallationCode } from "../../runtime/pi-installation.js"
import {
  type AgentErrorCode,
  type AgentLimitCode,
  type AgentNextAction,
  type AgentResult,
  agentVerdictReasons,
  isComparisonInputError,
} from "../agent-result.js"
import {
  type ApplicationCommandResult,
  ApplicationCommandResultSchema,
  sealApplicationCommandResult,
} from "../command-contracts.js"
import { refuseUnreadableLocalRunView, renderApplicationCommand } from "../command-presentation.js"
import { ExecutionStateSchema } from "../execution-state.js"
import { type LocalFailureFamily, localFailureFamily } from "../live-execution/failure-family.js"
import { resolveLocalPlanReference } from "../live-execution/references.js"
import {
  ExistingLocalRunViewSchema,
  GetRunResultDataUnionSchema,
  InspectProjectResultDataSchema,
  type ReadQueryInput,
  RunListResultDataSchema,
  type UsabilityNextActionSchema,
  ValidatePlanResultDataSchema,
} from "../usability-contracts.js"
import {
  type AgentSurfaceProfile,
  agentError,
  agentNextAction,
  agentResult,
  type JsonValue,
} from "./envelope.js"

type UsabilityNextAction = z.infer<typeof UsabilityNextActionSchema>
/** The read queries an agent tool or its CLI command asks; diagnose has neither. */
export type AgentReadQuery = Exclude<ReadQueryInput, Readonly<{ action: "diagnose_run" }>>
type PlanBackend = "native" | "docker"

/**
 * A refused evaluation's error for each failure family; any other failure is COMMAND_FAILED. A run
 * alias another goppi process holds is the same refusal this server gives a second call for an
 * alias it is evaluating itself, so both read as MCP_EVALUATION_IN_PROGRESS.
 */
const FAMILY_ERRORS = {
  budget: "EVALUATION_BUDGET_EXCEEDED",
  cancelled: "EVALUATION_CANCELLED",
  in_progress: "MCP_EVALUATION_IN_PROGRESS",
  infrastructure: "EVALUATION_INFRASTRUCTURE_UNAVAILABLE",
  integrity: "EVALUATION_EVIDENCE_UNVERIFIABLE",
  time_limit: "EVALUATION_TIME_LIMIT",
} as const satisfies Record<LocalFailureFamily, AgentErrorCode>

/**
 * The envelope of one sealed application read result: the project inspection, a plan check, the
 * run list, one run or its execution state. The command result is the subject, byte for byte as
 * `--json` prints it, and the summary is the first line `--human` prints for it. A plan check
 * that names an evaluation takes the plan's backend for its command line.
 */
export function readQueryEnvelope(
  query: AgentReadQuery,
  input: ApplicationCommandResult,
  profile: AgentSurfaceProfile,
  planBackend?: PlanBackend,
): AgentResult {
  const result = ApplicationCommandResultSchema.parse(input)
  switch (query.action) {
    case "inspect_project":
      return inspection(result, profile)
    case "validate_plan":
      return planValidation(result, profile, planBackend)
    case "list_runs":
      return runList(result, profile)
    case "get_run":
      return run(query.run_alias, result, profile)
    case "get_execution_state":
      return executionState(query.run_alias, result, profile)
  }
}

/**
 * The backend of the plan a plan check found valid and names next, from the plan's reference
 * owner, or undefined when the check names no evaluation.
 */
export async function validatedPlanBackend(
  projectRoot: string,
  input: ApplicationCommandResult,
): Promise<PlanBackend | undefined> {
  if (input.status !== "success") return undefined
  const data = ValidatePlanResultDataSchema.parse(input.data)
  if (!data.next_actions.some((next) => next.action === "evaluate")) return undefined
  return (
    await resolveLocalPlanReference(projectRoot, data.resolved_plan_digest ?? data.requested_plan)
  ).backend
}

/** The startup gate decides whether the evaluation tool exists; the read itself cannot know it. */
export function withEvaluationAvailability(
  result: ApplicationCommandResult,
  evaluationAvailable: boolean,
): ApplicationCommandResult {
  const data = InspectProjectResultDataSchema.parse(result.data)
  const { content_digest: _digest, ...payload } = result
  return sealApplicationCommandResult({
    ...payload,
    data: {
      ...data,
      capabilities: { ...data.capabilities, evaluation_available: evaluationAvailable },
    },
  })
}

/**
 * The envelope of one evaluation: the run's classification once the cycle completed, or the
 * command's refusal as the registry error of its failure family, with the command result whole
 * as the subject and its failure code in the summary. A refused evaluation may have reserved the
 * alias and charged budget, so the limits keep both unknown.
 */
export function planEvaluationEnvelope(
  call: Readonly<{
    plan: string
    run_alias: string
    for_self_improvement_gate?: boolean | undefined
  }>,
  input: ApplicationCommandResult,
  profile: AgentSurfaceProfile,
): AgentResult {
  const parsed = ApplicationCommandResultSchema.parse(input)
  const result = refuseUnreadableLocalRunView(parsed) ?? parsed
  const subject = result as unknown as JsonValue
  const summary = commandSummary(result)
  if (result.status !== "success")
    return agentError("plan.evaluate", evaluationErrorCode(result), profile, {
      summary,
      args: { plan: call.plan, run_alias: call.run_alias },
      call: {
        action: "evaluate",
        arguments: {
          plan: call.plan,
          run_alias: call.run_alias,
          ...(call.for_self_improvement_gate === true ? { for_self_improvement_gate: true } : {}),
        },
      },
      subject,
      sealed_refs: [subjectRef(result)],
      limits: ["activity_unknown", "billing_settlement_unknown"],
    })
  const view = ExistingLocalRunViewSchema.parse(result.data)
  return agentResult({
    operation: "plan.evaluate",
    status: "complete",
    verdict: {
      kind: "run_classification",
      value: view.classification,
      authority: "local_run_recorded",
      reason_codes: [],
    },
    next_actions: [agentNextAction("get_run", profile, { run_alias: view.run_alias })],
    sealed_refs: [subjectRef(result), { role: "run", digest: view.run_id }],
    summary,
    subject,
  })
}

function inspection(result: ApplicationCommandResult, profile: AgentSurfaceProfile): AgentResult {
  const data = InspectProjectResultDataSchema.parse(result.data)
  return agentResult({
    operation: "project.inspect",
    status: "complete",
    evidence: evidence(data.evidence_refs),
    limits: data.execution_readiness === "unknown" ? ["execution_readiness_unknown"] : [],
    next_actions: usabilityActions(data.next_actions, profile),
    sealed_refs: [subjectRef(result)],
    summary: commandSummary(result),
    subject: result as unknown as JsonValue,
  })
}

function planValidation(
  result: ApplicationCommandResult,
  profile: AgentSurfaceProfile,
  backend: PlanBackend | undefined,
): AgentResult {
  if (result.status !== "success") {
    const versionCode = documentVersionErrorCode(result)
    const code = (result.data as Record<string, unknown>)?.["failure_code"]
    const refusal = isComparisonInputError(code) ? code : versionCode
    if (refusal !== undefined)
      return agentError("plan.validate", refusal, profile, {
        summary: commandSummary(result),
        subject: result as unknown as JsonValue,
        sealed_refs: [subjectRef(result)],
      })
  }
  const data = ValidatePlanResultDataSchema.parse(result.data)
  const piCode = data.reason_codes.find(isPiInstallationCode)
  if (piCode !== undefined)
    return agentError("plan.validate", piCode, profile, {
      summary: commandSummary(result),
      call: { action: "validate_plan", arguments: { plan: data.requested_plan } },
      subject: result as unknown as JsonValue,
      sealed_refs: planRefs(result, data.resolved_plan_digest),
    })
  return agentResult({
    operation: "plan.validate",
    status: "complete",
    verdict: {
      kind: "plan_validity",
      value: data.valid ? "valid" : "invalid",
      authority: "local_checks_only",
      reason_codes: [...data.reason_codes],
    },
    evidence: evidence(data.evidence_refs),
    limits: data.execution_readiness === "unknown" ? ["execution_readiness_unknown"] : [],
    next_actions: usabilityActions(data.next_actions, profile, backend),
    sealed_refs: planRefs(result, data.resolved_plan_digest),
    summary: commandSummary(result),
    subject: result as unknown as JsonValue,
  })
}

function runList(result: ApplicationCommandResult, profile: AgentSurfaceProfile): AgentResult {
  const data = RunListResultDataSchema.parse(result.data)
  return agentResult({
    operation: "run.list",
    status: "complete",
    evidence: evidence(data.evidence_refs),
    limits: [
      ...(data.items.length > 0 ? (["activity_unknown"] as const) : []),
      ...(data.assessment_status === "complete" ? [] : (["inventory_incomplete"] as const)),
      ...syntheticLimit(data.next_actions),
    ],
    next_actions: usabilityActions(data.next_actions, profile),
    sealed_refs: [subjectRef(result)],
    summary: commandSummary(result),
    subject: result as unknown as JsonValue,
  })
}

/**
 * One stored run. A missing run is not found, and a record that cannot be read or verified is
 * unavailable, as a task's or an attempt's is: neither has a verdict. A completed run's verdict is
 * its authenticated classification and a reserved run's is unfinished, with the read's reason
 * codes that explain it; a code that only says how the record is stored is no reason.
 */
function run(
  runAlias: string,
  result: ApplicationCommandResult,
  profile: AgentSurfaceProfile,
): AgentResult {
  const subject = result as unknown as JsonValue
  const summary = commandSummary(result)
  // The run is stored, but this version cannot read the run or the view of it.
  if (result.status !== "success")
    return agentError("run.get", documentVersionErrorCode(result) ?? "run_read_failed", profile, {
      summary,
      args: { run_alias: runAlias },
      subject,
      sealed_refs: [subjectRef(result)],
    })
  const data = GetRunResultDataUnionSchema.parse(result.data)
  if (data.storage_state === "missing" || data.storage_state === "invalid")
    return agentError(
      "run.get",
      data.storage_state === "missing" ? "run_not_found" : "run_read_failed",
      profile,
      { summary, args: { run_alias: runAlias }, subject, sealed_refs: [subjectRef(result)] },
    )
  const view = data.view
  const limits: AgentLimitCode[] = ["activity_unknown"]
  if (data.evidence_refs.length > 0) limits.push("evidence_refs_not_proof")
  if (view !== undefined) limits.push("local_authentication_not_portable")
  const runId = view?.run_id ?? data.reservation?.run_id
  const reasons = agentVerdictReasons("run_classification")
  return agentResult({
    operation: "run.get",
    status: "complete",
    verdict: {
      kind: "run_classification",
      value: view?.classification ?? "unfinished",
      authority: view === undefined ? "not_established" : "local_result_authenticated",
      reason_codes: data.reason_codes.filter((code) => reasons.includes(code)),
    },
    evidence: evidence(data.evidence_refs),
    limits,
    // A run without a verified result and without a resume action is checked for charges first,
    // before any action it names, such as a new alias for a run that cannot resume.
    next_actions:
      view !== undefined || data.next_actions.some((next) => next.action === "evaluate")
        ? usabilityActions(data.next_actions, profile, data.reservation?.backend)
        : [
            agentNextAction("get_execution_state", profile, { run_alias: runAlias }),
            ...usabilityActions(data.next_actions, profile, data.reservation?.backend),
          ],
    sealed_refs: [
      subjectRef(result),
      ...(runId === undefined ? [] : [{ role: "run" as const, digest: runId }]),
      ...(data.reservation === undefined
        ? []
        : [{ role: "plan" as const, digest: data.reservation.plan_digest }]),
    ],
    summary: data.remediation ?? summary,
    subject,
  })
}

function executionState(
  runAlias: string,
  result: ApplicationCommandResult,
  profile: AgentSurfaceProfile,
): AgentResult {
  const subject = result as unknown as JsonValue
  const summary = commandSummary(result)
  if (result.status !== "success") {
    const versionCode = documentVersionErrorCode(result)
    if (versionCode !== undefined)
      return agentError("run.state", versionCode, profile, {
        summary,
        subject,
        sealed_refs: [subjectRef(result)],
      })
  }
  const data = ExecutionStateSchema.parse(result.data)
  if (data.result_record === "unavailable")
    return agentError("run.state", "run_not_found", profile, {
      summary,
      subject,
      sealed_refs: [subjectRef(result)],
    })
  return agentResult({
    operation: "run.state",
    status: "complete",
    limits: [
      "activity_unknown",
      "billing_settlement_unknown",
      "cleanup_unknown",
      "deployment_not_observed",
    ],
    next_actions: [agentNextAction("get_run", profile, { run_alias: runAlias })],
    sealed_refs: [subjectRef(result)],
    summary,
    subject,
  })
}

/** The run read model's next actions in the registry's words, with the plan's backend flag. */
function usabilityActions(
  actions: readonly UsabilityNextAction[],
  profile: AgentSurfaceProfile,
  backend?: PlanBackend,
): AgentNextAction[] {
  // Arguments that only steer a person, such as the field to edit, are not a tool's arguments.
  return actions.map((next) =>
    next.action === "evaluate"
      ? agentNextAction(
          "evaluate",
          profile,
          next.arguments.for_self_improvement_gate === false
            ? { plan: next.arguments.plan, run_alias: next.arguments.run_alias }
            : { ...next.arguments, for_self_improvement_gate: true },
          {
            command: { plan_flag: backend === "native" ? "--plan" : "--docker-plan" },
          },
        )
      : next.action === "get_run" || next.action === "list_runs" || next.action === "validate_plan"
        ? agentNextAction(next.action, profile, next.arguments)
        : agentNextAction(next.action, profile),
  )
}

function syntheticLimit(actions: readonly UsabilityNextAction[]): AgentLimitCode[] {
  return actions.some((next) => next.action === "try") ? ["synthetic_example_not_evaluation"] : []
}

function evidence(refs: readonly string[]): AgentResult["evidence"] {
  return refs.map((ref) => ({ kind: "project_file", ref, check: "not_checked" }))
}

function subjectRef(result: ApplicationCommandResult): AgentResult["sealed_refs"][number] {
  return { role: "subject", schema: result.schema, digest: result.content_digest }
}

function planRefs(
  result: ApplicationCommandResult,
  digest: string | undefined,
): AgentResult["sealed_refs"] {
  return [subjectRef(result), ...(digest === undefined ? [] : [{ role: "plan" as const, digest }])]
}

/** The first line `--human` prints for this result: the one headline both hosts show. */
function commandSummary(result: ApplicationCommandResult): string {
  return renderApplicationCommand(result).split("\n", 1)[0] ?? ""
}

/**
 * A refused evaluation's registry error: the row of a run its current fixed programs cannot
 * resume, the code of a run alias with another identity, of a Pi that Goppi cannot use or of a
 * plan for another Pi identity, its command code where the registry has one, the row of its failure
 * family, or COMMAND_FAILED for a precondition a change can meet.
 */
function documentVersionErrorCode(result: ApplicationCommandResult) {
  const data = result.data as Readonly<Record<string, unknown>> | null
  const code = data?.["failure_code"]
  return code === "VERSION_NOT_READ" || code === "VERSION_ONLY_FOR_THE_GATE" ? code : undefined
}

function evaluationErrorCode(result: ApplicationCommandResult): AgentErrorCode {
  const data = result.data as Readonly<Record<string, unknown>> | null
  const failure = data?.["failure_code"] ?? data?.["storage_code"]
  const versionCode = documentVersionErrorCode(result)
  if (versionCode) return versionCode
  if (failure === "LOCAL_RUN_FIXED_PROGRAM_CHANGED") return "EVALUATION_RUN_PROGRAM_CHANGED"
  if (failure === "EXECUTION_RECOVERY_REQUIRED") return "EVALUATION_RECOVERY_REQUIRED"
  if (
    failure === "LOCAL_RUN_IDENTITY_CONFLICT" ||
    failure === "NATIVE_PI_PROFILE_IDENTITY_MISMATCH"
  )
    return failure
  if (typeof failure === "string" && isPiInstallationCode(failure)) return failure
  if (
    result.code === "COMMAND_INPUT_INVALID" ||
    result.code === "ISOLATED_EXECUTION_UNAVAILABLE" ||
    result.code === "PROJECT_UNTRUSTED"
  )
    return result.code
  const family = typeof failure === "string" ? localFailureFamily(failure) : null
  return family === null ? "COMMAND_FAILED" : FAMILY_ERRORS[family]
}
