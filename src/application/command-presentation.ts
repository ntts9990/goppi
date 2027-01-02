import { z } from "zod"
import { DigestSchema } from "../contracts/common.js"
import { LocalAliasSchema } from "../contracts/local-alias.js"
import {
  PiCostSourceSchema,
  type PiInputTypes,
  PiInputTypesSchema,
  type PiRequestApi,
  PiRequestApiSchema,
} from "../contracts/pi-declared-model.js"
import { PrivateDataAccessSchema, privateDataAccessLine } from "../contracts/private-data-access.js"
import { ProviderErrorCountsSchema, providerErrorLines } from "../contracts/provider-error.js"
import {
  BaselineResponseModelSchema,
  RunResponseModelSchema,
  RunSelectedModelSchema,
} from "../contracts/response-model.js"
import { DevelopmentStageSchema } from "../contracts/stage.js"
import { type SplitSaltView, SplitSaltViewSchema } from "../evalset/split-salt.js"
import {
  checkGoppiDocumentVersion,
  readRemovedDocumentVersion,
} from "../measurement/document-version.js"
import { printableJsonString, printableText } from "../project/display-text.js"
import { GATE_MEASUREMENT_LIMIT } from "../report/markdown.js"
import { runCliLine } from "../runner/runner-report.js"
import { isPiInstallationCode, type PiInstallationCode } from "../runtime/pi-installation.js"
import {
  type BaselineExportedRun,
  BaselineExportedRunSchema,
  PARTIAL_ROWS_NOTE,
} from "./baseline-discovery/command-output.js"
import { BaselineDiscoveryPlanAuthoringV2Schema } from "./baseline-discovery/contracts.js"
import {
  BASELINE_CASE_EXCHANGE_ERROR_CODES,
  type BaselineCaseExchangeErrorCode,
} from "./baseline-discovery/errors.js"
import {
  BaselineCaseExchangeManifestSchema,
  BaselineCaseExchangeManifestV2Schema,
} from "./baseline-discovery/export-manifest-contract.js"
import {
  renderBaselineDiscovery,
  renderBaselineVerifierActivity,
} from "./baseline-discovery/presentation.js"
import { CodexSkillSetupResultSchema } from "./codex-skill-setup.js"
import {
  type ApplicationCommandResult,
  ApplicationHelpDataSchema,
  sealApplicationCommandResult,
} from "./command-contracts.js"
import { commandUsage, externalRecordRoutes, storedEvidenceRoutingGuide } from "./command-usage.js"
import { ComparisonViewSchema, describeCheckedEosaRejection } from "./comparison-view.js"
import { COST_SCORE_REPORT_SCHEMA } from "./cost-score-command.js"
import { ExecutionStateSchema } from "./execution-state.js"
import { cutAnswerLines, PairedCutAnswerCountsSchema } from "./live-execution/answer-stop.js"
import { ArmOrderViewSchema, armOrderLines } from "./live-execution/arm-order-view.js"
import type { RunAttemptDiagnosticsSchema } from "./live-execution/attempt-diagnostics.js"
import {
  costReporter,
  costSourceText,
  costText,
  inputTypesText,
  requestApiText,
  thinkingLevelText,
  UnknownCostBudgetSchema,
  uncheckedModelNameLines,
  unknownCostBudgetLines,
} from "./live-execution/cost-coverage.js"
import { formatDeclaredCriteria } from "./live-execution/criteria.js"
import {
  formatHoldoutExposureSummary,
  HoldoutExposureSummarySchema,
} from "./live-execution/holdout-exposure-contracts.js"
import {
  imageDeliveryLines,
  PairedImageDeliveryCountsSchema,
  UnplannedImageFailuresSchema,
  unplannedImageFailureLines,
} from "./live-execution/image-delivery.js"
import { limitStopLines, PairedLimitStopsSchema } from "./live-execution/limit-stops.js"
import { LocalEvidenceScopeSchema } from "./live-execution/local-evidence-scope-contract.js"
import { localEvidenceScopeLines } from "./live-execution/local-evidence-scope-presentation.js"
import { NativePiRunnerSchema } from "./live-execution/native-plan-profiles.js"
import {
  NativeBaselineProfileInfoSchema,
  NativeClaudeAccountProfileInfoSchema,
  NativeClaudeProfileInfoSchema,
  NativeProfileInfoSchema,
  renderNativeBaselineProfileInfo,
  renderNativeClaudeAccountProfileInfo,
  renderNativeClaudeProfileInfo,
  renderNativeProfileInfo,
} from "./live-execution/native-profile-info.js"
import {
  type PairedPlanDraftResult,
  PairedPlanDraftResultSchema,
} from "./live-execution/paired-plan-authoring.js"
import {
  declaredInputTypes,
  SentThinkingLevelSchema,
  sentRequestApi,
  sentThinkingLevel,
} from "./live-execution/pi-declared-model.js"
import {
  type ProposalDraftResult,
  ProposalDraftResultSchema,
} from "./live-execution/proposal-authoring.js"
import { StoppedStageViewSchema } from "./live-execution/stopped-stage-grades.js"
import { stoppedStageLines } from "./live-execution/stopped-stage-presentation.js"
import {
  LOCAL_RUN_COMPARISON_RESULT_REASONS,
  LOCAL_RUN_QUALITY_EXIT_CODES,
  LocalRunClassificationSchema,
  LocalRunComparisonResultReasonSchema,
  LocalRunComparisonResultSchema,
  LocalRunPairOutcomesSchema,
  LocalRunQualityExitCodeSchema,
  localRunComparisonLines,
  localRunPairOutcomeLines,
  localRunSelectedModelLines,
  showsObservedComparison,
} from "./local-run-classification.js"
import { LegacyTerminalClosureOutputSchema } from "./observations/legacy-terminal-closure.js"
import {
  AssessmentAuthoringCommandOutputSchema,
  AssessmentPreparationCommandOutputSchema,
  AssessmentReviewCommandOutputSchema,
  type AssessmentReviewMaterialCommandOutput,
  parseAssessmentReviewMaterialCommandOutput,
} from "./offline-assessment/command.js"
import {
  type OperatorAnswerComparisonResult,
  OperatorAnswerComparisonResultSchema,
} from "./offline-assessment/comparison.js"
import { OperatorAnswerExchangeExportResultSchema } from "./offline-assessment/exchange-export.js"
import { OperatorAnswerExchangeVerifyResultSchema } from "./offline-assessment/exchange-verify.js"
import { externalPairedResultLines } from "./offline-assessment/external-paired-results.js"
import { externalToolComparisonLines } from "./offline-assessment/external-paired-tools.js"
import { ExternalPairedVerificationSchema } from "./offline-assessment/external-run/exchange.js"
import { renderExternalRun } from "./offline-assessment/external-run/presentation.js"
import { ExternalStagedVerificationSchema } from "./offline-assessment/external-run/staged-exchange-contract.js"
import {
  type AnyOfflineAssessmentCommandOutput,
  parseOfflineAssessmentCommandOutput,
} from "./offline-assessment/reviewed-command-output.js"
import { ReviewedAnswerExchangeExportResultSchema } from "./offline-assessment/reviewed-exchange-export.js"
import { ReviewedAnswerExchangeVerificationResultSchema } from "./offline-assessment/reviewed-exchange-verify.js"
import {
  PairedRunExportResultSchema,
  PairedRunVerificationResultSchema,
} from "./paired-run-handoff.js"
import {
  baselineResponseModelLines,
  RESPONSE_MODEL_EXPORT_NOTE,
  responseModelExportRefusalReason,
  runResponseModelLines,
  selectedModelExportRefusalReason,
  selectedModelExportWarningLines,
} from "./response-model-text.js"
import {
  DiagnoseRunResultDataSchema,
  EvalsetInspectionDataSchema,
  type GetRunResultDataSchema,
  GetRunResultDataUnionSchema,
  InspectProjectResultDataSchema,
  RunListResultDataSchema,
  ValidatePlanResultDataSchema,
} from "./usability-contracts.js"

const HumanDoctorDataSchema = z
  .object({
    checks: z
      .array(
        z
          .object({
            status: z.string(),
            code: z.string(),
            remediation_command: z.string().optional(),
            fix_guide: z.string().optional(),
          })
          .passthrough(),
      )
      .readonly(),
  })
  .passthrough()

const HumanLocalOutputSchema = z
  .object({
    schema: z.literal("goppi.local_command_output.v1"),
    action: z.string(),
    alias: z.string().optional(),
    draft_digest: z.string().optional(),
    proposal_digest: z.string().optional(),
    plan_digest: z.string().optional(),
    arm_order: ArmOrderViewSchema.optional(),
    approval_receipt_digest: z.string().optional(),
    approval_spec_path: z.string().optional(),
    approval_spec_status: z.enum(["created", "existing_preserved"]).optional(),
    split_salt_record: z.enum(["created", "reused", "not_used"]).optional(),
    case_ids: z.array(z.string()).optional(),
    decision: z.string().optional(),
    split_salt: SplitSaltViewSchema.optional(),
    limitations: z.array(z.string()).optional(),
    planned_exchange_rows: z.number().int().positive().optional(),
    next_action_limitation: z.literal("case_id_not_cli_addressable").optional(),
    next_command: z.string().min(1).optional(),
  })
  .passthrough()
  .refine(
    (data) => (data.next_command === undefined) !== (data.next_action_limitation === undefined),
    "local output must have exactly one next command or explicit limitation",
  )

/** The fixture pilot's approval of its public synthetic evaluation set. */
const FixtureApprovalOutputSchema = z
  .object({
    action: z.literal("approve"),
    synthetic_only: z.literal(true),
    decision: z.literal("approved"),
    draft_digest: z.string(),
    receipt_digest: z.string(),
    assignment_digest: z.string(),
    split_salt: SplitSaltViewSchema,
    human_review: z.literal("recorded"),
  })
  .strict()

