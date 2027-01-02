import { z } from "zod"

import { DigestSchema, HarnessManifestSchema } from "../../contracts/common.js"
import { LocalAliasSchema } from "../../contracts/local-alias.js"
import { PiCostSourceSchema } from "../../contracts/pi-declared-model.js"
import { ProviderCredentialEnvNameSchema } from "../../contracts/pi-provider.js"
import { ProviderErrorCountsSchema } from "../../contracts/provider-error.js"
import {
  BaselineResponseModelSchema,
  BaselineSelectedModelSchema,
} from "../../contracts/response-model.js"
import { RunnerReportSchema, usesOneCliVersion } from "../../runner/runner-report.js"
import {
  NativeHarnessSnapshotBindSchema,
  NativeHarnessSnapshotBindV2Schema,
} from "../../runtime/native-contracts.js"
import { CutAnswerCountsSchema } from "../live-execution/answer-stop.js"
import {
  type EarlyStopCause,
  EarlyStopCauseSchema,
  GradingEndSchema,
} from "../live-execution/early-stop.js"
import { ImageDeliveryCountsSchema } from "../live-execution/image-delivery.js"
import {
  ClaudeAccountProfileMaterialSchema,
  ClaudeAccountRunnerSchema,
} from "../live-execution/native-claude-account-contracts.js"
import {
  ClaudePreviewProfileMaterialSchema,
  ClaudePreviewRunnerSchema,
} from "../live-execution/native-claude-preview.js"
import {
  LegacyNativePiRunnerSchema,
  NativeDeterministicRunnerSchema,
  NativePiRunnerSchema,
  NativeResourcesSchema,
  NativeVerifierSchema,
} from "../live-execution/native-plan-profiles.js"
import { SentThinkingLevelSchema } from "../live-execution/pi-declared-model.js"
import { PI_1_8_0_PROFILE_DESCRIPTOR } from "../live-execution/pi-profile-descriptor.js"
import {
  checkNativeAaContent,
  nativeAaDigest,
  sealNativeAa,
  verifyNativeAa,
} from "../local-aa/native-authentication.js"

export const BaselineRetentionProfileSchema = z.enum([
  "verdict_only",
  "audit_private",
  "full_trace_private",
])

/**
 * Observational progress emitted while `executeBaselineDiscovery` runs cases and grades answers.
 * Carries only public case identifiers, counts, and connectivity wait facts — never answers,
 * prompts, credentials, or pass/fail verdicts.
 */
export type BaselineProgressEvent =
  | Readonly<{
      phase: "case_running"
      alias: string
      case_id: string
      index: number
      total: number
    }>
  | Readonly<{
      phase: "grading_started"
      alias: string
      finished_cases: number
      planned_cases: number
      stop_cause?: EarlyStopCause
    }>
  | Readonly<{
      phase: "case_grading"
      alias: string
      case_id: string
      index: number
      total: number
    }>
  | Readonly<{
      phase: "transport_wait"
      alias: string
      run_id: string
      attempt_id: string
      outcome: "waiting" | "connected" | "budget_exhausted"
      probes: number
      waited_seconds: number
      budget_seconds: number
    }>

const budgetSchema = z
  .object({
    max_fresh_runner_attempts: z.number().int().min(1).max(400),
    max_reported_cost_usd: z.number().finite().nonnegative(),
    reported_cost_is_not_provider_billing_cap: z.literal(true),
  })
  .strict()
  .readonly()

export const BaselineDiscoveryPlanAuthoringV1Schema = z
  .object({
    schema: z.literal("goppi.baseline_discovery_plan_authoring.v1"),
    plan_id: LocalAliasSchema,
    approved_draft: z.string().min(1),
    backend: z.literal("native"),
    runner: z
      .discriminatedUnion("profile", [NativeDeterministicRunnerSchema, LegacyNativePiRunnerSchema])
      .readonly(),
    verifier: NativeVerifierSchema,
    resources: NativeResourcesSchema,
    rollout_budget: budgetSchema,
    retention_profile: BaselineRetentionProfileSchema.default("audit_private"),
  })
  .strict()
  .readonly()

