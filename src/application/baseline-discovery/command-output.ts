import { z } from "zod"
import { DigestSchema } from "../../contracts/common.js"
import { LocalAliasSchema } from "../../contracts/local-alias.js"
import { PrivateDataAccessSchema } from "../../contracts/private-data-access.js"
import { CutAnswerCountsSchema } from "../live-execution/answer-stop.js"
import { UnknownCostBudgetSchema } from "../live-execution/cost-coverage.js"
import {
  type EarlyStopGuidance,
  EarlyStopGuidanceSchema,
  earlyStopGuidance,
} from "../live-execution/early-stop.js"
import { LimitStopsSchema } from "../live-execution/limit-stops.js"
import { PendingBaselineAnswerMetadataListSchema } from "../observations/pending-query.js"
import {
  AnyBaselineDiscoveryResultSchema,
  type BaselineDiscoveryPlanAuthoring,
  BaselineDiscoveryPlanAuthoringV1Schema,
  type BaselineDiscoveryPreparation,
  BaselineDiscoveryPreparationSchema,
  type BaselineDiscoveryResult,
} from "./contracts.js"
import { safeBaselineNextDiscovery } from "./next-discovery.js"
import {
  BaselineRunnerReadingSchema,
  readBaselineCutAnswers,
  readBaselineRunner,
  type StoredBaselineReading,
} from "./runner-reading.js"

export const BaselinePreparationOutputSchema = z
  .object({
    schema: z.literal("goppi.local_command_output.v1"),
    action: z.literal("baseline_prepare"),
    preparation: BaselineDiscoveryPreparationSchema,
    model_contacted: z.literal(false),
    authorization_created: z.literal(false),
    next_command: z.string().min(1),
    plan_execution_limits:
      BaselineDiscoveryPlanAuthoringV1Schema.unwrap().shape.rollout_budget.optional(),
    shorter_plan_time_limit: z
      .object({
        workload_timeout_ms: z.number().int().positive(),
        cases: z.number().int().positive(),
        max_case_timeout_ms: z.number().int().positive(),
      })
      .strict()
      .optional(),
    authorization_template: z
      .object({
        schema: z.literal("goppi.baseline_execution_grant.v1"),
        authorization_id: z.literal("<unique-authorization-id>"),
        run_alias: LocalAliasSchema,
        input_binding_digest: DigestSchema,
        authorized_by: z.literal("<reviewer-id>"),
        authorized_at: z.literal("<ISO-8601>"),
        expires_at: z.literal("<ISO-8601>"),
        max_fresh_runner_attempts: z.number().int().positive(),
        max_reported_cost_usd: z.literal("<number-at-or-below-plan-limit>"),
        reported_cost_is_not_provider_billing_cap: z.literal(true),
      })
      .strict(),
  })
  .passthrough()
  .superRefine((value, context) => {
    const template = value.authorization_template,
      preparation = value.preparation
    if (
      template.run_alias !== preparation.alias ||
      template.input_binding_digest !== preparation.input_binding_digest ||
      template.max_fresh_runner_attempts !== preparation.approved.explore_case_ids.length ||
      (value.plan_execution_limits !== undefined &&
        template.max_fresh_runner_attempts > value.plan_execution_limits.max_fresh_runner_attempts)
    )
      context.addIssue({ code: "custom", message: "grant template does not match preparation" })
  })

export const BaselineExecutionOutputSchema = z
  .object({
    schema: z.literal("goppi.local_command_output.v1"),
    action: z.literal("baseline_execute"),
    result: AnyBaselineDiscoveryResultSchema,
    runner_reading: BaselineRunnerReadingSchema.optional(),
    limit_stops: LimitStopsSchema.optional(),
    cut_answers: CutAnswerCountsSchema.optional(),
    unknown_cost_budget: UnknownCostBudgetSchema.optional(),
    private_data_access: PrivateDataAccessSchema.optional(),
    next_discovery: z.unknown().optional(),
    stop: EarlyStopGuidanceSchema.optional(),
  })
  .passthrough()

export const BaselineInspectionOutputSchema = z
  .object({
    schema: z.literal("goppi.baseline_discovery_view.v1"),
    alias: LocalAliasSchema,
    run_id: DigestSchema,
    state: z.enum(["prepared", "dispatch_recorded_activity_unknown", "complete", "partial"]),
    model_contacted_by_inspection: z.literal(false),
    fresh_attempts_started_by_inspection: z.literal(0),
    resume_possible: z.literal(false),
    confirmation_case_access: z.literal(false),
    paired_effect_available: z.literal(false),
    result: AnyBaselineDiscoveryResultSchema.optional(),
    runner_reading: BaselineRunnerReadingSchema.optional(),
    limit_stops: LimitStopsSchema.optional(),
    cut_answers: CutAnswerCountsSchema.optional(),
    unknown_cost_budget: UnknownCostBudgetSchema.optional(),
    private_data_access: PrivateDataAccessSchema.optional(),
    next_discovery: z.unknown().optional(),
    stop: EarlyStopGuidanceSchema.optional(),
    pending_answers: PendingBaselineAnswerMetadataListSchema.optional(),
  })
  .passthrough()
  .superRefine((view, context) => {
    const completed = view.state === "complete" || view.state === "partial"
    if (
      completed !== (view.result !== undefined) ||
      (view.result !== undefined &&
        (view.result.alias !== view.alias ||
          view.result.run_id !== view.run_id ||
          view.result.status !== view.state))
    )
      context.addIssue({ code: "custom", message: "inspection and result differ" })
  })