export const HumanLocalRunViewSchema = z
  .object({
    schema: z.literal("goppi.local_run_view.v6"),
    action: z.enum(["cycle", "report", "measure", "gate"]),
    backend: z.literal("native").optional(),
    run_id: DigestSchema,
    run_alias: LocalAliasSchema,
    claude_code: z
      .object({ version: z.string(), authentication: z.literal("api_key").optional() })
      .strict()
      .optional(),
    command_completed: z.literal(true),
    profile: z.string().optional(),
    classification: LocalRunClassificationSchema,
    quality_exit_code: LocalRunQualityExitCodeSchema,
    observed_change: z.enum(["better", "worse", "unchanged", "incomplete", "not_measured"]),
    comparison_result: LocalRunComparisonResultSchema.optional(),
    comparison_result_reason: LocalRunComparisonResultReasonSchema.optional(),
    hard_failures: z.array(z.string().min(1)).optional(),
    accounting: z
      .object({
        paired: z.number().int().nonnegative(),
        missing: z.number().int().nonnegative(),
        effects: z.array(z.object({ estimate: z.number() }).passthrough()),
        observed_effect: z
          .discriminatedUnion("status", [
            z.object({ status: z.literal("not_measured") }).passthrough(),
            z
              .object({
                status: z.literal("observed"),
                stage: DevelopmentStageSchema,
                estimate: z.number(),
              })
              .passthrough(),
          ])
          .optional(),
        pair_outcomes: LocalRunPairOutcomesSchema.optional(),
        cost: z
          .object({
            status: z.enum(["measured", "not_measured"]),
            pi_reported_estimate_usd: z.number().optional(),
            runner_reported_estimate_usd: z.number().optional(),
            lower_bound: z.boolean().optional(),
            cost_source: PiCostSourceSchema.optional(),
            usage_coverage: z
              .object({
                runner_attempts: z.number().int().nonnegative(),
                runner_attempts_with_usage: z.number().int().nonnegative(),
                runner_attempts_with_unknown_cost: z.number().int().nonnegative(),
                verifier_attempts: z.number().int().nonnegative(),
                verifier_attempts_with_usage: z.number().int().nonnegative(),
                partial_usage_attempts: z.number().int().nonnegative(),
              })
              .strict()
              .optional(),
            unknown_cost_budget: UnknownCostBudgetSchema.optional(),
          })
          .passthrough(),
        duration: z
          .object({
            status: z.enum(["measured", "not_measured"]),
            milliseconds: z.number().optional(),
          })
          .passthrough(),
      })
      .passthrough(),
    thinking_level_sent: SentThinkingLevelSchema.optional(),
    request_api: PiRequestApiSchema.optional(),
    input_types: PiInputTypesSchema.optional(),
    image_counts_can_be_wrong: z.literal(true).optional(),
    limit_stops: PairedLimitStopsSchema.optional(),
    cut_answers: PairedCutAnswerCountsSchema.optional(),
    image_delivery: PairedImageDeliveryCountsSchema.optional(),
    /** Goppi 0.0.6 and earlier did not count them. */
    unplanned_image_failures: UnplannedImageFailuresSchema.optional(),
    provider_errors: ProviderErrorCountsSchema.optional(),
    response_model: RunResponseModelSchema.optional(),
    selected_model: RunSelectedModelSchema.optional(),
    limitations: z.array(z.string()),
    next_action: z.string(),
    markdown: z.string().optional(),
    criteria: z
      .object({
        primary_metric: z.literal("paired_binary_task_success_rate"),
        minimum_meaningful_improvement: z.number().gt(0).lt(1),
        non_inferiority_margin: z.number().gt(0).lt(1),
        alpha: z.number().gt(0).lt(0.5),
        method: z.literal("paired_binary_score_v1"),
        measurement_policy_digest: z.string(),
      })
      .strict()
      .optional(),
    repeat_accounting: z
      .object({
        runs_per_task: z.number().int().min(2).max(100),
        all_complete_pairs: z.number().int().nonnegative(),
        runner_attempts: z.number().int().nonnegative(),
        verifier_attempts: z.number().int().nonnegative(),
      })
      .passthrough()
      .optional(),
    holdout_exposure: HoldoutExposureSummarySchema.optional(),
    arm_order: ArmOrderViewSchema.optional(),
    evidence_scope: LocalEvidenceScopeSchema.optional(),
    stopped_stage: StoppedStageViewSchema.optional(),
    private_data_access: PrivateDataAccessSchema.optional(),
    // The command result has these, and a view never decides them.
    human_review: z.never().optional(),
    merge_authorized: z.never().optional(),
    revert_authorized: z.never().optional(),
  })
  .passthrough()
  .refine(
    (view) => view.evidence_scope !== undefined,
    "only the current local view carries typed evidence scope",
  )
  .refine(
    (view) =>
      view.comparison_result_reason !== undefined &&
      view.comparison_result ===
        LOCAL_RUN_COMPARISON_RESULT_REASONS[view.comparison_result_reason].result &&
      view.hard_failures !== undefined,
    "the v6 local view carries its comparison result, the reason of that result and its hard failures",
  )
  .refine((view) => view.quality_exit_code === LOCAL_RUN_QUALITY_EXIT_CODES[view.classification], {
    path: ["quality_exit_code"],
    message: "the quality exit code is not the one of the classification",
  })

export { ComparisonViewSchema, describeCheckedEosaRejection }

export const CurrentLocalRunViewSchema = z.discriminatedUnion("schema", [
  HumanLocalRunViewSchema,
  ComparisonViewSchema,
])

const CostScoreReportViewSchema = z
  .object({ schema: z.literal(COST_SCORE_REPORT_SCHEMA), markdown: z.string() })
  .passthrough()

const HumanLocalFailureSchema = z
  .object({
    failure_code: z.string(),
    /** One line that says why, for a refusal whose code alone does not. */
    message: z.string().min(1).optional(),
    invalid_fields: z.array(z.string().min(1).max(128)).max(8).optional(),
    remediation: z.string(),
  })
  .passthrough()

const BaselineRunExportResultSchema = z.union([
  z
    .object({
      output: z.string().min(1),
      rows: z.number().int().nonnegative(),
      manifest: BaselineCaseExchangeManifestSchema,
    })
    .strict(),
  z
    .object({
      output: z.string().min(1),
      rows: z.number().int().nonnegative(),
      manifest: BaselineCaseExchangeManifestV2Schema,
      split_salt: SplitSaltViewSchema,
      run: BaselineExportedRunSchema,
      response_model: BaselineResponseModelSchema.optional(),
    })
    .strict(),
])

const BaselineExchangeStorageFailureSchema = z
  .object({ storage_code: z.enum(BASELINE_CASE_EXCHANGE_ERROR_CODES) })
  .strict()

/** Only the v2 salt refusal has guidance; the v1 paired export codes keep their earlier output. */
const PairedExportSaltFailureSchema = z
  .object({ storage_code: z.literal("PAIRED_EXPORT_SALT_OUTPUT_INVALID") })
  .strict()
const PairedExportResponseModelsFailureSchema = z
  .object({
    storage_code: z.literal("PAIRED_EXPORT_RESPONSE_MODELS_DIFFER"),
    response_model: RunResponseModelSchema,
    remediation: z.string().min(1),
  })
  .strict()
const PairedExportSelectedModelFailureSchema = z
  .object({
    storage_code: z.literal("PAIRED_EXPORT_SELECTED_MODEL_CHANGED"),
    selected_model: RunSelectedModelSchema,
    remediation: z.string().min(1),
  })
  .strict()
const PairedExchangeFailureSchema = z
  .object({
    storage_code: z.enum([
      "COMMON_PAIRED_RESULT_UNSUPPORTED",
      "EXTERNAL_PAIRED_EXCHANGE_INVALID",
      "EXTERNAL_STAGED_EXCHANGE_INVALID",
      "PAIRED_VERIFY_INPUT_INVALID",
    ]),
    remediation: z.string().min(1),
  })
  .strict()
const PAIRED_EXPORT_SALT_OUTPUT_REMEDIATION =
  "Use a fresh normalized absolute --assignment-salt-output directory outside the source project, under an existing writable parent and different from --output. Goppi writes the private salt there before the exchange and never overwrites a path; preserve any salt directory an interrupted export left and choose fresh paths for both."

const ObservationStorageInspectionViewSchema = z
  .object({
    schema: z.literal("goppi.observation_maintenance_dry_run.v2"),
    action: z.literal("none"),
    complete: z.boolean(),
    reason: z.string().nullable(),
    scope: z.literal("canonical_observation_store_only"),
    deletion_authorized: z.literal(false),
    active_writer_state: z.literal("publication_roots_checked_not_process_liveness"),
    unreferenced_candidates: z.array(z.string()),
  })
  .passthrough()

const BASELINE_EXCHANGE_REMEDIATION = {
  BASELINE_EXCHANGE_SOURCE_INCOMPLETE:
    "Inspect the stored baseline read-only and export only after a completed result is available.",
  BASELINE_EXCHANGE_SOURCE_INVALID:
    "Inspect the stored baseline and retained evidence read-only before retrying the export.",
  BASELINE_EXCHANGE_ANSWER_UNAVAILABLE:
    "Retry the export without --include-answers, or use a baseline retained for private audit.",
  BASELINE_EXCHANGE_OUTPUT_INVALID:
    "Choose a fresh absolute output outside the project with an existing writable parent.",
} as const satisfies Readonly<Record<BaselineCaseExchangeErrorCode, string>>

const RepoHeadRunViewSchema = z
  .object({
    outcome: z.string(),
    build_ms: z.number().nullable(),
    exercise_ms: z.array(z.number().nullable()),
    cleanup: z.string(),
  })
  .passthrough()
const RepoHeadOutcomeCountsViewSchema = z.record(z.string(), z.number())
/** What the human view reads from the report of a plan that has a `repo_head` case. */
const ExternalPairedRepoHeadViewSchema = z
  .object({
    counts_by_arm: z.object({
      baseline: RepoHeadOutcomeCountsViewSchema,
      candidate: RepoHeadOutcomeCountsViewSchema,
    }),
    rows: z.array(
      z
        .object({
          case_id: z.string(),
          arm: z.string(),
          repeat_index: z.number(),
          status: z.string(),
          grader_isolation: z.string(),
          repo_head: z
            .object({
              cause: z.string().nullable(),
              reason: z.string(),
              control: RepoHeadRunViewSchema.nullable(),
              submission: RepoHeadRunViewSchema.nullable(),
            })
            .passthrough()
            .optional(),
        })
        .passthrough(),
    ),
  })
  .passthrough()

function externalPairedRepoHeadLines(
  data: z.infer<typeof ExternalPairedRepoHeadViewSchema>,
): string[] {
  const run = (value: z.infer<typeof RepoHeadRunViewSchema> | null) => {
    if (value === null) return "not started"
    const exercises = value.exercise_ms.map((time) => (time === null ? "no time" : String(time)))
    return [
      printableText(value.outcome),
      value.build_ms === null ? "no build time" : `build ${value.build_ms}`,
      exercises.length === 0 ? "no exercise" : `exercises ${exercises.join(", ")}`,
      ...(value.cleanup === "complete"
        ? []
        : ["Docker did not confirm that it removed a container or the volume"]),
    ].join("; ")
  }
  const rows = data.rows.flatMap((row) => {
    const detail = row.repo_head
    if (detail === undefined) return []
    const outcome = [
      row.status,
      ...(detail.cause === null ? [] : [`cause ${detail.cause}`]),
      detail.reason,
    ].join("; ")
    const built =
      detail.control === null && detail.submission === null
        ? "Not built."
        : `Control: ${run(detail.control)}. Submission: ${run(detail.submission)}.`
    return [
      `- ${printableText(row.case_id)}, ${printableText(row.arm)}, repeat ${row.repeat_index}: ${printableText(outcome)}. Row isolation: ${printableText(row.grader_isolation)}. ${built}`,
    ]
  })
  // The grader judged a row only with the reason "judged". Every other observed row has the value 0.
  const unjudged = data.rows.filter(
    (row) =>
      row.status === "observed" && row.repo_head !== undefined && row.repo_head.reason !== "judged",
  )
  const unjudgedOf = (arm: string) => unjudged.filter((row) => row.arm === arm).length
  const notStarted = unjudged.some((row) => row.repo_head?.reason === "program_not_started")
  return [
    `Failed without a verdict of your grader, because a program did not start or a limit stopped it: baseline ${unjudgedOf("baseline")}, candidate ${unjudgedOf("candidate")}.${notStarted ? " If your computer had no free process or memory at that moment, program_not_started is not the fault of the submission." : ""}`,
    "A build failure is the submission's own and has no verdict. An infrastructure failure is this computer's or Docker's, not the submission's.",
    "A row has isolation unreadable only when its submitted code ran in Goppi's containers. The assessment value does not change: Goppi did not check what the tool could read before it submitted.",
    ...(rows.length === 0
      ? []
      : [
          "Repository rows. Times are in milliseconds, as Docker reported them. No verdict comes from a time.",
          ...rows,
        ]),
  ]
}

const LOCAL_RUN_VIEW_SCHEMA_PREFIX = "goppi.local_run_view."

const UNREADABLE_VIEW_CODE = "LOCAL_RUN_VIEW_UNREADABLE"
const REMOVED_VIEW_CODE = "VERSION_NOT_READ"
const REMOVED_VIEW_PREFIX = `${REMOVED_VIEW_CODE}: `
const REMOVED_VIEW_REMEDIATION = "Make the view again from the run."

const UNREADABLE_VIEW_NEXT =
  "keep the stored run and report this as a goppi defect, with the cause above. A new run can fail in the same way and can cost money."

/**
 * The messages of these errors list the values that the schema knows, or the names of the fields
 * that it does not know. Both can be the words of a result, and in a refusal none of them may stand.
 */
const UNREADABLE_VALUE_TEXTS: Readonly<Record<string, string>> = {
  invalid_value: "missing, or a value that this goppi does not know",
  invalid_union: "missing, or a value that this goppi does not know",
  unrecognized_keys: "has a field that this goppi does not know",
}

