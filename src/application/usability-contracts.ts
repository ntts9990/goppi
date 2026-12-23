import { z } from "zod"

import { DigestSchema } from "../contracts/common.js"
import { LocalAliasSchema } from "../contracts/local-alias.js"
import { RelativeProjectPathSchema } from "../project/contracts.js"
import { RunAttemptDiagnosticsSchema } from "./live-execution/attempt-diagnostics.js"
import { LocalEvidenceScopeSchema } from "./live-execution/local-evidence-scope-contract.js"
import {
  LocalRunClassificationSchema,
  LocalRunQualityExitCodeSchema,
} from "./local-run-classification.js"
import { ReadReasonCodeSchema } from "./read-reasons.js"

export const EvalsetInspectionDataSchema = z
  .object({
    schema: z.literal("goppi.evalset_inspection.v1"),
    action: z.literal("evalset_inspect"),
    draft_digest: DigestSchema,
    evalset_digest: DigestSchema,
    approval_receipt_digest: DigestSchema,
    assignment_digest: DigestSchema,
    explore_case_ids: z.array(z.string().min(1)).min(1).readonly(),
  })
  .strict()
  .readonly()

export type EvalsetInspectionData = z.infer<typeof EvalsetInspectionDataSchema>

export const ReadQueryAssessmentStatusSchema = z.enum([
  "complete",
  "unfinished",
  "indeterminate",
  "rejected",
  "unavailable",
])

const EvidenceReferenceSchema = RelativeProjectPathSchema.max(512)
const ReasonCodeSchema = ReadReasonCodeSchema
export type UsabilityReasonCode = z.infer<typeof ReasonCodeSchema>

function isSortedUnique(values: readonly string[]): boolean {
  return values.every((value, index) => {
    const previous = values[index - 1]
    return previous === undefined || previous < value
  })
}

const ReasonCodesSchema = z
  .array(ReasonCodeSchema)
  .max(32)
  .refine(isSortedUnique, "reason codes must be sorted and unique")
  .readonly()
const EvidenceReferencesSchema = z
  .array(EvidenceReferenceSchema)
  .max(32)
  .refine(isSortedUnique, "evidence references must be sorted and unique")
  .readonly()

const InspectNextActionSchema = z
  .object({ action: z.literal("inspect_project"), arguments: z.object({}).strict().readonly() })
  .strict()
  .readonly()