export const BaselineDiscoveryPlanAuthoringV2Schema = z
  .object({
    schema: z.literal("goppi.baseline_discovery_plan_authoring.v2"),
    plan_id: LocalAliasSchema,
    approved_draft: z.string().min(1),
    backend: z.literal("native"),
    runner: z
      .union([
        LegacyNativePiRunnerSchema,
        NativePiRunnerSchema,
        ClaudePreviewRunnerSchema,
        ClaudeAccountRunnerSchema,
      ])
      .readonly(),
    verifier: NativeVerifierSchema,
    resources: NativeResourcesSchema,
    rollout_budget: budgetSchema,
    retention_profile: BaselineRetentionProfileSchema.default("audit_private"),
  })
  .strict()
  .readonly()

export const BaselineDiscoveryPlanAuthoringSchema = z
  .union([BaselineDiscoveryPlanAuthoringV1Schema, BaselineDiscoveryPlanAuthoringV2Schema])
  .readonly()

export type BaselineDiscoveryPlanAuthoring = z.infer<typeof BaselineDiscoveryPlanAuthoringSchema>

const planPayloadV1Schema = BaselineDiscoveryPlanAuthoringV1Schema.unwrap()
  .extend({
    schema: z.literal("goppi.baseline_discovery_plan.v1"),
    approved_draft: DigestSchema,
    authoring_reference: z.string().min(1),
    authoring_digest: DigestSchema,
  })
  .strict()
  .readonly()

export const BaselineDiscoveryPlanV1Schema = planPayloadV1Schema
  .unwrap()
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) => checkNativeAaContent(value, "baseline-discovery-plan", context))

const planPayloadV2Schema = BaselineDiscoveryPlanAuthoringV2Schema.unwrap()
  .extend({
    schema: z.literal("goppi.baseline_discovery_plan.v2"),
    approved_draft: DigestSchema,
    authoring_reference: z.string().min(1),
    authoring_digest: DigestSchema,
  })
  .strict()
  .readonly()

export const BaselineDiscoveryPlanV2Schema = planPayloadV2Schema
  .unwrap()
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) =>
    checkNativeAaContent(value, "baseline-discovery-plan-v2", context),
  )

export const BaselineDiscoveryPlanSchema = z
  .union([BaselineDiscoveryPlanV1Schema, BaselineDiscoveryPlanV2Schema])
  .readonly()

export type BaselineDiscoveryPlan = z.infer<typeof BaselineDiscoveryPlanSchema>

const profileFields = {
  executable: z
    .object({ path: z.string().min(1), content_digest: DigestSchema })
    .strict()
    .readonly(),
  argv: z.array(z.string()).readonly(),
  environmentNames: z.tuple([ProviderCredentialEnvNameSchema]).readonly(),
  controlFiles: z
    .object({
      models: z.object({ content: z.string(), sha256: DigestSchema }).strict().readonly(),
      settings: z.object({ content: z.string(), sha256: DigestSchema }).strict().readonly(),
    })
    .strict()
    .readonly(),
  base_profile_identity_digest: DigestSchema,
  profile_identity_digest: DigestSchema,
}

const legacyProfileSchema = z
  .object({
    profile: z.literal("native_pi_0_84_4"),
    version: z.literal("0.84.4"),
    ...profileFields,
  })
  .strict()
  .readonly()

const selectedProfileSchema = z
  .object({
    profile: z.literal("native_pi_1_8_0"),
    version: z.literal("1.8.0"),
    ...profileFields,
  })
  .strict()
  .readonly()

const historicalPi13ProfileSchema = z
  .object({
    profile: z.literal("native_pi_1_3_0"),
    version: z.literal("1.3.0"),
    ...profileFields,
  })
  .strict()
  .readonly()

const harnessSchema = z
  .object({
    reference: NativeHarnessSnapshotBindSchema,
    harness_version: DigestSchema,
    manifest: HarnessManifestSchema,
    files: z
      .array(
        z
          .object({
            path: z.string().min(1),
            digest: DigestSchema,
            bytes: z.number().int().nonnegative(),
          })
          .strict()
          .readonly(),
      )
      .readonly(),
  })
  .strict()
  .readonly()

const harnessV2Schema = harnessSchema
  .unwrap()
  .extend({ reference: NativeHarnessSnapshotBindV2Schema })
  .strict()
  .readonly()