/** Why this version cannot read `view` as a local run view, or `undefined` when it can. */
export function localRunViewCauses(view: unknown): readonly string[] | undefined {
  const removedVersion = readRemovedDocumentVersion(view)
  if (removedVersion !== undefined) {
    const checked = checkGoppiDocumentVersion({ version: removedVersion, action: "read" })
    if (checked.kind === "refused") return [printableText(`${checked.code}: ${checked.message}`)]
  }
  const parsed = (
    property(view, "schema") === "goppi.local_run_view.v7"
      ? ComparisonViewSchema
      : HumanLocalRunViewSchema
  ).safeParse(view)
  if (parsed.success) return undefined
  const causes = parsed.error.issues.map(({ code, path, message }) => {
    const field = path.join(".")
    // The schema names are no result, and they tell which version made the view.
    const text = field === "schema" ? message : (UNREADABLE_VALUE_TEXTS[code] ?? message)
    return printableText(field === "" ? text : `${field}: ${text}`)
  })
  return [...new Set(causes)].slice(0, 8)
}

/**
 * What a command says in the place of a local run view that this version cannot read. It has
 * nothing of the view, so that no classification or quality exit code of it reads as a conclusion.
 * Removed local run view versions (`v1..v5`) return `VERSION_NOT_READ` with view-regeneration
 * advice rather than reporting a goppi defect.
 */
export function unreadableLocalRunViewFailure(causes: readonly string[]) {
  const removed = removedViewFailureFromCauses(causes)
  if (removed !== undefined) return removed
  return {
    failure_code: UNREADABLE_VIEW_CODE,
    message:
      "The local run view cannot be read. No classification was read, so this output does not show a passed run.",
    causes: [...causes],
    remediation: `K${UNREADABLE_VIEW_NEXT.slice(1)}`,
  }
}

function removedViewFailureFromCauses(causes: readonly string[]) {
  if (causes.length !== 1) return undefined
  const [first] = causes
  if (first === undefined || !first.startsWith(REMOVED_VIEW_PREFIX)) return undefined
  return {
    failure_code: REMOVED_VIEW_CODE,
    message: first.slice(REMOVED_VIEW_PREFIX.length),
    remediation: REMOVED_VIEW_REMEDIATION,
  } as const
}

const UnreadableLocalRunViewFailureSchema = z.object({
  failure_code: z.literal(UNREADABLE_VIEW_CODE),
  causes: z.array(z.string()),
})

/**
 * Why the local run view of a result cannot be read, or `undefined` for each other result. The
 * command that makes a view refuses an unreadable one itself. This is the second check, for a
 * result that has a view in it all the same. It knows a view by the marks that no other successful
 * result of a command carries: its schema name, its quality exit code or `command_completed`.
 * `goppi run show` has its view one level deeper.
 */
function unreadableViewCauses(result: ApplicationCommandResult): readonly string[] | undefined {
  if (result.status !== "success")
    return UnreadableLocalRunViewFailureSchema.safeParse(result.data).data?.causes
  const data = result.command === "run" ? property(result.data, "view") : result.data
  const schema = property(data, "schema")
  const isView =
    (typeof schema === "string" && schema.startsWith(LOCAL_RUN_VIEW_SCHEMA_PREFIX)) ||
    property(data, "quality_exit_code") !== undefined ||
    property(data, "command_completed") !== undefined
  return isView ? localRunViewCauses(data) : undefined
}

function property(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined
}

/** The text for a command whose local run view cannot be read, or `undefined` for each other result. */
export function unreadableLocalRunView(result: ApplicationCommandResult): string | undefined {
  const causes = unreadableViewCauses(result)
  if (causes === undefined) return undefined
  const removed = removedViewFailureFromCauses(causes)
  if (removed !== undefined) {
    return [
      `ERROR: ${printableText(removed.message)}`,
      `goppi ${result.command}: refused (${removed.failure_code})`,
      `Remediation: ${removed.remediation}`,
    ].join("\n")
  }
  const exit = result.command === "gate" ? "command completed; quality exit 3" : "exit 3"
  return [
    `goppi ${result.command}: the local run view cannot be read (${exit})`,
    `Cause: ${printableText(causes.join("; "))}`,
    "Decision: none. No classification was read, so this output does not show a passed run.",
    `Next: ${UNREADABLE_VIEW_NEXT}`,
  ].join("\n")
}

/**
 * The refusal that takes the place of a result whose local run view cannot be read, or `undefined`
 * for each other result. A result that is this refusal already stays as it is.
 */
export function refuseUnreadableLocalRunView(
  result: ApplicationCommandResult,
): ApplicationCommandResult | undefined {
  const causes = unreadableViewCauses(result)
  if (causes === undefined) return undefined
  return result.status === "success"
    ? unreadableLocalRunViewRefusal(result.command, causes)
    : result
}

export function unreadableLocalRunViewRefusal(
  command: ApplicationCommandResult["command"],
  causes: readonly string[],
): ApplicationCommandResult {
  const data = unreadableLocalRunViewFailure(causes)
  return sealApplicationCommandResult({
    schema: "goppi.command_result.v1",
    command,
    status: "refused",
    code: data.failure_code === REMOVED_VIEW_CODE ? "COMMAND_INPUT_INVALID" : "COMMAND_FAILED",
    exit_code: 3,
    data,
    human_review: "required",
    merge_authorized: false,
    revert_authorized: false,
  })
}

