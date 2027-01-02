import { createHash } from "node:crypto"

import { z } from "zod"
import { normalizeSafeIdentifier } from "../binding/safe-identifier.js"
import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import {
  calculateSaltedCommitment,
  SALTED_COMMITMENT_PROFILE,
} from "../content-addressing/salted-commitment.js"
import { Base64Salt32Schema, DigestSchema } from "../contracts/common.js"
import { ProducerBuildObjectSchema, requireOneBuildValue } from "../contracts/producer-build.js"
import { DevelopmentStageSchema, stageStopCode } from "../contracts/stage.js"
import { SplitSaltViewSchema } from "../evalset/split-salt.js"
import { partitionForDevelopmentStage } from "../evalset/stage-partition.js"
import { VerifierIdSchema } from "../evalset/types.js"
import { AnalysisPlanSchema, calculateAnalysisPlanDigest } from "../measurement/analysis-plan.js"
import { COMPARISON_EXCHANGE_MAX_ROWS } from "../measurement/comparison-question-plan-lock.js"
import { calculateRepeatRunId } from "../measurement/repeat-evidence.js"
import { ComparisonSchema, pairedComparisonAnswer } from "./live-execution/comparison-run.js"
import { blanks, comparisonWireSchema, resultWireSchema, stops } from "./paired-result-schema.js"

export const PAIRED_ROW_SCHEMA_V3 = "goppi.paired_run_exchange.row.v3"
export const PAIRED_EXECUTION_SCHEMA_V4 = "goppi.paired_run_exchange.execution.v4"
export const PAIRED_RESULT_FILES = [
  "rows.jsonl",
  "execution.json",
  "schema.json",
  "result.json",
  "manifest.json",
] as const
export const PAIRED_ROW_SCHEMA = "goppi.paired_run_exchange.row.v1" as const
export const PAIRED_EXECUTION_SCHEMA = "goppi.paired_run_exchange.execution.v1" as const
export const PAIRED_ROW_SCHEMA_V2 = "goppi.paired_run_exchange.row.v2" as const
export const PAIRED_EXECUTION_SCHEMA_V2 = "goppi.paired_run_exchange.execution.v2" as const
/** v3 keeps the v2 rows and adds the analysis plan that the source cycle plan sealed. */
export const PAIRED_EXECUTION_SCHEMA_V3 = "goppi.paired_run_exchange.execution.v3" as const
/** Both formats share the manifest: its shape and digest domain did not change. */
export const PAIRED_MANIFEST_SCHEMA = "goppi.paired_run_exchange.manifest.v1" as const
export const PAIRED_PLANNED_STAGES = ["same_batch", "held_in", "held_out"] as const
export const PAIRED_ASSIGNMENT_SALT_SCHEMA = "goppi.paired_run_exchange_assignment_salt.v1" as const
/** The one member of the private salt directory that a v2 export writes beside the exchange. */
export const PAIRED_ASSIGNMENT_SALT_FILE = "assignment-salt.json"
export const PAIRED_ASSIGNMENT_SALT_MAX_FILE_BYTES = 512
const PAIRED_ASSIGNMENT_COMMITMENT_DOMAIN = "goppi:paired-assignment-commitment:v1"
export const PAIRED_FORMAT_SCOPE = "terminal_native_paired_run" as const
export const PAIRED_DATA_FILES = ["rows.jsonl", "execution.json", "schema.json"] as const
export const PAIRED_ALL_FILES = [...PAIRED_DATA_FILES, "manifest.json"] as const
export const PAIRED_MAX_ROWS = COMPARISON_EXCHANGE_MAX_ROWS
export const PAIRED_MAX_OUTPUT_BYTES = 64 * 1_024 * 1_024
export const PAIRED_MAX_EXECUTION_BYTES = 1 * 1_024 * 1_024
export const PAIRED_MAX_SCHEMA_BYTES = 1 * 1_024 * 1_024
export const PAIRED_MAX_MANIFEST_BYTES = 64 * 1_024
const PAIRED_MANIFEST_DIGEST_DOMAIN = "goppi:paired-run-exchange-manifest:v1"
const HISTORICAL_PAIRED_SCHEMA_V1 = Object.freeze({
  bytes: 12_306,
  sha256: "0e76595668255eecea653090b66d9948626fa55a01c2f947c1b5463440fe1c81",
})

export const PairedRunRunnerProfileSchema = z.enum([
  "deterministic_node_conformance",
  "pi_0_84_4",
  "pi_1_3_0",
  "pi_1_8_0",
  "claude_code_2_1_341_native",
])

const ObservedBinaryResultSchema = z
  .object({
    status: z.literal("observed"),
    value_kind: z.literal("binary"),
    verifier_value: z.boolean(),
    scored_value: z.boolean(),
  })
  .strict()
  .readonly()
  .refine((value) => value.verifier_value === value.scored_value)
const ObservedScalarResultSchema = z
  .object({
    status: z.literal("observed"),
    value_kind: z.literal("scalar"),
    verifier_value: z.number().finite(),
    scored_value: z.number().finite(),
  })
  .strict()
  .readonly()
  .refine((value) => value.verifier_value === value.scored_value)
const EndpointResultSchema = z
  .object({
    status: z.literal("endpoint_failure"),
    verifier_value: z.null(),
    scored_value: z.literal(false),
    reason: z.enum(["agent_timeout", "agent_budget", "agent_answer"]),
  })
  .strict()
  .readonly()
const MissingResultSchema = z
  .object({
    status: z.literal("missing"),
    verifier_value: z.null(),
    scored_value: z.null(),
    reason: z.enum(["infra", "verifier_infra", "exhausted_retries", "not_started"]),
  })
  .strict()
  .readonly()
export const PairedRunResultSchema = z.union([
  ObservedBinaryResultSchema,
  ObservedScalarResultSchema,
  EndpointResultSchema,
  MissingResultSchema,
])

export const PairedRunExchangeRowSchema = z
  .object({
    schema: z.literal(PAIRED_ROW_SCHEMA),
    cycle_run_id: DigestSchema,
    stage_run_id: DigestSchema,
    repeat_run_id: DigestSchema,
    stage: DevelopmentStageSchema,
    split: z.enum(["explore", "confirm"]),
    case_id: z.string().min(1),
    arm: z.enum(["baseline", "candidate"]),
    repeat_index: z.number().int().min(0).max(99),
    repeat_proof: z.enum(["v1_primary_only", "v2_attested_repeat"]),
    primary_inference: z.boolean(),
    planned: z.literal(true),
    evidence_digest: DigestSchema,
    trace_digest: DigestSchema,
    evalset_digest: DigestSchema,
    split_policy_digest: DigestSchema,
    assignment_digest: DigestSchema,
    config_digest: DigestSchema,
    verifier: z
      .object({ verifier_id: VerifierIdSchema, verifier_digest: DigestSchema })
      .strict()
      .readonly(),
    result: PairedRunResultSchema,
  })
  .strict()
  .readonly()
  .superRefine(validateRowIdentity)