const ValidatePlanNextActionSchema = z
  .object({
    action: z.literal("validate_plan"),
    arguments: z
      .object({ plan: z.union([LocalAliasSchema, DigestSchema]) })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly()
const ListRunsNextActionSchema = z
  .object({
    action: z.literal("list_runs"),
    arguments: z
      .object({
        limit: z.number().int().min(1).max(500).optional(),
        cursor: z.string().min(1).max(512).optional(),
      })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly()
const GetRunNextActionSchema = z
  .object({
    action: z.literal("get_run"),
    arguments: z.object({ run_alias: LocalAliasSchema }).strict().readonly(),
  })
  .strict()
  .readonly()
const EvaluateNextActionSchema = z
  .object({
    action: z.literal("evaluate"),
    arguments: z
      .object({
        plan: z.union([LocalAliasSchema, DigestSchema]),
        run_alias: LocalAliasSchema,
      })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly()
const EditInputNextActionSchema = z
  .object({
    action: z.literal("edit_input"),
    arguments: z
      .object({ field: z.enum(["plan", "run_alias"]) })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly()
const InstallPiNextActionSchema = z
  .object({ action: z.literal("install_pi"), arguments: z.object({}).strict().readonly() })
  .strict()
  .readonly()
const ReviewResultNextActionSchema = z
  .object({
    action: z.literal("review_result"),
    arguments: z.object({ run_alias: LocalAliasSchema }).strict().readonly(),
  })
  .strict()
  .readonly()
const TryNextActionSchema = z
  .object({ action: z.literal("try"), arguments: z.object({}).strict().readonly() })
  .strict()
  .readonly()

export const UsabilityNextActionSchema = z.discriminatedUnion("action", [
  InspectNextActionSchema,
  ValidatePlanNextActionSchema,
  ListRunsNextActionSchema,
  GetRunNextActionSchema,
  EvaluateNextActionSchema,
  EditInputNextActionSchema,
  InstallPiNextActionSchema,
  ReviewResultNextActionSchema,
  TryNextActionSchema,
])

const CommonResultShape = {
  assessment_status: ReadQueryAssessmentStatusSchema,
  reason_codes: ReasonCodesSchema,
  evidence_refs: EvidenceReferencesSchema,
  next_actions: z.array(UsabilityNextActionSchema).max(5).readonly(),
  required_fields: z
    .array(z.enum(["plan", "run_alias"]))
    .max(2)
    .refine(isSortedUnique, "required fields must be sorted and unique")
    .readonly(),
  requires_user_decision: z.boolean(),
} as const

function refineUserDecision(
  value: {
    readonly next_actions: readonly { readonly action: string }[]
    readonly requires_user_decision: boolean
  },
  context: z.RefinementCtx,
): void {
  const requiresDecision = value.next_actions.some(
    (action) =>
      action.action === "evaluate" || action.action === "install_pi" || action.action === "try",
  )
  if (value.requires_user_decision !== requiresDecision) {
    context.addIssue({
      code: "custom",
      message: "execution and installation require an explicit user decision",
    })
  }
}

const InspectCheckSchema = z
  .object({
    code: z.enum(["project_config", "execution_prerequisites"]),
    status: z.enum(["pass", "advisory", "fail"]),
  })
  .strict()
  .readonly()

export const InspectProjectResultDataSchema = z
  .object({
    schema: z.literal("goppi.inspect_project_result.v1"),
    action: z.literal("inspect_project"),
    ...CommonResultShape,
    project: z
      .object({ state: z.enum(["initialized", "missing", "invalid"]) })
      .strict()
      .readonly(),
    read_tools_ready: z.boolean(),
    execution_readiness: z.enum(["ready", "not_ready", "unknown"]),
    capabilities: z
      .object({
        run_query: z.literal(true),
        plan_validation: z.literal(true),
        evaluation_available: z.boolean(),
      })
      .strict()
      .readonly(),
    checks: z.array(InspectCheckSchema).max(16).readonly(),
  })
  .strict()
  .superRefine(refineUserDecision)
  .readonly()

const PlanCheckSchema = z
  .object({
    code: z.enum([
      "plan",
      "approved_evalset",
      "proposal",
      "rollout_budget",
      "pi_installation",
      "harness_resources",
    ]),
    status: z.enum(["pass", "advisory", "fail"]),
  })
  .strict()
  .readonly()

export const ValidatePlanResultDataSchema = z
  .object({
    schema: z.literal("goppi.validate_plan_result.v1"),
    action: z.literal("validate_plan"),
    ...CommonResultShape,
    requested_plan: z.string().min(1).max(135),
    resolved_plan_digest: DigestSchema.optional(),
    valid: z.boolean(),
    execution_readiness: z.enum(["ready", "not_ready", "unknown"]),
    checks: z.array(PlanCheckSchema).max(16).readonly(),
    /** How to correct the problem, in the words the CLI prints for the same refusal. */
    remediation: z.string().min(1).max(16_384).optional(),
  })
  .strict()
  .superRefine(refineUserDecision)
  .readonly()

export const RunListItemSchema = z
  .object({
    run_alias: LocalAliasSchema,
    run_id: DigestSchema.optional(),
    storage_state: z.enum(["reserved", "complete", "invalid"]),
    assessment_status: ReadQueryAssessmentStatusSchema,
    activity: z.literal("unknown"),
    result_schema: z.string().min(1).max(128).optional(),
    classification: LocalRunClassificationSchema.optional(),
    reason_codes: ReasonCodesSchema,
  })
  .strict()
  .readonly()

export const RunListResultDataSchema = z
  .object({
    schema: z.literal("goppi.run_list_result.v1"),
    action: z.literal("list_runs"),
    ...CommonResultShape,
    items: z.array(RunListItemSchema).max(500).readonly(),
    next_cursor: z.string().min(1).max(512).optional(),
  })
  .strict()
  .superRefine(refineUserDecision)
  .readonly()

const ReservationSummarySchema = z
  .object({
    run_alias: LocalAliasSchema,
    run_id: DigestSchema,
    plan_digest: DigestSchema,
    backend: z.literal("native").optional(),
  })
  .strict()
  .readonly()

export const ExistingLocalRunViewSchema = z
  .object({
    schema: z.enum([
      "goppi.local_run_view.v1",
      "goppi.local_run_view.v2",
      "goppi.local_run_view.v3",
      "goppi.local_run_view.v4",
      "goppi.local_run_view.v5",
      "goppi.local_run_view.v6",
    ]),
    action: z.enum(["cycle", "report", "measure", "gate"]),
    run_id: DigestSchema,
    run_alias: LocalAliasSchema,
    command_completed: z.literal(true),
    classification: LocalRunClassificationSchema,
    quality_exit_code: LocalRunQualityExitCodeSchema,
    human_review: z.never().optional(),
    merge_authorized: z.never().optional(),
    revert_authorized: z.never().optional(),
    evidence_scope: LocalEvidenceScopeSchema.optional(),
  })
  // Existing run views predate this adapter and carry versioned nested report fields.
  .passthrough()
  .refine(
    (view) =>
      (view.schema === "goppi.local_run_view.v5" || view.schema === "goppi.local_run_view.v6") ===
      (view.evidence_scope !== undefined),
    "only the current local view carries typed evidence scope",
  )
  .readonly()

const GetRunResultShape = {
  schema: z.literal("goppi.run_get_result.v1"),
  action: z.literal("get_run"),
  ...CommonResultShape,
  reservation: ReservationSummarySchema.optional(),
  storage_state: z.enum(["reserved", "complete", "missing", "invalid"]),
  activity: z.literal("unknown"),
  view: ExistingLocalRunViewSchema.optional(),
} as const

export const GetRunResultDataSchema = z
  .object(GetRunResultShape)
  .strict()
  .superRefine(refineUserDecision)
  .readonly()

export const GetRunResultDataV2Schema = z
  .object({
    ...GetRunResultShape,
    schema: z.literal("goppi.run_get_result.v2"),
    attempt_diagnostics: RunAttemptDiagnosticsSchema,
  })
  .strict()
  .superRefine(refineUserDecision)
  .readonly()

export const GetRunResultDataUnionSchema = z.discriminatedUnion("schema", [
  GetRunResultDataSchema,
  GetRunResultDataV2Schema,
])

export const InspectProjectQuerySchema = z
  .object({ action: z.literal("inspect_project") })
  .strict()
  .readonly()
export const ValidatePlanQuerySchema = z
  .object({ action: z.literal("validate_plan"), plan: z.union([LocalAliasSchema, DigestSchema]) })
  .strict()
  .readonly()
export const ListRunsQuerySchema = z
  .object({
    action: z.literal("list_runs"),
    limit: z.number().int().min(1).max(500).optional(),
    cursor: z.string().min(1).max(512).optional(),
  })
  .strict()
  .readonly()
export const GetRunQuerySchema = z
  .object({
    action: z.literal("get_run"),
    run_alias: LocalAliasSchema,
    include_attempts: z.boolean().optional(),
  })
  .strict()
  .readonly()

export const DiagnoseRunQuerySchema = z
  .object({ action: z.literal("diagnose_run"), run_alias: LocalAliasSchema })
  .strict()
  .readonly()

/**
 * A bundle a person can attach to a support request.
 *
 * Every field below is a digest, an enumerated value, or a version string. That is the whole
 * design: the report payload redacts, but it redacts text the renderer still receives, whereas
 * this shape never admits free text in the first place. Nothing read off disk reaches the bundle
 * except through a field declared here, so a prompt, a model answer, a verifier transcript, an
 * environment value or a credential has no field to arrive in, and `.strict()` refuses any
 * undeclared one rather than passing it through.
 *
 * That is why this does not reuse the stored run view, which is `.passthrough()` and carries
 * versioned nested report fields no allowlist here could vouch for.
 */
const DiagnosticToolSchema = z
  .object({
    name: z.string().min(1).max(128),
    version: z.string().min(1).max(64),
    node_version: z.string().min(1).max(64),
    platform: z.string().min(1).max(32),
  })
  .strict()
  .readonly()

const DiagnosticReservationSchema = z
  .object({
    plan_digest: DigestSchema,
    execution_identity_digest: DigestSchema,
    workspace_namespace: z.string().regex(/^[0-9a-f]{64}$/u),
    baseline_snapshot_digest: DigestSchema,
    candidate_snapshot_digest: DigestSchema,
  })
  .strict()
  .readonly()

const DiagnosticOutcomeSchema = z
  .object({
    result_schema: z.enum([
      "goppi.local_run_result.v1",
      "goppi.local_run_result.v2",
      "goppi.local_run_result.v3",
      "goppi.local_run_result.v4",
    ]),
    classification: LocalRunClassificationSchema,
  })
  .strict()
  .readonly()

export const DiagnoseRunResultDataSchema = z
  .object({
    schema: z.literal("goppi.diagnostic_bundle.v1"),
    action: z.literal("diagnose_run"),
    ...CommonResultShape,
    tool: DiagnosticToolSchema,
    project_config_digest: DigestSchema.optional(),
    run_alias: LocalAliasSchema,
    run_id: DigestSchema.optional(),
    storage_state: z.enum(["reserved", "complete", "missing", "invalid"]),
    activity: z.literal("unknown"),
    reservation: DiagnosticReservationSchema.optional(),
    outcome: DiagnosticOutcomeSchema.optional(),
    redaction: z
      .literal(
        "Identifiers only. This bundle carries digests, enumerated states and version strings; it has no field for prompts, model answers, verifier text, environment values or credentials.",
      )
      .readonly(),
  })
  .strict()
  .superRefine(refineUserDecision)
  .readonly()

export const GetExecutionStateQuerySchema = z
  .object({ action: z.literal("get_execution_state"), run_alias: LocalAliasSchema })
  .strict()
  .readonly()

export const ReadQueryInputSchema = z.discriminatedUnion("action", [
  InspectProjectQuerySchema,
  ValidatePlanQuerySchema,
  ListRunsQuerySchema,
  GetRunQuerySchema,
  DiagnoseRunQuerySchema,
  GetExecutionStateQuerySchema,
])
export type ReadQueryInput = z.infer<typeof ReadQueryInputSchema>