export function renderApplicationCommand(result: ApplicationCommandResult): string {
  if (result.code === "COMMAND_HELP") {
    const help = ApplicationHelpDataSchema.safeParse(result.data)
    return `${commandUsage(result.command, help.success ? help.data.topic : undefined)}\n`
  }
  const unreadable = unreadableLocalRunView(result)
  if (unreadable !== undefined) return `${unreadable}\n`
  if (result.command === "external") {
    const external = renderExternalRun(result.data)
    if (external !== undefined) return external
  }
  if (result.command === "setup" && result.status === "success") {
    const setup = CodexSkillSetupResultSchema.safeParse(result.data)
    if (setup.success) {
      const data = setup.data
      return `${[
        `Goppi Codex assessment skill: ${data.outcome}`,
        `Project path: ${printableText(data.path)}`,
        "Codex discovery: not verified by this filesystem command.",
        data.next_invocation === null
          ? "The matching skill file is absent; other skills and Codex settings were left untouched."
          : `Next: invoke ${data.next_invocation} in Codex. If it is not visible, start a new Codex conversation.`,
        "This command started 0 verifier processes and made 0 model or provider calls.",
      ].join("\n")}\n`
    }
  }
  if (result.command === "evalset") {
    const generated = z
      .object({
        schema: z.literal("goppi.evalset_generation_output.v1"),
        state: z.enum(["proposal_ready_for_human_review", "incomplete"]),
        generation_path: z.string(),
        spec_path: z.string().optional(),
        invalid_fields: z.array(z.string()),
        unresolved: z.array(z.string()),
        next_command: z.string().nullable(),
      })
      .passthrough()
      .safeParse(result.data)
    if (generated.success) {
      const data = generated.data
      return `${[
        `Evalset generation: ${data.state}`,
        `Private generation record: ${printableText(data.generation_path)}`,
        ...(data.spec_path === undefined
          ? []
          : [`Private proposed spec: ${printableText(data.spec_path)}`]),
        ...(data.invalid_fields.length === 0
          ? []
          : [`Invalid fields: ${data.invalid_fields.map(printableText).join(", ")}`]),
        ...(data.unresolved.length === 0
          ? []
          : [`Unresolved: ${data.unresolved.map(printableText).join(", ")}`]),
        "No case was approved, sealed or executed. Review the proposal and verifier independently.",
        data.next_command === null
          ? "Next: repair the task context or selected tool output, then generate again."
          : `Next: ${data.next_command}`,
      ].join("\n")}\n`
    }
    const authoringExchange = z
      .object({
        schema: z.enum([
          "goppi.evalset_authoring_exchange_export_result.v1",
          "goppi.evalset_authoring_exchange_verify_result.v1",
        ]),
        state: z.enum(["draft_pending_review", "evalset_approved"]),
        draft_digest: z.string(),
        manifest_digest: z.string(),
        output: z.string().optional(),
      })
      .passthrough()
      .safeParse(result.data)
    if (authoringExchange.success) {
      const data = authoringExchange.data
      return `${[
        `Evalset authoring exchange: ${data.state}`,
        ...(data.output === undefined ? [] : [`Output: ${printableText(data.output)}`]),
        `Draft digest: ${data.draft_digest}`,
        `Manifest digest: ${data.manifest_digest}`,
        data.output === undefined
          ? "Offline verification checks public bindings; it cannot independently recompute the private draft digest."
          : "The private draft was checked locally; its split salt and private expected material were not exported.",
        "Approval covers the existing evalset review only; performance criteria are not separately sealed.",
        "Content consistency does not establish independent provenance or reviewer identity.",
      ].join("\n")}\n`
    }
    const exchangeExport = OperatorAnswerExchangeExportResultSchema.safeParse(result.data)
    if (exchangeExport.success) {
      const data = exchangeExport.data
      return `${[
        "Assessment exchange exported",
        `Output: ${printableText(data.output)}`,
        `Assessment: ${printableText(data.assessment_id)}`,
        `Terminal status: ${data.terminal_status}`,
        `Subjects: ${data.subject_count}`,
        `Manifest: ${data.manifest_digest}`,
        "Source-local authentication: checked against the stored assessment and local integrity key.",
        "Portable verification: not established by export; verify the output directory separately.",
        "Producer execution and independent provenance were not established.",
        "Human review remains required; merge and revert are not authorized.",
      ].join("\n")}\n`
    }
    const exchangeVerification = OperatorAnswerExchangeVerifyResultSchema.safeParse(result.data)
    if (exchangeVerification.success) {
      const data = exchangeVerification.data
      return `${[
        "Assessment exchange content closure valid",
        `Terminal status: ${data.terminal_status}`,
        `Subjects: ${data.subject_count}`,
        `Manifest: ${data.manifest_digest}`,
        data.privacy_status === "private_defaults_match"
          ? "Privacy defaults: observed owner and modes match the export defaults."
          : "Privacy warning: observed owner or modes differ from the export defaults.",
        "Portable verification: content-only self-consistency established for the five-file closure.",
        "Source-local authentication: not independently reverified; no project integrity key was used.",
        "Producer execution, independent provenance, verifier correctness, and result quality were not established.",
        "A fully fabricated canonical closure can also pass this check.",
        "Human review remains required; merge and revert are not authorized.",
      ].join("\n")}\n`
    }
    const comparison = OperatorAnswerComparisonResultSchema.safeParse(result.data)
    if (comparison.success) return renderOperatorAnswerComparison(comparison.data)
    const fixtureApproval = FixtureApprovalOutputSchema.safeParse(result.data)
    if (fixtureApproval.success) return renderFixtureApproval(fixtureApproval.data)
  }
  if (result.command === "assessment") {
    const paired = z
      .object({
        schema: z.enum([
          "goppi.external_paired_seal_result.v1",
          "goppi.external_paired_capture_result.v1",
          "goppi.external_paired_report.v1",
        ]),
      })
      .passthrough()
      .safeParse(result.data)
    if (paired.success) {
      const data = paired.data
      if (data.schema === "goppi.external_paired_seal_result.v1")
        return `External paired plan sealed: ${printableText(String(data["id"]))}. Submit each planned answer before grading. Evidence grade: external submission. Human review required.\n`
      if (data.schema === "goppi.external_paired_capture_result.v1")
        return `External answer captured: ${printableText(String(data["case_id"]))}, ${printableText(String(data["arm"]))}, repeat ${data["repeat_index"]}. No verdict disclosed.\n`
      const counts = data["counts"] as Record<string, number>
      const costs = data["cost_declarations"] as Record<string, number>
      // Only the report of a plan with a `repo_head` case has these counts and the lines below.
      const repoHead = ExternalPairedRepoHeadViewSchema.safeParse(data)
      const failures = repoHead.success
        ? `; build failures: ${counts["build_failure"]}; infrastructure failures: ${counts["infrastructure_failure"]}`
        : ""
      return (
        `External paired grading complete. Evidence grade: external submission. Grader isolation: ${data["grader_isolation"]}. Observed (pass or fail): ${counts["observed"]}; missing: ${counts["missing"]}; format errors: ${counts["format_error"]}; no value from the grader: ${counts["grader_failure"]}${failures}. Submitted slots with a declared cost: ${costs["declared"]}; with no cost: ${costs["no_cost"]}. Human review required. Use the JSON report's common_input with eosa statistics-paired.\n` +
        [
          ...externalPairedResultLines(data["rows"], { hasRepoHeadCase: repoHead.success }),
          ...(repoHead.success ? externalPairedRepoHeadLines(repoHead.data) : []),
          ...externalToolComparisonLines(data["tool_comparison"]),
        ]
          .map((line) => `${line}\n`)
          .join("")
      )
    }
    const reviewedExport = ReviewedAnswerExchangeExportResultSchema.safeParse(result.data)
    if (reviewedExport.success) {
      const data = reviewedExport.data
      return `${[
        "Reviewed assessment exchange exported",
        `Assessment: ${printableText(data.assessment_id)}`,
        `Terminal status: ${data.terminal_status}; subjects: ${data.subject_count}`,
        `Manifest: ${data.manifest_digest}`,
        "Local source and review chain: authenticated with the existing project integrity key.",
        "No verifier, model, provider credential resolver or grant was used during export.",
        "The retained answer appears only as a salted commitment; its contents, digest and length stay outside this exchange.",
        "The salt is as sensitive as the answer: alone or with this exchange, it lets anyone test guesses about a short or templated answer. Never send it with the exchange; keep it with the retained answer for a reader authorized to see that answer.",
        "Human review is required. Independent provenance, result correctness and operational authority are not established.",
        "Next: verify the exchange closure and, separately, the retained answer with its salt before inspecting structural actions.",
      ].join("\n")}\n`
    }
    const reviewedVerification = ReviewedAnswerExchangeVerificationResultSchema.safeParse(
      result.data,
    )
    if (reviewedVerification.success) {
      const data = reviewedVerification.data
      return `${[
        "Reviewed assessment exchange valid",
        `Terminal status: ${data.terminal_status}; subjects: ${data.subject_count}`,
        `Manifest: ${data.manifest_digest}`,
        `Source check: ${data.source_check}`,
        `Privacy defaults: ${data.privacy_status}`,
        ...(data.source_salt_privacy_status === "not_checked"
          ? []
          : [`Salt privacy defaults: ${data.source_salt_privacy_status}`]),
        "This proves self-consistent content only, which anyone can produce: compare the manifest digest with the one the exporter reported, through a channel you trust.",
        "Local source and review declarations were claimed by the exporter, not independently reauthenticated here.",
        "Independent provenance, result correctness and operational authority are not established; human review remains required.",
        data.next_action === "check_retained_source"
          ? "Next: check the separately retained answer with --source and its private salt directory with --source-salt."
          : "Next: inspect structural actions alongside the separately retained answer and its domain authority.",
      ].join("\n")}\n`
    }
    const authoring = AssessmentAuthoringCommandOutputSchema.safeParse(result.data)
    if (authoring.success) {
      const data = authoring.data
      return `${[
        `Reviewed answer assessment authored: ${printableText(data.assessment_id)}`,
        "State: pending human review; ready for assessment: no; assessment started: no.",
        `Private case spec: ${printableText(data.case_spec_path)}`,
        `Private worksheet: ${printableText(data.worksheet_path)}`,
        `Private declaration template: ${printableText(data.declaration_template_path)}`,
        "Producer claim: unknown/unverified; no original producer was inferred.",
        "This command started 0 verifier processes and made 0 model or provider calls.",
        "Next: a person must inspect the private review material in a separate local terminal outside the agent transcript, then complete the declaration. This output does not approve or execute the assessment.",
      ].join("\n")}\n`
    }
    const preparation = AssessmentPreparationCommandOutputSchema.safeParse(result.data)
    if (preparation.success) {
      const data = preparation.data
      return `${[
        `Reviewed answer assessment prepared: ${printableText(data.assessment_id)}`,
        "State: pending human review; ready for assessment: no; assessment started: no.",
        `Private worksheet: ${printableText(data.worksheet_path)}`,
        `Private declaration template: ${printableText(data.declaration_template_path)}`,
        `Review material covers: ${data.review_scope.join(", ")}`,
        "Verifier authority: trusted local CommonJS code, not sandboxed; it may access local files and networks. External activity is not observed.",
        "Producer claim: unknown/unverified; no original producer was inferred.",
        "This command started 0 verifier processes and made 0 model or provider calls.",
        `Next: ${printableText(data.next_command)}`,
      ].join("\n")}\n`
    }
    const review = AssessmentReviewCommandOutputSchema.safeParse(result.data)
    if (review.success) {
      const data = review.data
      return `${[
        `Reviewed answer assessment approved for execution: ${printableText(data.assessment_id)}`,
        "State: ready for assessment; assessment started: no.",
        `Reviewer declaration: ${printableText(data.reviewer_id)} (operator supplied; identity not authenticated).`,
        `Case review: ${data.case_review.reused ? "reused" : "new"}; ${printableText(data.case_review.reviewer_id)} at ${data.case_review.decided_at} (identity not authenticated).`,
        `This answer review declared: ${data.review_scope.join(", ")}`,
        "The declaration is retrospective: the subject answer was seen before this decision.",
        `External exposure: ${data.external_exposure}.`,
        "Verifier authority acknowledged: trusted local CommonJS code is not sandboxed and may access local files and networks; external activity is not observed.",
        "This command started 0 verifier processes and made 0 model or provider calls.",
        `Next: ${printableText(data.next_command)}`,
      ].join("\n")}\n`
    }
    try {
      return renderAssessmentReviewMaterial(
        parseAssessmentReviewMaterialCommandOutput(result.data).review_material,
      )
    } catch (cause) {
      if (!(cause instanceof z.ZodError)) throw cause
    }
    try {
      return renderOfflineAssessment(parseOfflineAssessmentCommandOutput(result.data))
    } catch (cause) {
      if (!(cause instanceof z.ZodError) || result.status === "success") throw cause
    }
  }
  if (result.command === "baseline") {
    const activity = renderBaselineVerifierActivity(result.data)
    if (activity !== undefined) return activity
  }
  if (result.command === "baseline" && result.status === "refused") {
    const record = renderBaselineDiscovery(result.data)
    if (record !== undefined) return `${finishedRunFailure(result)}${record}`
  }
  if (result.command === "baseline" && result.status === "success") {
    const baseline = renderBaselineDiscovery(result.data)
    return (
      baseline ??
      "Baseline summary unavailable. Inspect stored state with goppi baseline inspect --run '<alias>' --json.\n"
    )
  }
  if (
    result.command === "run" &&
    result.status === "success" &&
    result.code === "COMMAND_COMPLETED"
  ) {
    const staged = ExternalStagedVerificationSchema.safeParse(result.data)
    if (staged.success)
      return `External staged exchange verified: ${printableText(staged.data.import_id)}. Rows: ${staged.data.row_count}; unsupported trajectory units: ${staged.data.unsupported_units}. ${staged.data.stages.map((item) => `${printableText(item.stage)} ${printableText(item.classification ?? item.not_run_reason ?? "not_run")}`).join("; ")}. Content closure is valid. Source authentication and external execution were not independently observed. Held-out evidence cannot confirm a change.\n`
    const external = ExternalPairedVerificationSchema.safeParse(result.data)
    if (external.success)
      return `External paired exchange verified: ${printableText(external.data.import_id)}. Rows: ${external.data.row_count}; unsupported trajectory units: ${external.data.unsupported_units}. Configured outcome origin: ${external.data.outcome_origin}. Actual origins: ${external.data.origin_counts.transcribed} transcribed, ${external.data.origin_counts.recomputed} recomputed, ${external.data.origin_counts.not_evaluated} not evaluated; transcription coverage: ${external.data.origin_counts.transcription_coverage}. Content closure is valid. External execution and reviewer identity are not observed by Goppi. Human review is required.\n`
    const storageInspection = ObservationStorageInspectionViewSchema.safeParse(result.data)
    if (storageInspection.success) return renderObservationStorageInspection(storageInspection.data)
    const closure = LegacyTerminalClosureOutputSchema.safeParse(result.data)
    if (closure.success) return renderLegacyTerminalClosure(closure.data)
    const baselineExport = BaselineRunExportResultSchema.safeParse(result.data)
    if (baselineExport.success) return renderBaselineRunExport(baselineExport.data)
  }
  if (result.command === "run" && result.status === "refused" && result.code === "COMMAND_FAILED") {
    const baselineFailure = BaselineExchangeStorageFailureSchema.safeParse(result.data)
    if (baselineFailure.success) {
      const code = baselineFailure.data.storage_code
      return `${[
        `goppi run: refused (${code}, exit ${result.exit_code})`,
        `Next: ${BASELINE_EXCHANGE_REMEDIATION[code]}`,
      ].join("\n")}\n`
    }
    if (PairedExportSaltFailureSchema.safeParse(result.data).success)
      return `${[
        `goppi run: refused (PAIRED_EXPORT_SALT_OUTPUT_INVALID, exit ${result.exit_code})`,
        `Next: ${PAIRED_EXPORT_SALT_OUTPUT_REMEDIATION}`,
      ].join("\n")}\n`
    const refusedExchange = PairedExchangeFailureSchema.safeParse(result.data)
    if (refusedExchange.success)
      return `${[
        `goppi run: refused (${refusedExchange.data.storage_code}, exit ${result.exit_code})`,
        `Next: ${refusedExchange.data.remediation}`,
      ].join("\n")}\n`
    const modelsDiffer = PairedExportResponseModelsFailureSchema.safeParse(result.data)
    if (modelsDiffer.success)
      return `${[
        `goppi run: refused (${modelsDiffer.data.storage_code}, exit ${result.exit_code})`,
        responseModelExportRefusalReason(modelsDiffer.data.response_model),
        `Next: ${modelsDiffer.data.remediation}`,
      ].join("\n")}\n`
    const selectedModelChanged = PairedExportSelectedModelFailureSchema.safeParse(result.data)
    if (selectedModelChanged.success)
      return `${[
        `goppi run: refused (${selectedModelChanged.data.storage_code}, exit ${result.exit_code})`,
        selectedModelExportRefusalReason(selectedModelChanged.data.selected_model),
        `Next: ${selectedModelChanged.data.remediation}`,
      ].join("\n")}\n`
  }
  const pairedExport = PairedRunExportResultSchema.safeParse(result.data)
  if (pairedExport.success) {
    const data = pairedExport.data
    return `${[
      "Paired run exchange complete",
      `Format: ${data.format}`,
      `Output: ${printableText(data.output)}`,
      `Paired results: ${printableText(data.paired_output)}`,
      `Trajectory: ${printableText(data.trajectory.output)}`,
      `Retained trajectory rows: ${data.trajectory.availability_counts.retained}/${data.row_count}`,
      `Rows: ${data.row_count}`,
      `Manifest: ${data.manifest_digest}`,
      ...splitSaltLines(data.split_salt, "export"),
      ...(data.format === "v1"
        ? []
        : [
            `Assignment commitment: ${data.assignment_binding.assignment_commitment}`,
            "Assignment salt: written outside the exchange. Keep it private and never send it with the exchange; with the exchange it lets its holder test guesses about unexported case IDs.",
          ]),
      ...(data.format === "v3" ? [`Analysis plan: ${data.analysis_plan_digest}`] : []),
      ...withExportNote(runResponseModelLines(data.response_model)),
      ...selectedModelExportWarningLines(data.selected_model),
      "Private review artifact: case and verifier identifiers may be sensitive.",
      "Human review remains required; merge and revert are not authorized.",
    ].join("\n")}\n`
  }
  const pairedVerification = PairedRunVerificationResultSchema.safeParse(result.data)
  if (pairedVerification.success) {
    const data = pairedVerification.data
    return `${[
      "Paired exchange content closure valid",
      `Format: ${data.format}`,
      ...(data.cycle_status === undefined ? [] : [`Cycle status: ${data.cycle_status}`]),
      `Rows: ${data.row_count}`,
      `Manifest: ${data.manifest_digest}`,
      data.privacy_status === "private_defaults_match"
        ? "Privacy defaults: observed owner and modes match the export defaults."
        : "Privacy warning: observed owner or modes differ from the export defaults.",
      `Input: ${printableText(data.input)}`,
      `Trajectory: ${data.trajectory.status}`,
      ...(data.trajectory.availability_counts === null
        ? []
        : [
            `Retained trajectory rows: ${data.trajectory.availability_counts.retained}/${data.row_count}`,
          ]),
      "The selected portable content and cross-links are self-consistent.",
      "Private source-to-projection binding was not independently verified; metadata may remain sensitive.",
      "The source-local HMAC, exporter, provider, verifier correctness, case representativeness, and causal improvement were not independently established.",
      "A fully fabricated canonical closure can also pass this check.",
      "Human review remains required; merge and revert are not authorized.",
    ].join("\n")}\n`
  }
  const commonPaired = z
    .object({
      schema: z.enum([
        "goppi_eosa.paired_binary_common_report.v1",
        "goppi_eosa.paired_binary_common_report.v3",
      ]),
      source: z.object({
        kind: z.enum(["operator_supplied", "verified_goppi_exchange"]),
        authentication: z.literal("not_independently_verified"),
      }),
      result: z.object({
        state: z.enum(["measured", "not_measured"]),
        reason: z.string().nullable(),
        // Only v3 has this list. Its first entry is `reason`.
        reasons: z.array(z.string()).optional(),
        counts: z.object({
          planned_cases: z.number().int(),
          complete_cases: z.number().int(),
          missing_cases: z.number().int(),
        }),
        effect: z.number().nullable(),
        interval: z.object({ low: z.number(), high: z.number(), level: z.number() }).nullable(),
        test: z.object({ p_value: z.number(), test_decision: z.string() }).nullable(),
      }),
    })
    .passthrough()
    .safeParse(result.data)
  if (commonPaired.success) {
    const { source, result: statistical } = commonPaired.data
    const reasons = statistical.reasons ?? [statistical.reason].filter((item) => item !== null)
    return `${[
      `Optional paired statistics: ${statistical.state}${reasons.length === 0 ? "" : ` (${reasons.join(", ")})`}`,
      `Source: ${source.kind}; authentication not independently verified.`,
      `Cases: ${statistical.counts.complete_cases}/${statistical.counts.planned_cases} complete; ${statistical.counts.missing_cases} missing.`,
      ...(statistical.effect === null
        ? []
        : [`Candidate minus baseline effect: ${statistical.effect}`]),
      ...(statistical.interval === null
        ? []
        : [
            `Percentile interval (${statistical.interval.level}): [${statistical.interval.low}, ${statistical.interval.high}]. With few cases, it does not guarantee the stated level.`,
          ]),
      ...(statistical.test === null
        ? []
        : [
            `Two-sided sign-flip p-value: ${statistical.test.p_value}; ${statistical.test.test_decision}.`,
          ]),
      "This result is advisory. Human review is required; merge and execution are not authorized.",
    ].join("\n")}\n`
  }
  const executionState = ExecutionStateSchema.safeParse(result.data)
  if (executionState.success) {
    const state = executionState.data
    return `${[
      `Run: ${state.run_alias}`,
      `Result record: ${state.result_record}`,
      `Quality decision: ${state.decision ?? "not available"}`,
      "New attempts started by this query: 0",
      // "no" has one cause today, a run other fixed programs began; another cause needs its own line.
      state.resume_possible === "no"
        ? "Resume: no; other fixed programs began this run. Finish it with the goppi that started it, or evaluate the same plan under a new run alias."
        : `Resume: ${state.resume_possible}`,
      "Process activity and cleanup: unknown",
      `Prior charges: ${state.may_have_charged}; billing settlement not observed`,
      "Deployment not observed; merge not authorized.",
    ].join("\n")}\n`
  }
  const nativeProfile = NativeProfileInfoSchema.safeParse(result.data)
  if (nativeProfile.success) return renderNativeProfileInfo(nativeProfile.data)
  const baselinePlanDraft = BaselineDiscoveryPlanAuthoringV2Schema.safeParse(result.data)
  if (baselinePlanDraft.success) return renderBaselinePlanDraft(baselinePlanDraft.data)
  const nativeBaselineProfile = NativeBaselineProfileInfoSchema.safeParse(result.data)
  if (nativeBaselineProfile.success)
    return renderNativeBaselineProfileInfo(nativeBaselineProfile.data)
  const claudeProfile = NativeClaudeProfileInfoSchema.safeParse(result.data)
  if (claudeProfile.success) return renderNativeClaudeProfileInfo(claudeProfile.data)
  const claudeAccountProfile = NativeClaudeAccountProfileInfoSchema.safeParse(result.data)
  if (claudeAccountProfile.success)
    return renderNativeClaudeAccountProfileInfo(claudeAccountProfile.data)
  const evalsetInspection = EvalsetInspectionDataSchema.safeParse(result.data)
  if (evalsetInspection.success) {
    const data = evalsetInspection.data
    return `${[
      "Approved evaluation set",
      `Draft digest: ${data.draft_digest}`,
      `Evalset digest: ${data.evalset_digest}`,
      `Approval receipt: ${data.approval_receipt_digest}`,
      `Assignment digest: ${data.assignment_digest}`,
      `Explore cases (${data.explore_case_ids.length}):`,
      ...data.explore_case_ids.map((caseId) => `  ${JSON.stringify(caseId)}`),
      "Use explore:<id> for proposal regression case references.",
    ].join("\n")}\n`
  }
  // The project inspection and the plan check have no CLI command; their first line is the
  // headline of the MCP tool's agent result.
  const inspection = InspectProjectResultDataSchema.safeParse(result.data)
  if (inspection.success) {
    const data = inspection.data
    return `${[
      `Project: ${data.project.state}. Execution readiness: ${data.execution_readiness}. Evaluation tool available: ${data.capabilities.evaluation_available}. Reasons: ${data.reason_codes.join(", ")}.`,
      ...data.checks.map((check) => `${check.status.toUpperCase()} ${check.code}`),
    ].join("\n")}\n`
  }
  const planCheck = ValidatePlanResultDataSchema.safeParse(result.data)
  if (planCheck.success) {
    const data = planCheck.data
    const evaluate = data.next_actions.find((next) => next.action === "evaluate")
    const piCode = data.reason_codes.find(isPiInstallationCode)
    return `${[
      piCode === undefined
        ? `Plan ${data.requested_plan}: valid=${data.valid}; execution readiness ${data.execution_readiness}. Reasons: ${data.reason_codes.join(", ")}.`
        : piCode === "NATIVE_PI_RUNTIME_CHANGED"
          ? `Plan ${data.requested_plan}: not checked, because a Pi file changed while Goppi read it (${piCode}). Wait until other package installations are complete, then make the same call again.`
          : `Plan ${data.requested_plan}: not checked, because Goppi cannot use a Pi installation (${piCode}). A person must install Pi.`,
      ...data.checks.map((check) => `${check.status.toUpperCase()} ${check.code}`),
      ...(data.remediation === undefined ? [] : [`Remediation: ${data.remediation}`]),
      ...(evaluate === undefined
        ? []
        : [
            `Suggested evaluation alias: ${evaluate.arguments.run_alias}; explicit user decision required.`,
          ]),
    ].join("\n")}\n`
  }
  const runList = RunListResultDataSchema.safeParse(result.data)
  if (runList.success) {
    const data = runList.data
    const lines = [`Stored runs: ${data.items.length} (${data.assessment_status})`]
    for (const item of data.items) {
      lines.push(
        `${item.run_alias}: ${item.storage_state}; assessment ${item.assessment_status}; ${describeRunActivity(item.storage_state)}`,
      )
      if (item.reason_codes.length > 0) lines.push(`  Evidence: ${item.reason_codes.join(", ")}`)
    }
    if (data.items.length === 0) {
      lines.push(
        data.assessment_status === "complete"
          ? "No stored runs found."
          : "Run inventory is incomplete; no verified entries can be displayed.",
      )
      if (data.assessment_status === "complete") lines.push(storedEvidenceRoutingGuide())
      if (data.next_actions.some((action) => action.action === "try"))
        lines.push("Next: goppi try --human (synthetic local example, not a real evaluation).")
    }
    if (data.reason_codes.length > 0) lines.push(`Notes: ${data.reason_codes.join(", ")}`)
    if (data.next_cursor !== undefined)
      lines.push(`Next page: goppi run list --cursor ${data.next_cursor} --human`)
    else if (data.items[0] !== undefined)
      lines.push(`Inspect: goppi run show --run ${data.items[0].run_alias} --human`)
    // The complete guide above names these commands only for an empty and complete list.
    if (data.items.length > 0 || data.assessment_status !== "complete")
      lines.push(...externalRecordRoutes())
    return `${lines.join("\n")}\n`
  }
  const runGet = GetRunResultDataUnionSchema.safeParse(result.data)
  if (runGet.success) {
    const data = runGet.data
    const lines = [
      `Stored run: ${data.reservation?.run_alias ?? "unavailable"}; ${data.storage_state}; assessment ${data.assessment_status}; ${describeRunActivity(data.storage_state)}`,
    ]
    if (data.reason_codes.length > 0) lines.push(`Evidence: ${data.reason_codes.join(", ")}`)
    if (data.evidence_refs.length > 0) {
      lines.push("Evidence locations to inspect (project-relative):")
      lines.push(...data.evidence_refs.map((reference) => `  ${printableText(reference)}`))
      lines.push(
        "These paths are inspection pointers, not proof of valid content or execution provenance.",
      )
    }
    lines.push("Command authority: human review required; merge and revert not authorized.")
    const comparison = ComparisonViewSchema.safeParse(data.view)
    const view = HumanLocalRunViewSchema.safeParse(data.view)
    if (comparison.success) lines.unshift(renderLocalRun(comparison.data).trimEnd())
    else if (view.success) lines.push(renderLocalRun(view.data).trimEnd())
    else if (data.storage_state === "missing") lines.push("No stored run matches this alias.")
    else if (data.remediation) lines.push(data.remediation)
    else if (data.reason_codes.includes("run_fixed_program_changed"))
      lines.push(
        `This run was started by a goppi whose fixed programs differ from this one's, so it cannot be resumed without mixing them in one comparison. Finish it with the goppi that started it, or evaluate the same plan under a new run alias; inspect possible prior charges first with goppi run state --run ${data.reservation?.run_alias ?? "<alias>"} --human.`,
      )
    else if (data.reason_codes.includes("inventory_coverage_unavailable"))
      lines.push(
        "This run cannot safely be resumed. Preserve .goppi and the local integrity key; inspect possible prior charges before choosing any new run.",
      )
    else if (data.storage_state === "invalid")
      lines.push(
        "No verified completed report is available. The stored evidence could not be verified, so no conclusion is available. Preserve the original files and integrity key and inspect prior charges before another run.",
      )
    else
      lines.push(
        "No verified completed report is available. Inspect the stored evidence before deciding whether to resume.",
      )
    if (
      data.storage_state === "missing" &&
      data.next_actions.some((action) => action.action === "list_runs")
    ) {
      lines.push(storedEvidenceRoutingGuide())
      lines.push("Next: goppi run list --human")
    }
    lines.push(...resumeLines(data.next_actions, data.reservation?.backend))
    if (data.schema === "goppi.run_get_result.v2") {
      const { attempt_diagnostics: diagnostics } = data
      // The run above already shows the same provider errors.
      const shown = view.success && view.data.provider_errors !== undefined
      lines.push(
        ...renderAttemptDiagnostics(
          shown && diagnostics.status === "available"
            ? { ...diagnostics, provider_errors: undefined }
            : diagnostics,
          view.success ? view.data.request_api : undefined,
          view.success ? view.data.input_types : undefined,
        ),
      )
    }
    return `${lines.join("\n")}\n`
  }
  const bundle = DiagnoseRunResultDataSchema.safeParse(result.data)
  if (bundle.success) {
    return `${renderDiagnosticBundle(bundle.data).join("\n")}\n`
  }
  const doctor =
    result.command === "doctor" ? HumanDoctorDataSchema.safeParse(result.data) : undefined
  if (doctor?.success) {
    const lines = [`goppi doctor: ${result.status} (exit ${result.exit_code})`]
    for (const check of doctor.data.checks) {
      lines.push(`${check.status.toUpperCase()} ${check.code}`)
      if (check.remediation_command !== undefined) {
        lines.push(`  remediation: ${check.remediation_command}`)
      }
      if (check.fix_guide !== undefined) lines.push(`  guidance: ${check.fix_guide}`)
    }
    return `${lines.join("\n")}\n`
  }
  const costScore = CostScoreReportViewSchema.safeParse(result.data)
  if (costScore.success) return costScore.data.markdown
  const localRun = CurrentLocalRunViewSchema.safeParse(result.data)
  if (localRun.success) return `${finishedRunFailure(result)}${renderLocalRun(localRun.data)}`
  const proposalDraft = ProposalDraftResultSchema.safeParse(result.data)
  if (proposalDraft.success) return renderProposalDraft(proposalDraft.data)
  const pairedPlanDraft = PairedPlanDraftResultSchema.safeParse(result.data)
  if (pairedPlanDraft.success) return renderPairedPlanDraft(pairedPlanDraft.data)
  const localOutput = HumanLocalOutputSchema.safeParse(result.data)
  if (localOutput.success) return renderLocalOutput(localOutput.data)
  const localFailure = HumanLocalFailureSchema.safeParse(result.data)
  if (localFailure.success) {
    const fields = localFailure.data.invalid_fields
    const lines = [
      ...(localFailure.data.message === undefined
        ? []
        : [`ERROR: ${printableText(localFailure.data.message)}`]),
      isPiInstallationCode(localFailure.data.failure_code)
        ? `ERROR: ${localFailure.data.failure_code}`
        : `goppi ${result.command}: ${result.status} (${localFailure.data.failure_code})`,
      ...(fields === undefined || fields.length === 0
        ? []
        : [`Invalid fields: ${fields.map(printableText).join(", ")}`]),
      `Remediation: ${localFailure.data.remediation}`,
    ]
    return `${lines.join("\n")}\n`
  }
  const remediationCandidate =
    (result.command === "doctor" || result.command === "report") &&
    result.status !== "success" &&
    typeof result.data === "object" &&
    result.data !== null
      ? Reflect.get(result.data, "remediation")
      : undefined
  const remediation = typeof remediationCandidate === "string" ? remediationCandidate : undefined
  return `goppi ${result.command}: ${result.status} (${result.code}, exit ${result.exit_code})\n${remediation === undefined ? "" : `Remediation: ${remediation}\n`}`
}