const preparationPayloadV1Schema = z
  .object({
    schema: z.literal("goppi.baseline_discovery_preparation.v1"),
    alias: LocalAliasSchema,
    plan_digest: DigestSchema,
    run_id: DigestSchema,
    input_binding_digest: DigestSchema,
    approved: z
      .object({
        draft_digest: DigestSchema,
        evalset_digest: DigestSchema,
        approval_receipt_digest: DigestSchema,
        assignment_digest: DigestSchema,
        explore_case_ids: z.array(z.string().min(1)).min(1).max(200).readonly(),
      })
      .strict()
      .readonly(),
    project_config_digest: DigestSchema,
    workspace_authority_digest: DigestSchema,
    workspace_namespace: z.string().regex(/^[a-f0-9]{64}$/),
    harness: harnessSchema,
    profiles: z.record(z.string().min(1), legacyProfileSchema).readonly(),
    confirmation_case_access: z.literal(false),
    paired_effect_available: z.literal(false),
    model_contacted: z.literal(false),
  })
  .strict()
  .readonly()

export const BaselineDiscoveryPreparationV1Schema = preparationPayloadV1Schema
  .unwrap()
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) =>
    checkNativeAaContent(value, "baseline-discovery-preparation", context),
  )

const preparationPayloadV2Schema = z
  .object({
    schema: z.literal("goppi.baseline_discovery_preparation.v2"),
    alias: LocalAliasSchema,
    plan_digest: DigestSchema,
    run_id: DigestSchema,
    input_binding_digest: DigestSchema,
    approved: z
      .object({
        draft_digest: DigestSchema,
        evalset_digest: DigestSchema,
        approval_receipt_digest: DigestSchema,
        assignment_digest: DigestSchema,
        explore_case_ids: z.array(z.string().min(1)).min(1).max(200).readonly(),
      })
      .strict()
      .readonly(),
    project_config_digest: DigestSchema,
    workspace_authority_digest: DigestSchema,
    harness: harnessV2Schema,
    runner_material: z.discriminatedUnion("profile", [
      z
        .object({
          profile: z.literal("pi_0_84_4"),
          profiles: z.record(z.string().min(1), legacyProfileSchema).readonly(),
        })
        .strict()
        .readonly(),
      z
        .object({
          profile: z.literal("pi_1_3_0"),
          profiles: z.record(z.string().min(1), historicalPi13ProfileSchema).readonly(),
        })
        .strict()
        .readonly(),
      z
        .object({
          profile: z.literal("pi_1_8_0"),
          profiles: z.record(z.string().min(1), selectedProfileSchema).readonly(),
        })
        .strict()
        .readonly(),
      z
        .object({
          profile: z.literal("claude_code_2_1_283_preview"),
          material: ClaudePreviewProfileMaterialSchema,
        })
        .strict()
        .readonly(),
      z
        .object({
          profile: z.literal("claude_code_2_1_341_native"),
          material: ClaudeAccountProfileMaterialSchema,
        })
        .strict()
        .readonly(),
    ]),
    confirmation_case_access: z.literal(false),
    paired_effect_available: z.literal(false),
    model_contacted: z.literal(false),
  })
  .strict()
  .readonly()

export const BaselineDiscoveryPreparationV2Schema = preparationPayloadV2Schema
  .unwrap()
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) =>
    checkNativeAaContent(value, "baseline-discovery-preparation-v2", context),
  )

export const BaselineDiscoveryPreparationSchema = z
  .union([BaselineDiscoveryPreparationV1Schema, BaselineDiscoveryPreparationV2Schema])
  .readonly()

export type BaselineDiscoveryPreparation = z.infer<typeof BaselineDiscoveryPreparationSchema>

export const BaselineExecutionGrantSchema = z
  .object({
    schema: z.literal("goppi.baseline_execution_grant.v1"),
    authorization_id: LocalAliasSchema,
    run_alias: LocalAliasSchema,
    input_binding_digest: DigestSchema,
    authorized_by: z.string().trim().min(1).max(256),
    authorized_at: z.string().datetime(),
    expires_at: z.string().datetime(),
    max_fresh_runner_attempts: z.number().int().min(1).max(400),
    max_reported_cost_usd: z.number().finite().nonnegative(),
    reported_cost_is_not_provider_billing_cap: z.literal(true),
  })
  .strict()
  .readonly()