/** A v1 row whose `assignment_digest` is the export's salted assignment commitment. */
export const PairedRunExchangeRowV2Schema = PairedRunExchangeRowSchema.unwrap()
  .extend({ schema: z.literal(PAIRED_ROW_SCHEMA_V2) })
  .strict()
  .readonly()
  .superRefine(validateRowIdentity)

export const PairedRunExchangeRowV3Schema = PairedRunExchangeRowSchema.unwrap()
  .extend({
    schema: z.literal(PAIRED_ROW_SCHEMA_V3),
    result: z.union([
      ObservedBinaryResultSchema,
      EndpointResultSchema.unwrap()
        .extend({
          reason: z.enum(stops),
        })
        .readonly(),
      MissingResultSchema.unwrap()
        .extend({ reason: z.enum(blanks) })
        .readonly(),
    ]),
  })
  .readonly()
  .superRefine(validateRowIdentity)
export type PairedRunExchangeRowV3 = z.infer<typeof PairedRunExchangeRowV3Schema>
function validateRowIdentity(
  row: Pick<PairedRunExchangeRow, "split" | "stage" | "repeat_proof" | "repeat_index"> &
    Readonly<{ primary_inference: boolean }>,
  context: z.RefinementCtx,
): void {
  if (
    row.split !== partitionForDevelopmentStage(row.stage) ||
    (row.repeat_proof === "v1_primary_only" && (row.repeat_index !== 0 || !row.primary_inference))
  )
    context.addIssue({ code: "custom", message: "paired export row identity mismatch" })
}

const EvaluatedStageSchema = z
  .object({
    execution_status: z.literal("evaluated"),
    stage: DevelopmentStageSchema,
    split: z.enum(["explore", "confirm"]),
    stage_run_id: DigestSchema,
    stage_input_digest: DigestSchema,
    stage_artifact_digest: DigestSchema,
    execution_attestation_digest: DigestSchema,
    measurement_receipt_digest: DigestSchema,
    decision_digest: DigestSchema,
    planned_case_count: z.number().int().positive(),
    authenticated_repeat_count: z.number().int().positive().max(100),
    primary_inference_repeat_index: z.number().int().min(0).max(99),
    exported_row_count: z.number().int().positive(),
  })
  .strict()
  .readonly()

const ClosedStageSchema = z
  .object({
    execution_status: z.literal("closed"),
    stage: DevelopmentStageSchema,
    split: z.enum(["explore", "confirm"]),
    stage_run_id: DigestSchema,
    stage_input_digest: DigestSchema,
    stage_artifact_digest: DigestSchema,
    classification: z.enum(["indeterminate", "rejected"]),
    stop_receipt_digest: DigestSchema,
    stop_reason: z.enum(["partial", "budget", "hard_failure"]),
    reason_code: z.enum(["partial_stage", "budget_stop", "hard_failure"]),
    planned_case_count: z.number().int().positive(),
    authenticated_repeat_count: z.literal(0),
    exported_row_count: z.literal(0),
  })
  .strict()
  .readonly()

export const PairedRunStageSchema = z.discriminatedUnion("execution_status", [
  EvaluatedStageSchema,
  ClosedStageSchema,
])