export type BaselineInspectionOutput = Readonly<z.infer<typeof BaselineInspectionOutputSchema>>

/** Each baseline of each version of Goppi runs natively. */
const BASELINE_PRIVATE_DATA_ACCESS = "possible"

export function baselineVerifierControlNextCommand(alias: string): string {
  return `Create and review a private verifier-control worksheet, then run goppi baseline check-verifier --run ${alias} --spec '<private-controls.json>'`
}

export function createBaselinePrepareOutput(
  preparation: BaselineDiscoveryPreparation,
  plan: BaselineDiscoveryPlanAuthoring,
  caseTimeouts: readonly number[],
) {
  const planTimeout = plan.resources.workload_timeout_ms
  const longer = caseTimeouts.filter((timeout) => timeout > planTimeout)
  return {
    schema: "goppi.local_command_output.v1",
    action: "baseline_prepare",
    preparation,
    plan_execution_limits: plan.rollout_budget,
    ...(longer.length === 0
      ? {}
      : {
          shorter_plan_time_limit: {
            workload_timeout_ms: planTimeout,
            cases: longer.length,
            max_case_timeout_ms: Math.max(...longer),
          },
        }),
    authorization_template: {
      schema: "goppi.baseline_execution_grant.v1",
      authorization_id: "<unique-authorization-id>",
      run_alias: preparation.alias,
      input_binding_digest: preparation.input_binding_digest,
      authorized_by: "<reviewer-id>",
      authorized_at: "<ISO-8601>",
      expires_at: "<ISO-8601>",
      max_fresh_runner_attempts: preparation.approved.explore_case_ids.length,
      max_reported_cost_usd: "<number-at-or-below-plan-limit>",
      reported_cost_is_not_provider_billing_cap: true,
    },
    model_contacted: false,
    authorization_created: false,
    next_command: baselineVerifierControlNextCommand(preparation.alias),
  } as const satisfies z.input<typeof BaselinePreparationOutputSchema>
}

export function createBaselineExecuteOutput(
  result: BaselineDiscoveryResult,
  stored: StoredBaselineReading | undefined,
) {
  return {
    schema: "goppi.local_command_output.v1",
    action: "baseline_execute",
    result,
    // The JSON says the same as the screen when the plan or a receipt could not be read again.
    ...(stored ?? { runner_reading: readBaselineRunner(undefined, result) }),
    cut_answers: readBaselineCutAnswers(result),
    private_data_access: BASELINE_PRIVATE_DATA_ACCESS,
    next_discovery: safeBaselineNextDiscovery(result),
    ...baselineStopGuidance(result),
  } as const satisfies z.input<typeof BaselineExecutionOutputSchema>
}

/** Before the dispatch is recorded, no evaluated program ran, so the view has no value. */
export function createBaselineInspectOutput(view: BaselineInspectionOutput) {
  if (view.state === "prepared") return view
  return {
    ...view,
    private_data_access: BASELINE_PRIVATE_DATA_ACCESS,
    ...(view.result === undefined
      ? {}
      : {
          next_discovery: safeBaselineNextDiscovery(view.result),
          ...baselineStopGuidance(view.result),
        }),
  }
}

/**
 * Why a stopped run stopped and what a person can do, read from the cause the result stores.
 * Absent for a complete run and for a result sealed before the cause was stored.
 */
export function baselineStopGuidance(
  result: BaselineDiscoveryResult,
): Readonly<{ stop?: EarlyStopGuidance }> {
  if (result.stop === undefined) return {}
  const { cause, grading_ended_by: endedBy } = result.stop
  return {
    stop: {
      ...earlyStopGuidance(cause),
      ...(endedBy === undefined ? {} : { grading_ended_by: endedBy }),
    },
  }
}

/**
 * The state of the run whose rows an export carries. The exchange files name only the state of the
 * export itself, so the command result says beside them whether the run was complete.
 */
export const BaselineExportedRunSchema = z
  .object({
    status: z.enum(["complete", "partial"]),
    terminal_reason: z.enum(["completed", "budget", "partial"]),
    planned_cases: z.number().int().positive(),
    observed_cases: z.number().int().nonnegative(),
    missing: z.number().int().nonnegative(),
    stop: EarlyStopGuidanceSchema.optional(),
  })
  .strict()
  .readonly()
export type BaselineExportedRun = z.infer<typeof BaselineExportedRunSchema>

export function baselineExportedRun(result: BaselineDiscoveryResult): BaselineExportedRun {
  return {
    status: result.status,
    terminal_reason: result.terminal_reason,
    planned_cases: result.planned_cases,
    observed_cases: result.observed_cases,
    missing: result.missing,
    ...baselineStopGuidance(result),
  }
}

/** Said wherever the counts or the rows of a run that did not observe every planned case are shown. */
export const PARTIAL_ROWS_NOTE =
  "Do not assume that the missing cases are missing by chance: do not compute a rate from the observed rows, and do not compare them with a complete run."