export type BaselineExecutionGrant = z.infer<typeof BaselineExecutionGrantSchema>

const consumptionPayloadSchema = z
  .object({
    schema: z.literal("goppi.baseline_execution_grant_consumption.v1"),
    alias: LocalAliasSchema,
    authorization_id: LocalAliasSchema,
    authorization_digest: DigestSchema,
    input_binding_digest: DigestSchema,
    consumed_at: z.string().datetime(),
    status: z.literal("consumed_before_dispatch"),
  })
  .strict()
  .readonly()

export const BaselineGrantConsumptionSchema = consumptionPayloadSchema
  .unwrap()
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) =>
    checkNativeAaContent(value, "baseline-discovery-grant-consumption", context),
  )

export type BaselineGrantConsumption = z.infer<typeof BaselineGrantConsumptionSchema>

/**
 * Why the session loop ended early, and, when the grading of the finished sessions was cut off,
 * by what. Optional and never defaulted, written only by a run that stopped: a result sealed
 * before it existed omits the key and keeps its exact bytes.
 */
const BaselineStopSchema = z
  .object({ cause: EarlyStopCauseSchema, grading_ended_by: GradingEndSchema.optional() })
  .strict()
  .readonly()

const resultPayloadV1Schema = z
  .object({
    schema: z.literal("goppi.baseline_discovery_result.v1"),
    alias: LocalAliasSchema,
    run_id: DigestSchema,
    plan_digest: DigestSchema,
    preparation_digest: DigestSchema,
    grant_consumption_digest: DigestSchema,
    status: z.enum(["complete", "partial"]),
    terminal_reason: z.enum(["completed", "budget", "partial"]),
    planned_cases: z.number().int().positive(),
    observed_cases: z.number().int().nonnegative(),
    observed_true: z.number().int().nonnegative(),
    observed_false: z.number().int().nonnegative(),
    missing: z.number().int().nonnegative(),
    stop: BaselineStopSchema.optional(),
    fresh_runner_attempts_started: z.number().int().nonnegative(),
    pi_reported_cost_usd: z.number().finite().nonnegative(),
    cost_is_lower_bound: z.boolean(),
    baseline_evidence: z.json().optional(),
    observation_refs: z
      .array(
        z
          .object({ observation_id: DigestSchema, manifest_digest: DigestSchema })
          .strict()
          .readonly(),
      )
      .readonly(),
    confirmation_case_access: z.literal(false),
    paired_effect_available: z.literal(false),
  })
  .strict()
  .readonly()

export const BaselineDiscoveryResultV1Schema = resultPayloadV1Schema
  .unwrap()
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    checkNativeAaContent(value, "baseline-discovery-result", context)
    if (
      value.observed_true + value.observed_false !== value.observed_cases ||
      value.observed_cases + value.missing !== value.planned_cases
    )
      context.addIssue({ code: "custom", message: "baseline discovery count mismatch" })
    if (
      (value.missing === 0 &&
        (value.status !== "complete" || value.terminal_reason !== "completed")) ||
      (value.missing > 0 && (value.status !== "partial" || value.terminal_reason === "completed"))
    )
      context.addIssue({ code: "custom", message: "baseline discovery status mismatch" })
    if (
      value.observation_refs.length < value.observed_cases ||
      value.observation_refs.length > value.planned_cases ||
      new Set(value.observation_refs.map((reference) => reference.observation_id)).size !==
        value.observation_refs.length
    )
      context.addIssue({ code: "custom", message: "baseline discovery observation mismatch" })
    checkResultStop(value, context)
  })