/** Why a run that is finished and recorded failed, printed before the record. */
function finishedRunFailure(result: ApplicationCommandResult): string {
  const failure =
    result.status === "refused" ? HumanLocalFailureSchema.safeParse(result.data) : undefined
  if (failure?.success !== true) return ""
  const { failure_code: code, message, remediation } = failure.data
  return `ERROR: ${printableText(message ?? code)}\nRemediation: ${remediation}\n`
}

/** The refusal of a command that found no usable Pi, which the CLI also reports as an error. */
export function piInstallationRefusal(
  result: ApplicationCommandResult,
): Readonly<{ code: PiInstallationCode; remediation: string }> | undefined {
  const failure = HumanLocalFailureSchema.safeParse(result.data)
  return failure.success && isPiInstallationCode(failure.data.failure_code)
    ? { code: failure.data.failure_code, remediation: failure.data.remediation }
    : undefined
}

function renderProposalDraft(data: ProposalDraftResult): string {
  const lines = [`goppi propose draft: ${data.draft_status}`, `Run: ${printableText(data.run)}`]
  if (data.draft_status === "created" || data.draft_status === "existing_preserved") {
    lines.push(
      `Case: ${printableText(data.case_id)}; authenticated result: ${data.source_result_digest}`,
      `Private draft: ${printableText(data.output_path)}`,
      `Import readiness: ${data.import_readiness}; review and complete ${data.review_fields.join(", ")}.`,
      "The draft does not assert cause, improvement, provider attribution, or approval. Existing authored bytes were preserved if present.",
    )
  } else if (data.draft_status === "case_choice_required") {
    lines.push(
      `Recorded binary-false cases (not yet artifact-verified): ${data.recorded_binary_false_case_ids.map(printableText).join(", ")}`,
      "Choose one case; no draft was written.",
    )
  } else if (data.draft_status === "no_recorded_binary_failure") {
    lines.push("The complete recorded index has no binary-false case; no draft was written.")
  } else {
    lines.push(
      "The result has no complete outcome index; provide an exact explore case after inspection. No draft was written.",
    )
  }
  lines.push(`Next: ${printableText(data.next_command)}`)
  return `${lines.join("\n")}\n`
}