export const PairedRunExchangeExecutionSchema = z
  .object({
    schema: z.literal(PAIRED_EXECUTION_SCHEMA),
    format_scope: z.literal(PAIRED_FORMAT_SCOPE),
    status: z.literal("complete"),
    source: z
      .object({
        cycle_run_id: DigestSchema,
        cycle_status: z.enum(["completed", "stopped"]),
        result_authentication_tag: DigestSchema,
        plan_digest: DigestSchema,
        proposal_digest: DigestSchema,
        project_config_digest: DigestSchema,
        evalset_digest: DigestSchema,
        split_policy_digest: DigestSchema,
        assignment_digest: DigestSchema,
        execution_identity_digest: DigestSchema,
        baseline_snapshot_digest: DigestSchema,
        candidate_snapshot_digest: DigestSchema,
        runner: z
          .object({
            profile: PairedRunRunnerProfileSchema,
            profile_identity_digest: DigestSchema,
            executable_digest: DigestSchema,
          })
          .strict()
          .readonly(),
        verifier: z
          .object({
            profile_identity_digest: DigestSchema,
            executable_digest: DigestSchema,
            protocol: z.literal("json_stdio_v2"),
          })
          .strict()
          .readonly(),
      })
      .strict()
      .readonly(),
    stages: z.array(PairedRunStageSchema).min(1).max(3).readonly(),
    counts: z
      .object({
        stage_artifact_count: z.number().int().min(1).max(3),
        evaluated_stage_count: z.number().int().min(0).max(3),
        closed_stage_count: z.number().int().min(0).max(1),
        planned_stage_case_count_total: z.number().int().positive(),
        authenticated_repeat_count_total: z.number().int().nonnegative(),
        row_count: z.number().int().nonnegative().max(PAIRED_MAX_ROWS),
      })
      .strict()
      .readonly(),
    claims: z
      .object({
        local_result_authentication_checked: z.literal(true),
        subordinate_content_and_crosslinks_checked: z.literal(true),
        outcome_harness_binding: z.enum([
          "not_applicable_no_evaluated_stages",
          "v1_not_reverified",
          "v2_verified_against_patch_manifest",
        ]),
        independently_regraded: z.literal(false),
        model_contacted_by_exporter: z.literal(false),
        network_contacted_by_exporter: z.literal(false),
        source_project_modified_by_exporter: z.literal(false),
        approval_created_by_exporter: z.literal(false),
      })
      .strict()
      .readonly(),
    authority: z
      .object({
        human_review: z.literal("required"),
        merge_authorized: z.literal(false),
        revert_authorized: z.literal(false),
      })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly()
  .superRefine(validateExecutionShape)

/**
 * Why a planned stage was never run: the cycle stopped at an earlier stage. `advanceCycle`
 * (application/cycle/state-machine.ts) ends a cycle after an evaluated stage whose acceptance
 * decision is rejected or indeterminate, and after a closed stage, whose stop receipt reason
 * (measurement/receipts.ts) is partial, budget or hard_failure. A native partial stop is, for
 * example, an instruction the runner cannot represent, a transport outage or failure limit, an
 * unavailable runner or verifier, or unknown prior paid usage (live-execution/arm-execution.ts); a
 * budget stop is an exhausted rollout budget. `--pause-after` leaves a paused run that is not
 * terminal, which export refuses, so no value names it.
 */
const PairedNotRunReasonSchema = z.enum([
  "earlier_stage_rejected",
  "earlier_stage_indeterminate",
  "earlier_stage_partial_stop",
  "earlier_stage_budget_stop",
  "earlier_stage_hard_failure",
])
export type PairedNotRunReason = z.infer<typeof PairedNotRunReasonSchema>

/** Names the salted commitment construction, so no consumer compares it with a plain digest. */
export const PairedAssignmentBindingSchema = z
  .object({ commitment_profile: z.literal(SALTED_COMMITMENT_PROFILE) })
  .strict()
  .readonly()

const DeclaredIdentifierSchema = z
  .string()
  .min(1)
  .max(128)
  .refine((value) => normalizeSafeIdentifier(value) === value, "unsafe runner declaration")
const PiRunnerDeclarationSchema = z
  .object({
    provider: DeclaredIdentifierSchema,
    model: DeclaredIdentifierSchema,
    thinking_level: DeclaredIdentifierSchema,
    thinking_level_source: z.enum(["plan", "runner_default"]),
    profile: z.enum(["pi_0_84_4", "pi_1_3_0", "pi_1_8_0"]),
    identity_assurance: z.literal("declared"),
  })
  .strict()
  .readonly()
/** The declarations that the base schema has. */
const BaseRunnerDeclarationSchema = z.union([
  z
    .object({
      provider: z.null(),
      model: z.null(),
      thinking_level: z.null(),
      thinking_level_source: z.null(),
      profile: z.literal("deterministic_node_conformance"),
      identity_assurance: z.literal("declared"),
    })
    .strict()
    .readonly(),
  PiRunnerDeclarationSchema,
  z
    .object({
      provider: z.literal("claude_code"),
      model: DeclaredIdentifierSchema,
      thinking_level: z.null(),
      thinking_level_source: z.null(),
      profile: z.literal("claude_code_2_1_341_native"),
      identity_assurance: z.literal("declared"),
    })
    .strict()
    .readonly(),
])
/**
 * The runner the sealed plan declares, copied from it: a self-report, not provider authentication.
 * The deterministic conformance runner calls no model, so it declares none.
 *
 * `not_sent` means that Goppi put no thinking level in the request. It does not mean that the model
 * did no reasoning: a Pi extension in the harness can add a level that Goppi does not know.
 */
const PairedRunnerDeclarationSchema = z.union([
  ...BaseRunnerDeclarationSchema.options,
  PiRunnerDeclarationSchema.unwrap()
    .extend({ thinking_level: z.null(), thinking_level_source: z.literal("not_sent") })
    .strict()
    .readonly(),
])
export type PairedRunnerDeclaration = z.infer<typeof PairedRunnerDeclarationSchema>

const RecordedProducerBuildSchema = ProducerBuildObjectSchema.extend({
  record_state: z.literal("recorded"),
  identity_assurance: z.literal("self_reported"),
})
  .strict()
  .readonly()
  .superRefine(requireOneBuildValue)
const UnrecordedProducerBuildSchema = z
  .object({
    record_state: z.literal("not_recorded"),
    package_name: z.null(),
    package_version: z.null(),
    build_digest: z.null(),
    build_digest_unavailable_reason: z.null(),
    identity_assurance: z.null(),
  })
  .strict()
  .readonly()
export const PairedStageBuildSchema = z.discriminatedUnion("record_state", [
  RecordedProducerBuildSchema,
  UnrecordedProducerBuildSchema,
])
export type PairedStageBuild = z.infer<typeof PairedStageBuildSchema>

const EvaluatedStageV2Schema = EvaluatedStageSchema.unwrap()
  .extend({
    planned: z.literal(true),
    not_run_reason: z.null(),
    classification: z.enum(["screened", "confirmed", "indeterminate", "rejected"]),
    stage_build: PairedStageBuildSchema,
  })
  .strict()
  .readonly()
const ClosedStageV2Schema = ClosedStageSchema.unwrap()
  .extend({
    planned: z.literal(true),
    not_run_reason: z.null(),
    decision_digest: z.null(),
    stage_build: PairedStageBuildSchema,
  })
  .strict()
  .readonly()
const NotRunStageV2Schema = z
  .object({
    execution_status: z.literal("not_run"),
    stage: DevelopmentStageSchema,
    split: z.enum(["explore", "confirm"]),
    planned: z.literal(true),
    not_run_reason: PairedNotRunReasonSchema,
    classification: z.literal("not_evaluated"),
    decision_digest: z.null(),
    planned_case_count: z.number().int().positive(),
    authenticated_repeat_count: z.literal(0),
    exported_row_count: z.literal(0),
    stage_build: z.null(),
  })
  .strict()
  .readonly()
const PairedRunStageV2Schema = z.discriminatedUnion("execution_status", [
  EvaluatedStageV2Schema,
  ClosedStageV2Schema,
  NotRunStageV2Schema,
])

const ExecutionV1ObjectSchema = PairedRunExchangeExecutionSchema.unwrap()
/**
 * Every planned stage, with the producer's classification of each, and an assignment digest that is
 * the export's salted commitment rather than the plain digest of the case-to-split assignment.
 */
export const PairedRunExchangeExecutionV2Schema = ExecutionV1ObjectSchema.extend({
  schema: z.literal(PAIRED_EXECUTION_SCHEMA_V2),
  export_build: RecordedProducerBuildSchema,
  source: ExecutionV1ObjectSchema.shape.source
    .unwrap()
    .extend({
      assignment_binding: PairedAssignmentBindingSchema,
      split_salt: SplitSaltViewSchema,
      runner_declaration: PairedRunnerDeclarationSchema,
    })
    .strict()
    .readonly(),
  stages: z.array(PairedRunStageV2Schema).length(PAIRED_PLANNED_STAGES.length).readonly(),
  counts: z
    .object({
      stage_artifact_count: z.number().int().min(1).max(3),
      evaluated_stage_count: z.number().int().min(0).max(3),
      closed_stage_count: z.number().int().min(0).max(1),
      not_run_stage_count: z.number().int().min(0).max(2),
      planned_stage_case_count_total: z.number().int().positive(),
      authenticated_repeat_count_total: z.number().int().nonnegative(),
      row_count: z.number().int().nonnegative().max(PAIRED_MAX_ROWS),
    })
    .strict()
    .readonly(),
})
  .strict()
  .readonly()
  .superRefine(validateExecutionShapeV2)

const ExecutionV2ObjectSchema = PairedRunExchangeExecutionV2Schema.unwrap()
/**
 * The v2 execution document with the analysis plan its source cycle plan sealed before any stage
 * ran. The digest is recomputed from the plan; it is a copy of a sealed declaration, not a result.
 */
export const PairedRunExchangeExecutionV3Schema = ExecutionV2ObjectSchema.extend({
  schema: z.literal(PAIRED_EXECUTION_SCHEMA_V3),
  source: ExecutionV2ObjectSchema.shape.source
    .unwrap()
    .extend({ analysis_plan: AnalysisPlanSchema, analysis_plan_digest: DigestSchema })
    .strict()
    .readonly(),
})
  .strict()
  .readonly()
  .superRefine((value, context) => {
    validateExecutionShapeV2(value, context)
    if (
      value.source.analysis_plan_digest !== calculateAnalysisPlanDigest(value.source.analysis_plan)
    )
      context.addIssue({ code: "custom", message: "analysis plan digest mismatch" })
  })

/** The two documents with only the runner declarations of the base schema. */
const BaseExecutionV2Schema = ExecutionV2ObjectSchema.extend({
  source: ExecutionV2ObjectSchema.shape.source
    .unwrap()
    .extend({ runner_declaration: BaseRunnerDeclarationSchema })
    .strict()
    .readonly(),
})
  .strict()
  .readonly()
const ExecutionV3ObjectSchema = PairedRunExchangeExecutionV3Schema.unwrap()
const BaseExecutionV3Schema = ExecutionV3ObjectSchema.extend({
  source: ExecutionV3ObjectSchema.shape.source
    .unwrap()
    .extend({ runner_declaration: BaseRunnerDeclarationSchema })
    .strict()
    .readonly(),
})
  .strict()
  .readonly()

const removeDecision = { classification: true, decision_digest: true } as const
const StageV4Schema = z.discriminatedUnion("execution_status", [
  EvaluatedStageV2Schema.unwrap().omit(removeDecision).readonly(),
  ClosedStageV2Schema.unwrap().omit(removeDecision).readonly(),
  NotRunStageV2Schema.unwrap()
    .omit(removeDecision)
    .extend({
      not_run_reason: z.enum([
        "earlier_stage_not_passed",
        "earlier_stage_partial_stop",
        "earlier_stage_budget_stop",
        "earlier_stage_hard_failure",
      ]),
    })
    .readonly(),
])
export const PairedRunExchangeExecutionV4Schema = ExecutionV2ObjectSchema.extend({
  schema: z.literal(PAIRED_EXECUTION_SCHEMA_V4),
  source: ExecutionV2ObjectSchema.shape.source.unwrap().omit({ cycle_status: true }).readonly(),
  stages: z.array(StageV4Schema).length(3).readonly(),
  comparison: ComparisonSchema,
})
  .readonly()
  .superRefine(validateExecutionShapeV4)
export type PairedRunExchangeExecutionV4 = z.infer<typeof PairedRunExchangeExecutionV4Schema>

const AssignmentSaltSchema = z
  .object({
    schema: z.literal(PAIRED_ASSIGNMENT_SALT_SCHEMA),
    assignment_commitment: DigestSchema,
    salt: Base64Salt32Schema,
  })
  .strict()
  .readonly()

const FileSchema = z
  .object({
    path: z.enum(PAIRED_DATA_FILES),
    sha256: DigestSchema,
    bytes: z.number().int().nonnegative(),
  })
  .strict()
  .readonly()

export const PairedRunExchangeManifestSchema = z
  .object({
    schema: z.literal(PAIRED_MANIFEST_SCHEMA),
    format_scope: z.literal(PAIRED_FORMAT_SCOPE),
    status: z.literal("complete"),
    source_result_authentication_tag: DigestSchema,
    source_plan_digest: DigestSchema,
    row_count: z.number().int().nonnegative().max(PAIRED_MAX_ROWS),
    files: z.array(FileSchema).length(3).readonly(),
    content_digest: DigestSchema,
  })
  .strict()
  .readonly()
  .superRefine((manifest, context) => {
    const { content_digest: _digest, ...payload } = manifest
    if (
      manifest.files.some((file, index) => file.path !== PAIRED_DATA_FILES[index]) ||
      manifest.content_digest !== calculatePairedManifestDigest(payload)
    )
      context.addIssue({ code: "custom", message: "paired export manifest mismatch" })
  })

export type PairedRunExchangeRow = z.infer<typeof PairedRunExchangeRowSchema>
export type PairedRunExchangeExecution = z.infer<typeof PairedRunExchangeExecutionSchema>
export type PairedRunExchangeRowV2 = z.infer<typeof PairedRunExchangeRowV2Schema>
export type PairedRunExchangeExecutionV2 = z.infer<typeof PairedRunExchangeExecutionV2Schema>
export type PairedRunExchangeExecutionV3 = z.infer<typeof PairedRunExchangeExecutionV3Schema>
export type PairedRunStageV2 = z.infer<typeof PairedRunStageV2Schema>
export type PairedRunExchangeManifest = z.infer<typeof PairedRunExchangeManifestSchema>
type AnyPairedRow = PairedRunExchangeRow | PairedRunExchangeRowV2 | PairedRunExchangeRowV3
type AnyPairedExecution =
  | PairedRunExchangeExecutionV4
  | PairedRunExchangeExecution
  | PairedRunExchangeExecutionV2
  | PairedRunExchangeExecutionV3
export type PairedExchangeBytes = Readonly<{
  "rows.jsonl": Buffer
  "execution.json": Buffer
  "schema.json": Buffer
  "manifest.json": Buffer
}>

export function pairedExchangeSchemaDocument() {
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $defs: {
      row: z.toJSONSchema(PairedRunExchangeRowSchema),
      execution: z.toJSONSchema(PairedRunExchangeExecutionSchema),
      manifest: z.toJSONSchema(PairedRunExchangeManifestSchema),
    },
    files: {
      "rows.jsonl": { each_line: { $ref: "#/$defs/row" } },
      "execution.json": { $ref: "#/$defs/execution" },
      "manifest.json": { $ref: "#/$defs/manifest", completion_marker: true },
    },
  }
}

export function pairedExchangeSchemaBytes(): Buffer {
  return canonicalBytes(pairedExchangeSchemaDocument())
}

/**
 * v2 and v3 have two schemas each. An exchange has the extended one only if it contains a value
 * that the base one refuses, so equal content always has equal bytes.
 */
const SCHEMA_VARIANTS = ["base", "extended"] as const
export type PairedExchangeSchemaVariant = (typeof SCHEMA_VARIANTS)[number]

const SALTED_EXECUTION_SCHEMAS = {
  [PAIRED_EXECUTION_SCHEMA_V2]: {
    base: BaseExecutionV2Schema,
    extended: PairedRunExchangeExecutionV2Schema,
  },
  [PAIRED_EXECUTION_SCHEMA_V3]: {
    base: BaseExecutionV3Schema,
    extended: PairedRunExchangeExecutionV3Schema,
  },
} as const
type SaltedExecutionSchemaId = keyof typeof SALTED_EXECUTION_SCHEMAS

function saltedExchangeSchemaBytes(
  id: SaltedExecutionSchemaId,
  variant: PairedExchangeSchemaVariant,
): Buffer {
  return canonicalBytes({
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $defs: {
      row: z.toJSONSchema(PairedRunExchangeRowV2Schema),
      execution: z.toJSONSchema(SALTED_EXECUTION_SCHEMAS[id][variant]),
      manifest: z.toJSONSchema(PairedRunExchangeManifestSchema),
    },
    files: {
      "rows.jsonl": { each_line: { $ref: "#/$defs/row" } },
      "execution.json": { $ref: "#/$defs/execution" },
      "manifest.json": { $ref: "#/$defs/manifest", completion_marker: true },
    },
  })
}

export function pairedExchangeSchemaBytesV2(variant: PairedExchangeSchemaVariant): Buffer {
  return saltedExchangeSchemaBytes(PAIRED_EXECUTION_SCHEMA_V2, variant)
}

export function pairedExchangeSchemaBytesV3(variant: PairedExchangeSchemaVariant): Buffer {
  return saltedExchangeSchemaBytes(PAIRED_EXECUTION_SCHEMA_V3, variant)
}

export function isSupportedPairedExchangeSchemaBytesV2(bytes: Buffer): boolean {
  return SCHEMA_VARIANTS.some((variant) => bytes.equals(pairedExchangeSchemaBytesV2(variant)))
}

export function isSupportedPairedExchangeSchemaBytesV3(bytes: Buffer): boolean {
  return SCHEMA_VARIANTS.some((variant) => bytes.equals(pairedExchangeSchemaBytesV3(variant)))
}

/** The one `schema.json` that an exchange with this execution document has. */
export function pairedExchangeSchemaBytesFor(
  execution: PairedRunExchangeExecutionV2 | PairedRunExchangeExecutionV3,
): Buffer {
  const { success } = BaseRunnerDeclarationSchema.safeParse(execution.source.runner_declaration)
  return saltedExchangeSchemaBytes(execution.schema, success ? "base" : "extended")
}

export function isSupportedPairedExchangeSchemaBytes(bytes: Buffer): boolean {
  if (bytes.equals(pairedExchangeSchemaBytes())) return true
  return (
    bytes.byteLength === HISTORICAL_PAIRED_SCHEMA_V1.bytes &&
    createHash("sha256").update(bytes).digest("hex") === HISTORICAL_PAIRED_SCHEMA_V1.sha256
  )
}

export function pairedRowsBytes(
  rows: readonly AnyPairedRow[],
  maxBytes = PAIRED_MAX_OUTPUT_BYTES,
): Buffer {
  if (rows.length === 0) return Buffer.alloc(0)
  const chunks: string[] = []
  let bytes = 0
  for (const row of rows) {
    const line = `${canonicalJson(row)}\n`
    bytes += Buffer.byteLength(line)
    if (bytes > maxBytes) throw new RangeError("PAIRED_EXCHANGE_ROWS_LIMIT")
    chunks.push(line)
  }
  return Buffer.from(chunks.join(""))
}

export function pairedExecutionBytes(execution: AnyPairedExecution): Buffer {
  return canonicalBytes(execution)
}

export function pairedManifestBytes(manifest: PairedRunExchangeManifest): Buffer {
  return canonicalBytes(manifest)
}

export function calculatePairedManifestDigest(payload: unknown): string {
  return calculateLengthPrefixedSha256([PAIRED_MANIFEST_DIGEST_DOMAIN, canonicalJson(payload)])
}

export function pairedFileClaim<const Path extends string>(path: Path, bytes: Buffer) {
  return {
    path,
    sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    bytes: bytes.byteLength,
  }
}

export function validatePairedExchangeClosure(input: {
  rows: readonly PairedRunExchangeRow[]
  execution: PairedRunExchangeExecution
  manifest: PairedRunExchangeManifest
  bytes: PairedExchangeBytes
}): void {
  const rows = input.rows.map((row) => PairedRunExchangeRowSchema.parse(row))
  const execution = PairedRunExchangeExecutionSchema.parse(input.execution)
  const manifest = PairedRunExchangeManifestSchema.parse(input.manifest)
  const currentSchemaBytes = pairedExchangeSchemaBytes()
  const schemaIsCurrent = input.bytes["schema.json"].equals(currentSchemaBytes)
  if (!schemaIsCurrent && !isSupportedPairedExchangeSchemaBytes(input.bytes["schema.json"]))
    throw new TypeError("PAIRED_EXCHANGE_SCHEMA_UNSUPPORTED")
  if (!schemaIsCurrent && execution.source.runner.profile === "pi_1_8_0")
    throw new TypeError("PAIRED_EXCHANGE_SCHEMA_PROFILE_MISMATCH")
  validateParsedClosure(rows, execution, manifest, input.bytes)
}

/** A v2 closure has exactly the schema bytes that its execution document selects. */
export function validatePairedExchangeClosureV2(input: {
  rows: readonly PairedRunExchangeRowV2[]
  execution: PairedRunExchangeExecutionV2
  manifest: PairedRunExchangeManifest
  bytes: PairedExchangeBytes
}): void {
  const rows = input.rows.map((row) => PairedRunExchangeRowV2Schema.parse(row))
  const execution = PairedRunExchangeExecutionV2Schema.parse(input.execution)
  const manifest = PairedRunExchangeManifestSchema.parse(input.manifest)
  if (!input.bytes["schema.json"].equals(pairedExchangeSchemaBytesFor(execution)))
    throw new TypeError("PAIRED_EXCHANGE_SCHEMA_UNSUPPORTED")
  validateParsedClosure(rows, execution, manifest, input.bytes)
}

/** A v3 closure has v2 rows and exactly the schema bytes that its execution document selects. */
export function validatePairedExchangeClosureV3(input: {
  rows: readonly PairedRunExchangeRowV2[]
  execution: PairedRunExchangeExecutionV3
  manifest: PairedRunExchangeManifest
  bytes: PairedExchangeBytes
}): void {
  const rows = input.rows.map((row) => PairedRunExchangeRowV2Schema.parse(row))
  const execution = PairedRunExchangeExecutionV3Schema.parse(input.execution)
  const manifest = PairedRunExchangeManifestSchema.parse(input.manifest)
  if (!input.bytes["schema.json"].equals(pairedExchangeSchemaBytesFor(execution)))
    throw new TypeError("PAIRED_EXCHANGE_SCHEMA_UNSUPPORTED")
  validateParsedClosure(rows, execution, manifest, input.bytes)
}

function validateParsedClosure(
  rows: readonly AnyPairedRow[],
  execution: AnyPairedExecution,
  manifest: PairedRunExchangeManifest,
  bytes: PairedExchangeBytes,
): void {
  const canonical = {
    "rows.jsonl": pairedRowsBytes(rows),
    "execution.json": pairedExecutionBytes(execution),
    "schema.json": bytes["schema.json"],
    "manifest.json": pairedManifestBytes(manifest),
  } as const
  for (const name of PAIRED_ALL_FILES)
    if (!bytes[name].equals(canonical[name])) throw new TypeError("PAIRED_EXCHANGE_NONCANONICAL")
  for (const [index, name] of PAIRED_DATA_FILES.entries()) {
    const claim = manifest.files[index]
    if (
      claim === undefined ||
      canonicalJson(claim) !== canonicalJson(pairedFileClaim(name, bytes[name]))
    )
      throw new TypeError("PAIRED_EXCHANGE_FILE_CLAIM_INVALID")
  }
  if (
    manifest.row_count !== rows.length ||
    execution.counts.row_count !== rows.length ||
    manifest.source_result_authentication_tag !== execution.source.result_authentication_tag ||
    manifest.source_plan_digest !== execution.source.plan_digest
  )
    throw new TypeError("PAIRED_EXCHANGE_SOURCE_CLAIM_INVALID")
  validateRowsAgainstExecution(rows, execution)
}

function validateRowsAgainstExecution(
  rows: readonly AnyPairedRow[],
  execution: AnyPairedExecution,
): void {
  const keys = new Set<string>()
  let cursor = 0
  const verifierByCase = new Map<string, string>()
  let runProof: PairedRunExchangeRow["repeat_proof"] | undefined
  let runRepeatCount: number | undefined
  let runPrimaryIndex: number | undefined
  for (const stage of execution.stages) {
    // A not-run stage can hold no row: its exported_row_count is 0, counts.row_count is the sum of
    // exported rows and equals the row total, and the evaluated stages before it consume exactly
    // their exported rows in order. Any row naming it has already failed a count or binding check.
    if (stage.execution_status === "not_run") continue
    if (stage.stage_run_id !== execution.source.cycle_run_id)
      throw new TypeError("PAIRED_EXCHANGE_STAGE_RUN_ID")
    if (stage.execution_status === "closed") {
      if (rows.some((row) => row.stage === stage.stage))
        throw new TypeError("PAIRED_EXCHANGE_CLOSED_ROW")
      continue
    }
    let expectedCaseOrder: readonly string[] | undefined
    let expectedProof: PairedRunExchangeRow["repeat_proof"] | undefined
    for (let repeatIndex = 0; repeatIndex < stage.authenticated_repeat_count; repeatIndex += 1) {
      for (const arm of ["baseline", "candidate"] as const) {
        const group = rows.slice(cursor, cursor + stage.planned_case_count)
        if (group.length !== stage.planned_case_count)
          throw new TypeError("PAIRED_EXCHANGE_ROW_COUNT")
        cursor += group.length
        const cases = group.map((row) => row.case_id)
        expectedCaseOrder ??= cases
        if (canonicalJson(cases) !== canonicalJson(expectedCaseOrder))
          throw new TypeError("PAIRED_EXCHANGE_CASE_ORDER")
        const evidence = new Set(group.map((row) => `${row.evidence_digest}\0${row.trace_digest}`))
        const proofs = new Set(group.map((row) => row.repeat_proof))
        const repeatRunIds = new Set(group.map((row) => row.repeat_run_id))
        if (evidence.size !== 1 || proofs.size !== 1 || repeatRunIds.size !== 1)
          throw new TypeError("PAIRED_EXCHANGE_BUNDLE_IDENTITY")
        const proof = group[0]?.repeat_proof
        expectedProof ??= proof
        if (proof === undefined || proof !== expectedProof)
          throw new TypeError("PAIRED_EXCHANGE_REPEAT_PROOF")
        for (const row of group) {
          const key = [row.stage, row.case_id, row.arm, row.repeat_index, row.repeat_run_id].join(
            "\0",
          )
          if (keys.has(key)) throw new TypeError("PAIRED_EXCHANGE_DUPLICATE_ROW")
          keys.add(key)
          if (
            row.cycle_run_id !== execution.source.cycle_run_id ||
            row.stage !== stage.stage ||
            row.stage_run_id !== stage.stage_run_id ||
            row.split !== stage.split ||
            row.arm !== arm ||
            row.repeat_index !== repeatIndex ||
            row.evalset_digest !== execution.source.evalset_digest ||
            row.split_policy_digest !== execution.source.split_policy_digest ||
            row.assignment_digest !== execution.source.assignment_digest ||
            row.config_digest !== execution.source.project_config_digest ||
            row.primary_inference !== (repeatIndex === stage.primary_inference_repeat_index)
          )
            throw new TypeError("PAIRED_EXCHANGE_ROW_BINDING")
          if (row.repeat_proof === "v1_primary_only") {
            if (repeatIndex !== 0 || row.repeat_run_id !== stage.stage_run_id)
              throw new TypeError("PAIRED_EXCHANGE_V1_REPEAT")
          } else if (
            row.repeat_run_id !==
            calculateRepeatRunId({
              runId: execution.source.cycle_run_id,
              stage: stage.stage,
              stageInputDigest: stage.stage_input_digest,
              repeatIndex,
            })
          )
            throw new TypeError("PAIRED_EXCHANGE_V2_REPEAT")
          const verifier = canonicalJson(row.verifier)
          const prior = verifierByCase.get(row.case_id)
          if (prior !== undefined && prior !== verifier)
            throw new TypeError("PAIRED_EXCHANGE_VERIFIER")
          verifierByCase.set(row.case_id, verifier)
        }
      }
    }
    if (expectedProof === "v1_primary_only" && stage.authenticated_repeat_count !== 1)
      throw new TypeError("PAIRED_EXCHANGE_V1_REPEAT")
    if (expectedProof === undefined) throw new TypeError("PAIRED_EXCHANGE_REPEAT_PROOF")
    if (
      (expectedProof === "v1_primary_only" && stage.primary_inference_repeat_index !== 0) ||
      (expectedProof === "v2_attested_repeat" && stage.authenticated_repeat_count < 2)
    )
      throw new TypeError("PAIRED_EXCHANGE_REPEAT_POLICY")
    runProof ??= expectedProof
    runRepeatCount ??= stage.authenticated_repeat_count
    runPrimaryIndex ??= stage.primary_inference_repeat_index
    if (
      runProof !== expectedProof ||
      runRepeatCount !== stage.authenticated_repeat_count ||
      runPrimaryIndex !== stage.primary_inference_repeat_index
    )
      throw new TypeError("PAIRED_EXCHANGE_REPEAT_POLICY")
  }
  if (cursor !== rows.length) throw new TypeError("PAIRED_EXCHANGE_EXTRA_ROW")
  const evaluated = execution.stages.filter((stage) => stage.execution_status === "evaluated")
  const expectedHarnessClaim =
    evaluated.length === 0
      ? "not_applicable_no_evaluated_stages"
      : runProof === "v1_primary_only"
        ? "v1_not_reverified"
        : "v2_verified_against_patch_manifest"
  if (execution.claims.outcome_harness_binding !== expectedHarnessClaim)
    throw new TypeError("PAIRED_EXCHANGE_PROVENANCE_SCOPE")
}

function validateExecutionShape(value: PairedRunExchangeExecution, context: z.RefinementCtx): void {
  const evaluated = value.stages.filter((stage) => stage.execution_status === "evaluated").length
  const closed = value.stages.length - evaluated
  if (
    value.stages.some(
      (stage, index) =>
        stage.stage !== PAIRED_PLANNED_STAGES[index] ||
        stage.split !== partitionForDevelopmentStage(stage.stage),
    ) ||
    (value.source.cycle_status === "completed" && (value.stages.length !== 3 || evaluated !== 3)) ||
    value.counts.stage_artifact_count !== value.stages.length ||
    value.counts.evaluated_stage_count !== evaluated ||
    value.counts.closed_stage_count !== closed ||
    (closed === 1 && value.stages.at(-1)?.execution_status !== "closed") ||
    stageTotalsMismatch(value, evaluated)
  )
    context.addIssue({ code: "custom", message: "paired export counts mismatch" })
}

/** Repeat and row arithmetic of evaluated stages, and their totals, shared by both formats. */
function stageTotalsMismatch(value: AnyPairedExecution, evaluated: number): boolean {
  const stages: readonly AnyPairedExecution["stages"][number][] = value.stages
  return (
    stages.some(
      (stage) =>
        stage.execution_status === "evaluated" &&
        (stage.primary_inference_repeat_index >= stage.authenticated_repeat_count ||
          stage.exported_row_count !==
            stage.planned_case_count * 2 * stage.authenticated_repeat_count),
    ) ||
    (evaluated === 0) !==
      (value.claims.outcome_harness_binding === "not_applicable_no_evaluated_stages") ||
    value.counts.planned_stage_case_count_total !==
      sum(stages, (stage) => stage.planned_case_count) ||
    value.counts.authenticated_repeat_count_total !==
      sum(stages, (stage) => stage.authenticated_repeat_count) ||
    value.counts.row_count !== sum(stages, (stage) => stage.exported_row_count)
  )
}

function closedNotRunReason(reason: "partial" | "budget" | "hard_failure") {
  switch (reason) {
    case "partial":
      return "earlier_stage_partial_stop"
    case "budget":
      return "earlier_stage_budget_stop"
    case "hard_failure":
      return "earlier_stage_hard_failure"
  }
}

/**
 * The not-run reason that the stage which ended the cycle gives every later planned stage, or
 * undefined when that stage did not stop the cycle.
 */
export function pairedNotRunReasonAfter(
  stage: Exclude<PairedRunStageV2, { execution_status: "not_run" }>,
): PairedNotRunReason | undefined {
  if (stage.execution_status === "closed") return closedNotRunReason(stage.stop_reason)
  if (stage.classification === "rejected") return "earlier_stage_rejected"
  if (stage.classification === "indeterminate") return "earlier_stage_indeterminate"
  return undefined
}

/**
 * Domain `goppi:paired-assignment-commitment:v1`, 32 CSPRNG salt bytes and the UTF-8 of the plain
 * `assignment_digest` text, length-prefixed SHA-256 like every salted commitment Goppi exports.
 */
export function pairedAssignmentCommitment(salt: Uint8Array, assignmentDigest: string): string {
  return calculateSaltedCommitment(
    PAIRED_ASSIGNMENT_COMMITMENT_DOMAIN,
    salt,
    DigestSchema.parse(assignmentDigest),
  )
}

/** The private salt file, written outside the exchange: canonical JSON and a newline. */
export function serializePairedAssignmentSalt(salt: Uint8Array, assignmentCommitment: string) {
  return canonicalBytes(
    AssignmentSaltSchema.parse({
      schema: PAIRED_ASSIGNMENT_SALT_SCHEMA,
      assignment_commitment: assignmentCommitment,
      salt: Buffer.from(salt).toString("base64"),
    }),
  )
}

function validateExecutionShapeV2(
  value: PairedRunExchangeExecutionV2 | PairedRunExchangeExecutionV3,
  context: z.RefinementCtx,
): void {
  const executed = value.stages.filter(
    (stage): stage is Exclude<PairedRunStageV2, { execution_status: "not_run" }> =>
      stage.execution_status !== "not_run",
  )
  const terminal = executed.at(-1)
  const evaluated = executed.filter((stage) => stage.execution_status === "evaluated").length
  const closed = executed.length - evaluated
  const notRunReason = terminal === undefined ? undefined : pairedNotRunReasonAfter(terminal)
  const completed =
    terminal?.execution_status === "evaluated" &&
    terminal.stage === "held_out" &&
    terminal.classification === "confirmed"
  if (
    terminal === undefined ||
    value.stages.some((stage, index) => {
      const afterTerminal = index >= executed.length
      return (
        stage.stage !== PAIRED_PLANNED_STAGES[index] ||
        stage.split !== partitionForDevelopmentStage(stage.stage) ||
        (stage.execution_status === "not_run"
          ? !afterTerminal || stage.not_run_reason !== notRunReason
          : afterTerminal)
      )
    }) ||
    // Only the stage that ends the cycle may close it or carry a stopping classification.
    executed.some(
      (stage, index) =>
        index < executed.length - 1 &&
        (stage.execution_status !== "evaluated" || stage.classification !== "screened"),
    ) ||
    // A stage before held_out that is still screened would have let the cycle continue.
    (terminal.execution_status === "evaluated" &&
      (terminal.stage === "held_out"
        ? terminal.classification === "screened"
        : terminal.classification === "screened" || terminal.classification === "confirmed")) ||
    (value.source.cycle_status === "completed") !== completed ||
    value.counts.stage_artifact_count !== executed.length ||
    value.counts.evaluated_stage_count !== evaluated ||
    value.counts.closed_stage_count !== closed ||
    value.counts.not_run_stage_count !== value.stages.length - executed.length ||
    stageTotalsMismatch(value, evaluated)
  )
    context.addIssue({ code: "custom", message: "paired export v2 stage inventory mismatch" })
  validateDeclaration(value, context)
}
function validateDeclaration(
  value: PairedRunExchangeExecutionV2 | PairedRunExchangeExecutionV3 | PairedRunExchangeExecutionV4,
  context: z.RefinementCtx,
) {
  const declaration = value.source.runner_declaration
  if (declaration.profile !== value.source.runner.profile)
    context.addIssue({ code: "custom", message: "paired export v2 runner declaration mismatch" })
  if (
    (declaration.thinking_level_source === "runner_default" &&
      declaration.thinking_level !== "max") ||
    (declaration.profile === "deterministic_node_conformance" ||
      declaration.profile === "claude_code_2_1_341_native") !==
      (declaration.thinking_level_source === null)
  )
    context.addIssue({ code: "custom", message: "paired export v2 thinking-level source mismatch" })
  if (
    (value.source.split_salt.origin === "csprng_generated") !==
    (value.source.split_salt.limitations.length === 0)
  )
    context.addIssue({ code: "custom", message: "paired export v2 split-salt limitation mismatch" })
}

function canonicalBytes(value: unknown): Buffer {
  return Buffer.from(`${canonicalJson(value)}\n`)
}

function sum<T>(values: readonly T[], select: (value: T) => number): number {
  return values.reduce((total, value) => total + select(value), 0)
}

/** V4 always includes not_sent. The wire schema leaves the policy value checks to G-A. */
export function pairedExchangeSchemaBytesV4() {
  const execution = z.toJSONSchema(PairedRunExchangeExecutionV4Schema)
  return canonicalBytes({
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $defs: {
      row: z.toJSONSchema(PairedRunExchangeRowV3Schema),
      execution: {
        ...execution,
        properties: { ...execution.properties, comparison: comparisonWireSchema },
      },
      manifest: z.toJSONSchema(PairedRunExchangeManifestSchema),
      result: resultWireSchema,
    },
    files: {
      "rows.jsonl": { each_line: { $ref: "#/$defs/row" } },
      "execution.json": { $ref: "#/$defs/execution" },
      "manifest.json": { $ref: "#/$defs/manifest", completion_marker: true },
      "result.json": { $ref: "#/$defs/result" },
    },
  })
}

function validateExecutionShapeV4(value: PairedRunExchangeExecutionV4, context: z.RefinementCtx) {
  const { stages, counts, comparison } = value
  const evaluated = stages.filter((stage) => stage.execution_status === "evaluated").length
  const closed = stages.filter((stage) => stage.execution_status === "closed").length
  let reason: string | undefined
  for (const [index, stage] of stages.entries()) {
    const name = stage.stage
    if (
      name !== PAIRED_PLANNED_STAGES[index] ||
      stage.split !== partitionForDevelopmentStage(name) ||
      stage.planned_case_count > PAIRED_MAX_ROWS ||
      (stage.execution_status === "closed" &&
        stage.reason_code !== stageStopCode[stage.stop_reason]) ||
      (stage.execution_status === "evaluated" && stage.primary_inference_repeat_index !== 0) ||
      (stage.execution_status === "not_run"
        ? reason === undefined || stage.not_run_reason !== reason
        : reason !== undefined)
    ) {
      context.addIssue({ code: "custom", message: "paired result stage order mismatch" })
    }
    if (
      name !== "same_batch" &&
      (stage.execution_status === "evaluated") !== "other_claims_passed" in comparison.stages[name]
    )
      context.addIssue({ code: "custom", message: "paired result stage claims mismatch" })
    if (stage.execution_status === "closed") reason = closedNotRunReason(stage.stop_reason)
    if (
      stage.execution_status === "evaluated" &&
      name === "same_batch" &&
      stages[1]?.execution_status === "not_run"
    )
      reason = "earlier_stage_not_passed"
    if (
      name === "held_in" &&
      "screen_passed" in comparison.stages.held_in &&
      !comparison.stages.held_in.screen_passed
    )
      reason = "earlier_stage_not_passed"
  }
  if (
    (!stages.some(
      (stage) => stage.stage !== "same_batch" && stage.execution_status === "evaluated",
    ) &&
      comparison.mixed_order_kept !== null) ||
    counts.stage_artifact_count !== evaluated + closed ||
    counts.evaluated_stage_count !== evaluated ||
    counts.closed_stage_count !== closed ||
    counts.not_run_stage_count !== 3 - evaluated - closed ||
    stageTotalsMismatch(value, evaluated) ||
    comparison.screen_requires.includes("data_completeness") !==
      (comparison.maximum_case_drop_rate !== undefined)
  )
    context.addIssue({ code: "custom", message: "paired result inventory mismatch" })
  validateDeclaration(value, context)
}

/** Count the bytes between quotes, including JSON escapes, as eosa does on the wire. */
export function checkPairedTextLimit(bytes: Buffer) {
  const limit = 4096
  if (bytes.length <= limit) return
  let start = -1
  for (let i = 0; i < bytes.length; i++) {
    if (start < 0) {
      if (bytes[i] === 0x22) start = i + 1
    } else if (i - start > limit) {
      throw new RangeError("PAIRED_TEXT_LIMIT_EXCEEDED")
    } else if (bytes[i] === 0x5c) {
      i++
    } else if (bytes[i] === 0x22) {
      start = -1
    }
  }
}

export function validatePairedExchangeClosureV4(input: {
  rows: readonly PairedRunExchangeRowV3[]
  execution: PairedRunExchangeExecutionV4
  manifest: PairedRunExchangeManifest
  bytes: PairedExchangeBytes
}) {
  checkPairedTextLimit(input.bytes["rows.jsonl"])
  if (!input.bytes["schema.json"].equals(pairedExchangeSchemaBytesV4()))
    throw new TypeError("PAIRED_EXCHANGE_SCHEMA_UNSUPPORTED")
  validateParsedClosure(input.rows, input.execution, input.manifest, input.bytes)
}

/** Non-evaluated stages disclose only a count. Their placeholders never identify a real slot. */
export function pairedComparisonResultBytes(
  execution: PairedRunExchangeExecutionV4,
  rows: readonly PairedRunExchangeRowV3[],
) {
  const answer = pairedComparisonAnswer(execution, rows)
  const { kind: _kind, screen_claims: _claims, ...result } = answer
  return canonicalBytes({
    schema: "goppi.comparison_result.v1",
    producer: { name: "goppi", version: execution.export_build.package_version },
    ...result,
  })
}

export function pairedOuterManifest(
  paired: PairedExchangeBytes & { "result.json": Buffer },
  trajectory: Readonly<Record<"trajectory.json" | "schema.json" | "manifest.json", Buffer>>,
) {
  const files = [
    ...PAIRED_RESULT_FILES.map((name) => pairedFileClaim("paired/" + name, paired[name])),
    ...(["trajectory.json", "schema.json", "manifest.json"] as const).map((name) =>
      pairedFileClaim("trajectory/" + name, trajectory[name]),
    ),
  ]
  const schema = "goppi.paired_run_exchange.manifest.v2"
  const bytes = canonicalBytes({ schema, status: "complete", files })
  const digest = pairedFileClaim("manifest.json", bytes).sha256
  return {
    bytes,
    digest,
    format: schema,
    manifestSha256: digest.slice(7),
    files: new Map(files.map((file) => [file.path, file.sha256.slice(7)])),
  }
}
