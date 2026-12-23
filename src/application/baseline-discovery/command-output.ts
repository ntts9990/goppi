import { z } from "zod"
import { DigestSchema } from "../../contracts/common.js"
import { LocalAliasSchema } from "../../contracts/local-alias.js"
import { CutAnswerCountsSchema } from "../live-execution/answer-stop.js"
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
    next_discovery: z.unknown().optional(),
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
    next_discovery: z.unknown().optional(),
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
    ...stored,
    cut_answers: readBaselineCutAnswers(result),
    next_discovery: safeBaselineNextDiscovery(result),
  } as const satisfies z.input<typeof BaselineExecutionOutputSchema>
}

export function createBaselineInspectOutput(view: BaselineInspectionOutput) {
  return view.result === undefined
    ? view
    : { ...view, next_discovery: safeBaselineNextDiscovery(view.result) }
}