function renderPairedPlanDraft(data: PairedPlanDraftResult): string {
  return `${[
    `goppi config plan draft: ${data.draft_status}`,
    `Plan: ${printableText(data.plan_id)}; proposal: ${data.proposal_digest}`,
    `Authenticated baseline result: ${data.source_result_digest}; case: ${printableText(data.case_id)}`,
    `Private worksheet: ${printableText(data.output_path)}`,
    `Repeats: ${data.repeats}. Required review fields: ${data.review_fields.join(", ")}.`,
    `Nominal paired-binary method: ${data.analysis_method}; interval: ${data.interval_method}.`,
    "This draft did not read credentials, run a model, create execution authority, or seal a plan. Existing policy edits were preserved if present.",
    printableText(data.next_action),
  ].join("\n")}\n`
}

function renderOperatorAnswerComparison(data: OperatorAnswerComparisonResult): string {
  const lines = [
    "Descriptive comparison only",
    `Baseline assessment: ${printableText(data.baseline_assessment_id)} (${data.baseline_terminal_status})`,
    `Candidate assessment: ${printableText(data.candidate_assessment_id)} (${data.candidate_terminal_status})`,
    `Audit state: ${data.comparison_state}`,
    "Both stored sources were locally authenticated. Producer execution and control-label truth were not authenticated; control answer bytes were not cross-checked.",
  ]
  if (data.comparison_state === "not_comparable") {
    lines.push(
      `Not comparable: ${data.mismatch_reasons.join(", ")}. No case rows or counts were aligned.`,
    )
  } else {
    lines.push(`Subject cases: ${data.subject_case_denominator}`)
    if (data.comparison_state === "diagnostic_only")
      lines.push(
        `Diagnostic only: ${data.diagnostic_reasons.join(", ")}. Complete binary-pair denominator: unavailable (not zero). Binary-pair summary unavailable.`,
      )
    const transitions = data.transition_matrix.flatMap((row, baselineIndex) =>
      row.flatMap((count, candidateIndex) =>
        count === 0
          ? []
          : [
              `${data.disposition_order[baselineIndex]} → ${data.disposition_order[candidateIndex]}: ${count}`,
            ],
      ),
    )
    const transitionLabel =
      data.comparison_state === "diagnostic_only"
        ? "Diagnostic case transitions (baseline → candidate; stored states only, not effect pairs)"
        : "Nonzero case transitions (baseline → candidate)"
    lines.push(`${transitionLabel}: ${transitions.join("; ")}`)
    if (data.comparison_state === "eligible_descriptive")
      lines.push(
        `Binary-complete pairs: ${data.complete_pair_denominator}; both true ${data.binary_cells.one_to_one}, true→false ${data.binary_cells.one_to_zero}, false→true ${data.binary_cells.zero_to_one}, both false ${data.binary_cells.zero_to_zero}.`,
      )
  }
  lines.push(
    `Effect: not measured (${data.effect_reason}); no analysis policy, treatment identity or independent provenance was verified.`,
  )
  lines.push("Human review remains required; merge and revert are not authorized.")
  return `${lines.join("\n")}\n`
}

function renderOfflineAssessment(output: AnyOfflineAssessmentCommandOutput): string {
  const reviewed = output.schema === "goppi.reviewed_answer_assessment_command.v1"
  const view = output.assessment
  const counts = view.counts
  const controls = view.controls
  const status = view.terminal_status ?? view.view_state
  const interpretation =
    view.view_state === "activity_unknown"
      ? "Stored activity is unresolved; Goppi cannot establish which submitted answers were verified."
      : controls.controls_matched < controls.controls_planned
        ? "Verifier controls did not qualify; submitted answers were not graded."
        : counts.submissions_provided === 0
          ? "No subject answers were provided; Goppi ran only the verifier controls."
          : view.terminal_status === "partial_operational"
            ? "Goppi attempted local answer evaluation; some verifier work did not complete."
            : "Goppi locally evaluated submitted answers with its trusted verifier."
  const lines = [
    `${reviewed ? "Reviewed answer assessment" : "Offline answer assessment"}: ${printableText(view.assessment_id)} (${status})`,
    renderAssessmentInvocation(output.invocation),
    `Submitted source: ${printableText(view.producer_claim.id)} ${printableText(view.producer_claim.version)} (operator-declared; execution not authenticated)`,
    reviewed
      ? `Controls: ${controls.controls_matched}/${controls.controls_planned} matched; expectations are authenticated to the reviewed case inventory and apply only to those exact examples.`
      : `Controls: ${controls.controls_matched}/${controls.controls_planned} matched; expectations are operator-declared and match only those exact examples.`,
    `Cases: ${counts.cases_planned} planned, ${counts.submissions_provided} provided, ${counts.cases_not_provided} not provided.`,
    `Verifier: ${counts.binary_true} true, ${counts.binary_false} false, ${counts.unknown} unknown, ${counts.indeterminate} indeterminate, ${counts.operational_failure} operational failures, ${counts.not_started} not started.`,
  ]
  if (counts.count_scope === "authenticated_prefix")
    lines.push("Counts cover only the authenticated stored prefix; remaining activity is unknown.")
  const attention = view.cases.filter((row) => row.disposition !== "verifier_binary_true")
  for (const row of attention.slice(0, 8))
    lines.push(`  ${printableText(row.case_id)}: ${row.disposition} (${row.reason_code})`)
  if (attention.length > 8)
    lines.push(`  ${attention.length - 8} more case rows need review; use --json for every case.`)
  lines.push(
    `Stored assessment: ${interpretation}`,
    ...(reviewed
      ? [
          "Review authority: operator_declaration_unverified_identity; reviewer_identity_authenticated: false.",
        ]
      : []),
    "Goppi did not observe or authenticate the claimed producer execution.",
    "The trusted local verifier may access files or networks; its external activity was not observed.",
    "Human review is required; merge and revert are not authorized.",
    `Next: ${renderAssessmentGuidance(view)}`,
  )
  return `${lines.join("\n")}\n`
}