const resultPayloadV2Schema = z
  .object({
    schema: z.literal("goppi.baseline_discovery_result.v2"),
    alias: LocalAliasSchema,
    run_id: DigestSchema,
    plan_digest: DigestSchema,
    preparation_digest: DigestSchema,
    grant_consumption_digest: DigestSchema,
    runner_profile: z.enum([
      "pi_0_84_4",
      "pi_1_3_0",
      "pi_1_8_0",
      "claude_code_2_1_283_preview",
      "claude_code_2_1_341_native",
    ]),
    support_scope: z.enum(["existing_pi", "preview_protocol", "native_claude"]),
    status: z.enum(["complete", "partial"]),
    terminal_reason: z.enum(["completed", "budget", "partial"]),
    planned_cases: z.number().int().positive(),
    observed_cases: z.number().int().nonnegative(),
    observed_true: z.number().int().nonnegative(),
    observed_false: z.number().int().nonnegative(),
    missing: z.number().int().nonnegative(),
    stop: BaselineStopSchema.optional(),
    fresh_runner_attempts_started: z.number().int().nonnegative(),
    /** `null` means that the cost is unknown and that not even a part of it was reported. */
    runner_reported_cost_usd: z.number().finite().nonnegative().nullable(),
    cost_is_lower_bound: z.boolean(),
    provider_authentication_verified: z.literal(false),
    provider_billing_verified: z.literal(false),
    /**
     * What Claude Code said about itself, one entry for each attempt that reported. Missing cases
     * keep no observation, so this is also where the cause of a stop stays. Optional and never
     * defaulted: results sealed before it existed omit the key.
     */
    runner_reports: z
      .array(
        RunnerReportSchema.unwrap()
          .extend({ case_id: z.string().min(1) })
          .strict()
          .readonly(),
      )
      .min(1)
      .readonly()
      .optional(),
    /**
     * Where the cost comes from, and which reasoning level the requests carried. Both are optional
     * and never defaulted: Goppi 0.0.5 and earlier recorded neither (`readBaselineRunner`).
     */
    cost_source: PiCostSourceSchema.optional(),
    thinking_level_sent: SentThinkingLevelSchema.optional(),
    /**
     * The cut answers and the provider errors of the runner attempts. An attempt without a score
     * can have no stored receipt, so the result keeps the counts. Both are optional and never
     * defaulted: a result without them does not say that there were none.
     */
    cut_answers: CutAnswerCountsSchema.optional(),
    provider_errors: ProviderErrorCountsSchema.optional(),
    /** Absent when no attempt recorded an image, as in each result of Goppi 0.0.6 and earlier. */
    image_delivery: ImageDeliveryCountsSchema.optional(),
    /** Absent when the names were not checked, as in each result of Goppi 0.0.5 and earlier. */
    response_model: BaselineResponseModelSchema.optional(),
    /** Absent when no Pi attempt started, and in each result of Goppi 0.0.6 and earlier. */
    selected_model: BaselineSelectedModelSchema.optional(),
    baseline_evidence: z.json().optional(),
    observation_refs: z
      .array(
        z
          .object({ observation_id: DigestSchema, manifest_digest: DigestSchema })
          .strict()
          .readonly(),
      )
      .readonly(),
    confirmation_case_access: z.literal(false),
    paired_effect_available: z.literal(false),
  })
  .strict()
  .readonly()

export const BaselineDiscoveryResultV2Schema = resultPayloadV2Schema
  .unwrap()
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    checkNativeAaContent(value, "baseline-discovery-result-v2", context)
    checkResultCounts(value, context)
    checkResultStop(value, context)
    checkRunnerReports(value, context)
    checkPiRunnerFacts(value, context)
    checkRunnerAttemptCounts(value, context)
  })

export const AnyBaselineDiscoveryResultSchema = z
  .union([BaselineDiscoveryResultV1Schema, BaselineDiscoveryResultV2Schema])
  .readonly()

/** Legacy v1-only schema retained for callers that serialize the original export format. */
export const BaselineDiscoveryResultSchema = BaselineDiscoveryResultV1Schema
export type BaselineDiscoveryResultV1 = z.infer<typeof BaselineDiscoveryResultSchema>
export type BaselineDiscoveryResult = z.infer<typeof AnyBaselineDiscoveryResultSchema>

export function createBaselineDiscoveryPlan(input: {
  authoring: unknown
  approvedDraftDigest: string
  integrityKey: Uint8Array
}): BaselineDiscoveryPlan {
  const authoring = BaselineDiscoveryPlanAuthoringSchema.parse(input.authoring)
  if (authoring.schema === "goppi.baseline_discovery_plan_authoring.v2") {
    return sealNativeAa(
      BaselineDiscoveryPlanV2Schema,
      "baseline-discovery-plan-v2",
      planPayloadV2Schema.parse({
        ...authoring,
        schema: "goppi.baseline_discovery_plan.v2",
        approved_draft: input.approvedDraftDigest,
        authoring_reference: authoring.approved_draft,
        authoring_digest: nativeAaDigest("baseline-discovery-plan-authoring-v2", authoring),
      }),
      input.integrityKey,
    )
  }
  return sealNativeAa(
    BaselineDiscoveryPlanV1Schema,
    "baseline-discovery-plan",
    planPayloadV1Schema.parse({
      ...authoring,
      schema: "goppi.baseline_discovery_plan.v1",
      approved_draft: input.approvedDraftDigest,
      authoring_reference: authoring.approved_draft,
      authoring_digest: nativeAaDigest("baseline-discovery-plan-authoring", authoring),
    }),
    input.integrityKey,
  )
}

export const sealBaselinePreparation = (input: unknown, key: Uint8Array) => {
  if (isSchema(input, "goppi.baseline_discovery_preparation.v2"))
    return sealNativeAa(
      BaselineDiscoveryPreparationV2Schema,
      "baseline-discovery-preparation-v2",
      preparationPayloadV2Schema.parse(input),
      key,
    )
  return sealNativeAa(
    BaselineDiscoveryPreparationV1Schema,
    "baseline-discovery-preparation",
    preparationPayloadV1Schema.parse(input),
    key,
  )
}
export const sealBaselineGrantConsumption = (input: unknown, key: Uint8Array) =>
  sealNativeAa(
    BaselineGrantConsumptionSchema,
    "baseline-discovery-grant-consumption",
    consumptionPayloadSchema.parse(input),
    key,
  )
export const sealBaselineResult = (input: unknown, key: Uint8Array) => {
  if (isSchema(input, "goppi.baseline_discovery_result.v2"))
    return sealNativeAa(
      BaselineDiscoveryResultV2Schema,
      "baseline-discovery-result-v2",
      resultPayloadV2Schema.parse(input),
      key,
    )
  return sealNativeAa(
    BaselineDiscoveryResultV1Schema,
    "baseline-discovery-result",
    resultPayloadV1Schema.parse(input),
    key,
  )
}

export const verifyBaselinePlan = (input: unknown, key: Uint8Array) =>
  isSchema(input, "goppi.baseline_discovery_plan.v2")
    ? verifyNativeAa(BaselineDiscoveryPlanV2Schema, "baseline-discovery-plan-v2", input, key)
    : verifyNativeAa(BaselineDiscoveryPlanV1Schema, "baseline-discovery-plan", input, key)
export const verifyBaselinePreparation = (input: unknown, key: Uint8Array) =>
  isSchema(input, "goppi.baseline_discovery_preparation.v2")
    ? verifyNativeAa(
        BaselineDiscoveryPreparationV2Schema,
        "baseline-discovery-preparation-v2",
        input,
        key,
      )
    : verifyNativeAa(
        BaselineDiscoveryPreparationV1Schema,
        "baseline-discovery-preparation",
        input,
        key,
      )
export const verifyBaselineGrantConsumption = (input: unknown, key: Uint8Array) =>
  verifyNativeAa(BaselineGrantConsumptionSchema, "baseline-discovery-grant-consumption", input, key)
export const verifyBaselineResult = (input: unknown, key: Uint8Array) =>
  isSchema(input, "goppi.baseline_discovery_result.v2")
    ? verifyNativeAa(BaselineDiscoveryResultV2Schema, "baseline-discovery-result-v2", input, key)
    : verifyNativeAa(BaselineDiscoveryResultV1Schema, "baseline-discovery-result", input, key)

export function calculateBaselineGrantDigest(input: unknown): string {
  return nativeAaDigest("baseline-execution-grant", BaselineExecutionGrantSchema.parse(input))
}

function isSchema(input: unknown, schema: string): boolean {
  return typeof input === "object" && input !== null && Reflect.get(input, "schema") === schema
}