function renderAssessmentReviewMaterial(
  packet: AssessmentReviewMaterialCommandOutput["review_material"],
): string {
  const lines = [
    "PRIVATE HUMAN REVIEW MATERIAL — contains exact instructions, hidden material, controls, verifier source, and selected answer.",
    `Assessment: ${printableText(packet.assessment_id)}`,
    `Worksheet: ${printableText(packet.worksheet.path)} (${packet.worksheet.content_digest})`,
    `Case inventory: ${printableText(packet.case_source.inventory_id)}`,
    `Inventory digest: ${packet.case_source.inventory_digest}`,
    `Private closure binding tag: ${packet.case_source.private_closure_tag}`,
    `Case: ${printableText(packet.case.case_id)}`,
    ...(packet.existing_case_review === null
      ? ["Existing case review: none; this review will create one."]
      : [
          `Existing case review: ${printableText(packet.existing_case_review.reviewer_id)} at ${packet.existing_case_review.decided_at} (identity not authenticated; receipt ${packet.existing_case_review.review_receipt_tag}).`,
          `Existing case-review exposure: answer seen ${packet.existing_case_review.subject_answer_seen_before_decision}; external ${packet.existing_case_review.external_exposure}. This is the case review, not this answer's review.`,
        ]),
    `Instruction (exact JSON string): ${printableJsonString(packet.case.instruction)}`,
    `Private material (exact JSON string): ${printableJsonString(packet.case.private_material)}`,
    `Source: ${packet.case.source.kind} ${printableJsonString(packet.case.source.reference)}`,
    `Source claim digest: ${packet.case.source.claim_digest}`,
  ]
  for (const [index, control] of packet.case.controls.entries()) {
    lines.push(
      `Control ${index + 1}: ${printableText(control.control_id)}`,
      `  Assistant output (exact JSON string): ${printableJsonString(control.assistant_output)}`,
      `  Assistant output UTF-8 base64: ${control.assistant_output_utf8_base64}`,
      `  Expected binary: ${control.expected_binary}`,
      `  Output digest: ${control.output_digest}`,
    )
  }
  lines.push(
    `Verifier: ${printableText(packet.verifier.verifier_id)} (${packet.verifier.outcome}, ${packet.verifier.protocol})`,
    `Verifier source (exact JSON string): ${printableJsonString(packet.verifier.verifier_body)}`,
    `Verifier source digest: ${packet.verifier.source_digest}`,
    `Verifier profile identity digest: ${packet.verifier.profile_identity_digest}`,
    `Verifier identity digest: ${packet.verifier.verifier_identity_digest}`,
    `Selected answer path (exact JSON string): ${printableJsonString(packet.selected_final_answer.source_path)}`,
    `Selected answer text (exact JSON string): ${printableJsonString(packet.selected_final_answer.text)}`,
    `Selected answer raw UTF-8 base64: ${packet.selected_final_answer.raw_bytes_base64}`,
    `Selected answer raw SHA-256: ${packet.selected_final_answer.raw_sha256}`,
    `Selected answer bytes: ${packet.selected_final_answer.source_byte_length}`,
    `Selected answer decoded identity: ${packet.selected_final_answer.decoded_string_identity}`,
    `Selected answer decode profile: ${packet.selected_final_answer.decode_profile}`,
    `Private capture digest: ${packet.selected_final_answer.private_capture_digest}`,
    `Resources: timeout ${packet.resources.workload_timeout_ms} ms; termination grace ${packet.resources.termination_grace_ms} ms; stdout ${packet.resources.stdout_bytes} bytes; stderr ${packet.resources.stderr_bytes} bytes.`,
    `Producer claim: ${printableText(packet.producer_claim.id)} ${printableText(packet.producer_claim.version)} (unverified).`,
    "Verifier authority: trusted local CommonJS code, not sandboxed; it may access local files and networks. Goppi injects no model credentials and does not observe external verifier activity.",
    "For a reused case review, inspect its prior evidence and leave case-review-only flags false unless you independently checked those facts again. Review this answer, its mapping, resources and verifier authority before completing the declaration template.",
    `Next: goppi assessment review --assessment ${printableText(packet.assessment_id)} --declaration <private-project-relative-json>`,
  )
  return `${lines.join("\n")}\n`
}

function renderAssessmentGuidance(view: AnyOfflineAssessmentCommandOutput["assessment"]): string {
  if (view.next_command !== null) return printableText(view.next_command)
  switch (view.next_action) {
    case "review_terminal_evidence":
      return "Review the stored case outcomes and limitations with a human; no further CLI action is implied."
    case "investigate_unresolved_activity":
      return "Stop automated judgment, preserve the stored prefix, and investigate unresolved activity before any new assessment."
    default:
      throw new Error("OFFLINE_ASSESSMENT_GUIDANCE_INVALID")
  }
}

function renderAssessmentInvocation(
  invocation: AnyOfflineAssessmentCommandOutput["invocation"],
): string {
  const starts = invocation.verifier_process_starts
  switch (invocation.mode) {
    case "completed_replay":
      return "This invocation replayed authenticated completed evidence; started 0 local verifier processes."
    case "read_only_inspection":
      return "This invocation inspected stored assessment evidence; started 0 local verifier processes."
    case "new_assessment": {
      const coverage =
        starts.completeness === "complete"
          ? `${starts.observed} local verifier process starts observed; ${starts.observed_not_started} dispatches confirmed not started.`
          : `At least ${starts.observed} local verifier process starts observed; ${starts.observed_not_started} dispatches confirmed not started; ${starts.unresolved} start statuses unresolved.`
      return `This invocation created a new assessment. ${coverage}`
    }
  }
}

function renderLegacyTerminalClosure(
  data: z.infer<typeof LegacyTerminalClosureOutputSchema>,
): string {
  return `${[
    "Terminal evidence closure written",
    `Closure: ${data.closure_id}`,
    `Archive root: ${printableText(data.archive_root)}`,
    `Files: ${data.entries.length}`,
    "Private: contains the split salt, harness snapshots and raw execution records; keep with .goppi private material, never in shared or sync folders",
  ].join("\n")}\n`
}

/** The exchange files cannot carry the names, so the person who sends them must. */
function withExportNote(lines: readonly string[]): readonly string[] {
  return lines.length === 0 ? [] : [...lines, RESPONSE_MODEL_EXPORT_NOTE]
}

function renderBaselineRunExport(data: z.infer<typeof BaselineRunExportResultSchema>): string {
  const scope =
    data.manifest.schema === "goppi.baseline_case_exchange.manifest.v2"
      ? "Scope: baseline arm, approved explore cases; scope.json carries case, family, source-kind, verifier, and digest labels; no paired effect is claimed."
      : "Scope: baseline arm, explore cases only; the validated manifest has no scope.json, so approved case metadata is unavailable; no paired effect is claimed."
  return `${[
    "Baseline evidence exchange complete",
    `Output: ${printableText(data.output)}`,
    ...("run" in data ? [baselineExportedRunLine(data.run)] : []),
    `Rows: ${data.rows}`,
    `Manifest: ${data.manifest.content_digest}`,
    ...("split_salt" in data ? splitSaltLines(data.split_salt, "export") : []),
    scope,
    ...("response_model" in data
      ? withExportNote(baselineResponseModelLines(data.response_model))
      : []),
    "Inspect export.json to determine whether private answer bodies were included.",
  ].join("\n")}\n`
}

/** "Exchange complete" above it is about the export, so this line says what the run was. */
function baselineExportedRunLine(run: BaselineExportedRun): string {
  const counts = `${run.observed_cases} of ${run.planned_cases} planned cases observed, ${run.missing} missing`
  if (run.status === "complete") return `Baseline run: complete; ${counts}.`
  const cause = run.stop === undefined ? "" : `, ${run.stop.cause}`
  return `Baseline run: partial (${run.terminal_reason}${cause}); ${counts}. ${PARTIAL_ROWS_NOTE}`
}

function renderObservationStorageInspection(
  data: z.infer<typeof ObservationStorageInspectionViewSchema>,
): string {
  return `${[
    `Canonical observation storage inspection: ${data.complete ? "complete" : "incomplete"}`,
    ...(data.complete ? [] : [`Reason: ${printableText(data.reason ?? "unknown")}`]),
    data.complete
      ? `Unreferenced candidates: ${data.unreferenced_candidates.length}`
      : "Unreferenced candidates: withheld because the bounded inspection did not complete.",
    "Scope: bounded checks of canonical observation storage; publication roots are checked, writer process liveness is not.",
    "Deletion authorized: no; this command does not delete data or authorize deletion.",
  ].join("\n")}\n`
}

function renderBaselinePlanDraft(
  data: z.infer<typeof BaselineDiscoveryPlanAuthoringV2Schema>,
): string {
  const runner = NativePiRunnerSchema.safeParse(data.runner)
  if (!runner.success) {
    return "Baseline plan draft created. Use --json to save and privately review the complete artifact before prepare.\n"
  }
  return `${[
    "goppi config baseline-plan draft: success (read-only)",
    `Plan: ${data.plan_id}; approved draft reference: ${data.approved_draft}`,
    `Model: ${runner.data.model}; verifier digest: ${data.verifier.profile_identity_digest}`,
    ...declaredModelLines(runner.data),
    `Runner attempts: ${data.rollout_budget.max_fresh_runner_attempts}; Pi-reported cost limit: $${data.rollout_budget.max_reported_cost_usd} (not a provider billing cap)`,
    `Resources: timeout ${data.resources.workload_timeout_ms} ms; termination grace ${data.resources.termination_grace_ms} ms; stdout ${data.resources.stdout_bytes} bytes; stderr ${data.resources.stderr_bytes} bytes`,
    `Retention: ${data.retention_profile}; explicit extension entrypoints: ${runner.data.pi_resources.extension_entrypoints.length}`,
    "Verifier source is private and omitted from human output. Use --json or --json-envelope only for a private plan artifact.",
    "Drafting did not inspect the harness, approve or resolve the evalset, prepare a run, create authority, load credentials, execute code, contact a model, or establish billing.",
    "Next: save successful --json output under umask 077, review it privately, then run goppi baseline prepare --spec <private-plan.json> --run <new-alias> --human.",
  ].join("\n")}\n`
}

function declaredModelLines(runner: z.infer<typeof NativePiRunnerSchema>): readonly string[] {
  const prices =
    "declared_model" in runner ? runner.declared_model?.token_prices_usd_per_million : undefined
  const api = sentRequestApi(runner)
  const level = sentThinkingLevel(runner)
  const inputTypes = declaredInputTypes(runner)
  return [
    ...(prices === undefined
      ? []
      : [
          `Declared token prices (US dollars for one million tokens): input ${prices.input}; output ${prices.output}; cache read ${prices.cache_read}; cache write ${prices.cache_write}`,
        ]),
    ...(api === undefined ? [] : [requestApiText(api)]),
    ...(level === undefined ? [] : [thinkingLevelText(level)]),
    ...(inputTypes === undefined ? [] : [inputTypesText(inputTypes)]),
  ]
}

function renderAttemptDiagnostics(
  diagnostics: z.infer<typeof RunAttemptDiagnosticsSchema>,
  api: PiRequestApi | undefined,
  inputTypes: PiInputTypes | undefined,
): readonly string[] {
  if (diagnostics.status === "unavailable") {
    return ["Attempt diagnostics: unavailable; no trustworthy completed result was loaded."]
  }
  if (diagnostics.status === "not_applicable") {
    return ["Attempt diagnostics: not applicable to this completed non-native run."]
  }
  const lines = [
    "Attempt diagnostics: authenticated retained receipt observations; recorded process facts only.",
  ]
  for (const operation of ["runner", "verifier"] as const) {
    const facts = diagnostics.operations[operation]
    const terminals = Object.entries(facts.terminal_counts)
      .map(([terminal, count]) => `${terminal}=${count}`)
      .join(", ")
    lines.push(
      `${operation[0]?.toUpperCase()}${operation.slice(1)} recorded receipts: ${facts.recorded_receipt_count}; terminal facts ${terminals}.`,
    )
    if (facts.nonzero_exit_codes.length > 0) {
      lines.push(
        `  Recorded nonzero exit codes: ${facts.nonzero_exit_codes.map(({ exit_code, count }) => `${exit_code}=${count}`).join(", ")}; other=${facts.other_nonzero_exit_code_count}.`,
      )
    } else if (facts.other_nonzero_exit_code_count > 0) {
      lines.push(`  Other recorded nonzero exit codes: ${facts.other_nonzero_exit_code_count}.`)
    }
    if (facts.signals.length > 0) {
      lines.push(
        `  Recorded signals: ${facts.signals.map(({ signal, count }) => `${signal}=${count}`).join(", ")}; other_or_unspecified=${facts.other_or_unspecified_signal_count}.`,
      )
    } else if (facts.other_or_unspecified_signal_count > 0) {
      lines.push(
        `  Other or unspecified recorded signals: ${facts.other_or_unspecified_signal_count}.`,
      )
    }
    lines.push(`  Recorded transport markers: ${facts.transport_marker_count}.`)
  }
  lines.push(...providerErrorLines(diagnostics.provider_errors, api, inputTypes))
  if (diagnostics.evaluated_evidence.status === "unavailable") {
    lines.push("Evaluated evidence accounting: unavailable; no evaluated stages were recorded.")
  } else {
    const { endpoint_failures: endpoints, missing_units: missing } = diagnostics.evaluated_evidence
    lines.push(
      `Evaluated evidence missing units: ${missing.total}; infra=${missing.by_reason.infra}, verifier_infra=${missing.by_reason.verifier_infra}, exhausted_retries=${missing.by_reason.exhausted_retries}, not_started=${missing.by_reason.not_started}.`,
      `Evaluated evidence endpoint failures: ${endpoints.total}; agent_timeout=${endpoints.by_reason.agent_timeout}, agent_budget=${endpoints.by_reason.agent_budget}, agent_answer=${endpoints.by_reason.agent_answer}.`,
    )
  }
  return lines
}

const SPLIT_SALT_ORIGIN_TEXT = {
  csprng_generated:
    "generated by goppi; kept in this project's private salt record (unauthenticated local state)",
  human_supplied: "supplied in the authoring spec (not generated by goppi)",
  synthetic_fixture_fixed: "fixed by the synthetic fixture spec (public by design)",
} as const satisfies Record<SplitSaltView["origin"], string>

const SPLIT_SALT_LIMITATION_TEXT = {
  split_salt_guessable:
    "Limitation: split_salt_guessable - the split_policy_digest that exports publish lets a reader guess this salt and compute the split of any guessed case ID. A new evaluation set drafted without split_policy.salt gets a generated salt.",
} as const satisfies Record<SplitSaltView["limitations"][number], string>

/**
 * Names where an evaluation set's split salt came from. An export also names the evaluation set,
 * so the line is not read as the v2 assignment salt, and says only that a generated salt stays out
 * of the exchange.
 */
function splitSaltLines(view: SplitSaltView, place: "approval" | "export"): readonly string[] {
  const origin =
    place === "export" && view.origin === "csprng_generated"
      ? "generated by goppi; not in this exchange"
      : SPLIT_SALT_ORIGIN_TEXT[view.origin]
  return [
    `${place === "export" ? "Evaluation-set split salt" : "Split salt"}: ${origin}`,
    ...view.limitations.map((limitation) => SPLIT_SALT_LIMITATION_TEXT[limitation]),
  ]
}

function renderLocalOutput(data: z.infer<typeof HumanLocalOutputSchema>): string {
  const lines = [`goppi ${data.action}: success`]
  if (data.alias !== undefined) lines.push(`Alias: ${data.alias}`)
  if (data.draft_digest !== undefined) lines.push(`Draft digest: ${data.draft_digest}`)
  if (data.proposal_digest !== undefined) lines.push(`Proposal digest: ${data.proposal_digest}`)
  if (data.plan_digest !== undefined) lines.push(`Plan digest: ${data.plan_digest}`)
  if (data.arm_order !== undefined) lines.push(...armOrderLines(data.arm_order))
  if (data.approval_receipt_digest !== undefined)
    lines.push(`Approval receipt: ${data.approval_receipt_digest}`)
  if (data.approval_spec_path !== undefined && data.approval_spec_status !== undefined) {
    lines.push(`Approval worksheet: ${data.approval_spec_path} (${data.approval_spec_status})`)
    lines.push(
      "Review and complete the worksheet before running Next; creation or preservation is not approval.",
    )
  }
  if (data.case_ids !== undefined) lines.push(`Cases: ${data.case_ids.length}`)
  if (data.split_salt_record !== undefined)
    lines.push(`Split salt record: ${data.split_salt_record.replace("_", " ")}`)
  if (data.decision !== undefined) lines.push(`Decision: ${data.decision}`)
  if (data.split_salt !== undefined) lines.push(...splitSaltLines(data.split_salt, "approval"))
  lines.push(...(data.limitations ?? []).map((limitation) => `Limitation: ${limitation}`))
  if (data.planned_exchange_rows !== undefined)
    lines.push(`Planned exchange rows: ${data.planned_exchange_rows}`)
  if (data.next_action_limitation === "case_id_not_cli_addressable")
    lines.push(
      "No plan-draft command is available: this stored case ID cannot round-trip through the CLI. No plan was sealed.",
    )
  if (data.next_command !== undefined) lines.push(`Next: ${data.next_command}`)
  return `${lines.join("\n")}\n`
}

function renderFixtureApproval(data: z.infer<typeof FixtureApprovalOutputSchema>): string {
  return `${[
    "goppi evalset approve: success (synthetic fixture only)",
    `Draft digest: ${data.draft_digest}`,
    `Approval receipt: ${data.receipt_digest}`,
    `Assignment digest: ${data.assignment_digest}`,
    `Decision: ${data.decision}`,
    ...splitSaltLines(data.split_salt, "approval"),
    "Human review: recorded",
  ].join("\n")}\n`
}

function renderLocalRun(data: z.infer<typeof CurrentLocalRunViewSchema>): string {
  if (data.action === "report" && data.markdown !== undefined) return data.markdown
  if (data.schema === "goppi.local_run_view.v7")
    return data.lines.map(printableText).join("\n") + "\n"
  // `effects` holds interval evidence only, which most runs do not have.
  const observed = data.accounting.observed_effect
  // The pairs that are complete can give the best value there is while most pairs are missing.
  const partial =
    data.observed_change === "incomplete" ? "evidence_incomplete" : data.comparison_result_reason
  const effect =
    partial === "evidence_incomplete" || partial === "stage_closed"
      ? LOCAL_RUN_COMPARISON_RESULT_REASONS[partial].text
      : observed?.status === "observed"
        ? `${Number(observed.estimate.toPrecision(4))} (share of passed pairs, candidate minus baseline, in ${observed.stage})`
        : "not measured"
  const compared = showsObservedComparison(data.observed_change)
  const costUsd =
    data.accounting.cost.runner_reported_estimate_usd ??
    data.accounting.cost.pi_reported_estimate_usd
  const costValue =
    data.accounting.cost.status === "measured" && costUsd !== undefined
      ? `${data.accounting.cost.lower_bound === true ? "at least " : ""}${costText(costUsd)}`
      : "not measured"
  const coverage = data.accounting.cost.usage_coverage
  const cost =
    coverage === undefined
      ? costValue
      : `${costValue} (runner usage ${coverage.runner_attempts_with_usage}/${coverage.runner_attempts} observed; ${coverage.runner_attempts_with_unknown_cost} unknown cost; verifier usage ${coverage.verifier_attempts_with_usage}/${coverage.verifier_attempts} observed; ${coverage.partial_usage_attempts} partial usage)`
  const costSource = costSourceText(data.accounting.cost.cost_source)
  const duration =
    data.accounting.duration.status === "measured"
      ? `${data.accounting.duration.milliseconds} ms`
      : "not measured"
  return `${[
    `goppi ${data.action}: ${data.classification} (command completed; quality exit ${data.quality_exit_code})`,
    `Run: ${data.run_alias} (${data.run_id})`,
    ...(data.claude_code === undefined ? [] : [printableText(runCliLine(data.claude_code))]),
    `Pairs: ${data.accounting.paired}; missing: ${data.accounting.missing}`,
    ...(data.repeat_accounting === undefined
      ? []
      : [
          `Runs per task: ${data.repeat_accounting.runs_per_task}; all-repeat pairs: ${data.repeat_accounting.all_complete_pairs}; runner attempts: ${data.repeat_accounting.runner_attempts}; verifier attempts: ${data.repeat_accounting.verifier_attempts}`,
          "Primary inference uses repeat 0 only; additional repeats do not establish confirmation.",
        ]),
    ...localRunPairOutcomeLines(data.accounting.pair_outcomes, {
      observed_change: data.observed_change,
      repeated: data.repeat_accounting !== undefined,
    }),
    `Observed change: ${data.observed_change}`,
    ...localRunComparisonLines(data),
    ...uncheckedModelNameLines(data.request_api),
    ...limitStopLines(data.limit_stops, { compared }),
    ...localRunSelectedModelLines(data),
    ...cutAnswerLines(data.cut_answers, "screen", { compared }),
    ...imageDeliveryLines(data.image_delivery, {
      compared,
      limitStops: data.limit_stops,
      plan: data,
    }),
    ...unplannedImageFailureLines(data.unplanned_image_failures),
    ...providerErrorLines(data.provider_errors, data.request_api, data.input_types),
    GATE_MEASUREMENT_LIMIT,
    `Observed effect: ${effect}`,
    ...(data.criteria === undefined ? [] : formatDeclaredCriteria(data.criteria)),
    ...(data.holdout_exposure === undefined
      ? []
      : formatHoldoutExposureSummary(data.holdout_exposure)),
    ...(data.arm_order === undefined ? [] : armOrderLines(data.arm_order)),
    `${costReporter(data.profile)} cost estimate: ${cost}${costSource === "" ? "" : `; ${costSource}`}`,
    ...unknownCostBudgetLines(data.accounting.cost.unknown_cost_budget),
    ...(data.request_api === undefined ? [] : [requestApiText(data.request_api)]),
    ...(data.thinking_level_sent === undefined
      ? []
      : [thinkingLevelText(data.thinking_level_sent)]),
    ...(data.input_types === undefined ? [] : [inputTypesText(data.input_types)]),
    `${data.backend === "native" ? "Native" : "Docker"}-observed duration: ${duration}`,
    ...(data.evidence_scope === undefined ? [] : localEvidenceScopeLines(data.evidence_scope)),
    privateDataAccessLine(data.private_data_access, { command: "cycle", profile: data.profile }),
    ...(data.stopped_stage === undefined ? [] : stoppedStageLines(data.stopped_stage)),
    ...data.limitations.map((limitation) => `Limitation: ${limitation}`),
    `Next: ${data.next_action}`,
  ].join("\n")}\n`
}

/**
 * Renders the resume guidance a reserved run carries. The machine result has named the plan digest
 * and the alias since the lookup learned to answer "how do I finish this", but a person reading
 * `--human` saw only that no report was available, which is the reader least able to reconstruct
 * the command from a JSON payload.
 *
 * The digest is printed rather than an alias because the reservation is immutable: its identity
 * covers the sealed plan, so resuming under anything else is refused as a conflict. The line says
 * what running it costs, because this is the one next action that spends budget.
 */
function resumeLines(
  nextActions: z.infer<typeof GetRunResultDataSchema>["next_actions"],
  backend: "native" | undefined,
): readonly string[] {
  const resume = nextActions.find((action) => action.action === "evaluate")
  return resume === undefined
    ? []
    : [
        `Next: goppi cycle ${backend === "native" ? "--plan" : "--docker-plan"} ${resume.arguments.plan} --run ${resume.arguments.run_alias}${resume.arguments.for_self_improvement_gate === false ? "" : " --for-self-improvement-gate"} --human`,
        backend === "native"
          ? "This resumes the reserved run and spends local execution and model budget; confirm it is not still executing."
          : "This resumes the reserved run and spends Docker and model budget; confirm it is not still executing.",
      ]
}

function describeRunActivity(storageState: "reserved" | "complete" | "missing" | "invalid") {
  return storageState === "complete"
    ? "activity unknown (stored result complete; process state not observed)"
    : "activity unknown"
}

/**
 * Prints the support bundle as lines a person can paste into a ticket.
 *
 * The redaction sentence is printed rather than summarised, because the reader is deciding whether
 * it is safe to send this somewhere, and a paraphrase is not a basis for that decision.
 */
function renderDiagnosticBundle(
  data: z.infer<typeof DiagnoseRunResultDataSchema>,
): readonly string[] {
  return [
    ...(data.remediation ? [data.remediation] : []),
    `goppi diagnostic bundle: ${data.run_alias}; ${data.storage_state}; assessment ${data.assessment_status}; ${describeRunActivity(data.storage_state)}`,
    `Tool: ${data.tool.name} ${data.tool.version} on Node ${data.tool.node_version} (${data.tool.platform})`,
    `Reasons: ${data.reason_codes.join(", ")}`,
    ...(data.project_config_digest === undefined
      ? ["Project config: unreadable"]
      : [`Project config: ${data.project_config_digest}`]),
    ...(data.run_id === undefined ? [] : [`Run: ${data.run_id}`]),
    ...(data.reservation === undefined
      ? []
      : [
          `Plan: ${data.reservation.plan_digest}`,
          `Execution identity: ${data.reservation.execution_identity_digest}`,
          `Workspace: ${data.reservation.workspace_namespace}`,
          `Baseline snapshot: ${data.reservation.baseline_snapshot_digest}`,
          `Candidate snapshot: ${data.reservation.candidate_snapshot_digest}`,
        ]),
    ...(data.outcome === undefined
      ? []
      : [`Result: ${data.outcome.result_schema}; classification ${data.outcome.classification}`]),
    data.redaction,
  ]
}

export { CLI_ERROR_SCHEMA, CliErrorV2Schema, cliErrorText, guidedCliError } from "./cli-error.js"