/** Only a run that stopped names a cause, and the budget cause is the budget stop. */
function checkResultStop(
  value: {
    status: "complete" | "partial"
    terminal_reason: "completed" | "budget" | "partial"
    stop?: { cause: string } | undefined
  },
  context: z.RefinementCtx,
) {
  if (value.stop === undefined) return
  if (
    value.status !== "partial" ||
    (value.stop.cause === "rollout_budget") !== (value.terminal_reason === "budget")
  )
    context.addIssue({ code: "custom", message: "baseline discovery stop mismatch" })
}

function checkRunnerReports(
  value: Pick<
    z.output<typeof resultPayloadV2Schema>,
    "fresh_runner_attempts_started" | "runner_profile" | "runner_reports"
  >,
  context: z.RefinementCtx,
) {
  const reports = value.runner_reports
  if (reports === undefined) return
  if (
    value.runner_profile !== "claude_code_2_1_341_native" ||
    reports.length > value.fresh_runner_attempts_started ||
    new Set(reports.map((report) => report.case_id)).size !== reports.length
  )
    context.addIssue({ code: "custom", message: "baseline discovery runner report mismatch" })
  if (!usesOneCliVersion(reports))
    context.addIssue({
      code: "custom",
      message: "every case of a baseline must use one Claude Code version",
    })
}

function checkPiRunnerFacts(
  value: Pick<
    z.output<typeof resultPayloadV2Schema>,
    | "cost_is_lower_bound"
    | "cost_source"
    | "runner_profile"
    | "runner_reported_cost_usd"
    | "selected_model"
    | "thinking_level_sent"
  >,
  context: z.RefinementCtx,
) {
  if (value.runner_reported_cost_usd === null && !value.cost_is_lower_bound)
    context.addIssue({ code: "custom", message: "an unknown cost must be marked as incomplete" })
  if (
    value.runner_profile !== PI_1_8_0_PROFILE_DESCRIPTOR.runnerProfile &&
    (value.cost_source !== undefined ||
      value.thinking_level_sent !== undefined ||
      value.selected_model !== undefined)
  )
    context.addIssue({ code: "custom", message: "baseline discovery Pi runner fact mismatch" })
}

function checkRunnerAttemptCounts(
  value: Pick<
    z.output<typeof resultPayloadV2Schema>,
    | "cut_answers"
    | "fresh_runner_attempts_started"
    | "image_delivery"
    | "planned_cases"
    | "provider_errors"
  >,
  context: z.RefinementCtx,
) {
  const { cut_answers: cut, provider_errors: errors = [] } = value
  if (
    cut !== undefined &&
    cut.checked + cut.stopped_before_answer + cut.not_checked !== value.planned_cases
  )
    context.addIssue({ code: "custom", message: "baseline discovery cut answer mismatch" })
  if (
    errors.reduce((total, { attempts }) => total + attempts, 0) >
    value.fresh_runner_attempts_started
  )
    context.addIssue({ code: "custom", message: "baseline discovery provider error mismatch" })
  if ((value.image_delivery?.attempts_with_images ?? 0) > value.fresh_runner_attempts_started)
    context.addIssue({ code: "custom", message: "baseline discovery image mismatch" })
}

function checkResultCounts(
  value: {
    observed_true: number
    observed_false: number
    observed_cases: number
    missing: number
    planned_cases: number
    status: "complete" | "partial"
    terminal_reason: "completed" | "budget" | "partial"
    observation_refs: readonly { observation_id: string }[]
  },
  context: z.RefinementCtx,
) {
  if (
    value.observed_true + value.observed_false !== value.observed_cases ||
    value.observed_cases + value.missing !== value.planned_cases
  )
    context.addIssue({ code: "custom", message: "baseline discovery count mismatch" })
  if (
    (value.missing === 0 &&
      (value.status !== "complete" || value.terminal_reason !== "completed")) ||
    (value.missing > 0 && (value.status !== "partial" || value.terminal_reason === "completed"))
  )
    context.addIssue({ code: "custom", message: "baseline discovery status mismatch" })
  if (
    value.observation_refs.length < value.observed_cases ||
    value.observation_refs.length > value.planned_cases ||
    new Set(value.observation_refs.map((reference) => reference.observation_id)).size !==
      value.observation_refs.length
  )
    context.addIssue({ code: "custom", message: "baseline discovery observation mismatch" })
}
