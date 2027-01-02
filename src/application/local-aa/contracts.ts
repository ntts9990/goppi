import { createHmac, timingSafeEqual } from "node:crypto"
import { z } from "zod"
import { ExternalVerifierOutcomeSchema } from "../../binding/types.js"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { DigestSchema, HarnessManifestSchema } from "../../contracts/common.js"
import { HarnessPathSchema } from "../../contracts/harness-path.js"
import { LocalAliasSchema } from "../../contracts/local-alias.js"
import { PrivateDataAccessSchema } from "../../contracts/private-data-access.js"
import { EvalsetApprovalReceiptSchema } from "../../evalset/authoring.js"
import { AuthoringViewSchema, EvalsetSchema, PartitionReceiptSchema } from "../../evalset/types.js"
import { PlannedUnitDispositionV1Schema } from "../../measurement/contracts.js"
import {
  assertGateStatement,
  assertNotRemovedGoppiDocumentWithPolicy,
} from "../../measurement/document-version.js"
import { AGENT_ANSWER_REJECTIONS } from "../../measurement/observation-contracts.js"
import {
  calculateMeasurementPolicyDigest,
  MeasurementPolicyV2Schema,
} from "../../measurement/policy.js"
import { ProjectConfigSchema } from "../../project/contracts.js"
import {
  DOCKER_LIMIT_CEILINGS,
  type DockerProcessReceipt,
  type DockerProcessRequest,
  validateDockerProcessRequest,
  verifyDockerProcessReceipt,
} from "../../runtime/docker-contracts.js"
import { checkLocalAaEnrollment } from "./enrollment-validation.js"
import { LocalAaError } from "./errors.js"
import {
  LOCAL_AA_DOMAINS,
  LOCAL_AA_LIMITS,
  type LocalAaArm,
  LocalAaArmOrderSchema,
  LocalAaArmSchema,
  LocalAaCaseIdSchema,
} from "./identity-contracts.js"

import { checkLocalAaSummary } from "./summary-validation.js"

const ImageSchema = z.string().regex(/^[^\s@]+@sha256:[a-f0-9]{64}$/)
const ExecutableSchema = z.string().regex(/^\/(?:[^\0\r\n/]+\/)*[^\0\r\n/]+$/)
const ArgumentSchema = z
  .string()
  .refine((value) => !value.includes("\0") && Buffer.byteLength(value, "utf8") <= 1_048_576)
const ResourcesSchema = z
  .object({
    workload_timeout_ms: z.number().int().positive().max(DOCKER_LIMIT_CEILINGS.workload_timeout_ms),
    docker_cli_timeout_ms: z
      .number()
      .int()
      .positive()
      .max(DOCKER_LIMIT_CEILINGS.docker_cli_timeout_ms),
    output_bytes: z.number().int().positive().max(DOCKER_LIMIT_CEILINGS.output_bytes),
    memory_bytes: z.number().int().positive().max(DOCKER_LIMIT_CEILINGS.memory_bytes),
    cpu_count: z.number().positive().max(DOCKER_LIMIT_CEILINGS.cpu_count),
    pids: z.number().int().positive().max(DOCKER_LIMIT_CEILINGS.pids),
    tmpfs_bytes: z.number().int().positive().max(DOCKER_LIMIT_CEILINGS.tmpfs_bytes),
    work_tmpfs_bytes: z.number().int().positive().max(DOCKER_LIMIT_CEILINGS.tmpfs_bytes),
  })
  .strict()
  .readonly()

const RunnerSchema = z
  .object({
    profile: z.literal("deterministic_node_conformance"),
    image_repo_digest: ImageSchema,
    executable: z.literal("/usr/local/bin/node"),
    network: z.literal("none"),
    ordinary_environment_names: z.union([z.tuple([]), z.tuple([z.literal("CI")])]).readonly(),
    credential_environment_names: z.tuple([]).readonly(),
  })
  .strict()
  .readonly()

const VerifierSchema = z
  .object({
    image_repo_digest: ImageSchema,
    executable: ExecutableSchema,
    argv: z.array(ArgumentSchema).max(4_096).readonly(),
    protocol: z.literal("json_stdio_v2"),
    network: z.literal("none"),
  })
  .strict()
  .readonly()

const AaMeasurementPolicySchema = MeasurementPolicyV2Schema.refine(
  (policy) => policy.expected_repeats === 1 && policy.confirmation.mode === "disabled",
  { message: "local A/A requires stable single-repeat binary policy with confirmation disabled" },
)

export const LocalAaPairPlanAuthoringV1Schema = z
  .object({
    schema: z.literal("goppi.local_aa_pair_plan_authoring.v1"),
    plan_id: LocalAliasSchema,
    approved_draft: z.string().min(1),
    profile: z.literal("conformance_only"),
    runner: RunnerSchema,
    verifier: VerifierSchema,
    resources: ResourcesSchema,
    repeats: z.literal(1),
    arm_order: LocalAaArmOrderSchema,
    rollout_budget: z
      .object({
        max_runner_attempts: z.number().int().min(1).max(LOCAL_AA_LIMITS.maxRunnerAttempts),
        max_cost_usd: z.number().finite().nonnegative(),
      })
      .strict()
      .readonly(),
    measurement_policy: AaMeasurementPolicySchema,
  })
  .strict()
  .readonly()
export type LocalAaPairPlanAuthoringV1 = z.infer<typeof LocalAaPairPlanAuthoringV1Schema>

export const LocalAaPairPlanPayloadV1Schema = LocalAaPairPlanAuthoringV1Schema.unwrap()
  .omit({ approved_draft: true })
  .extend({
    schema: z.literal("goppi.local_aa_pair_plan.v1"),
    approved_draft: DigestSchema,
    authoring_reference: z.string().min(1),
    authoring_digest: DigestSchema,
    measurement_policy_digest: DigestSchema,
  })
  .strict()
  .readonly()

export const LocalAaPairPlanV1Schema = LocalAaPairPlanPayloadV1Schema.unwrap()
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((plan, context) => {
    const {
      schema: _schema,
      approved_draft: _approvedDraft,
      authoring_reference: authoringReference,
      authoring_digest: _authoringDigest,
      measurement_policy_digest: _policyDigest,
      content_digest: _contentDigest,
      authentication_tag: _authenticationTag,
      ...shared
    } = plan
    const authoring = {
      ...shared,
      schema: "goppi.local_aa_pair_plan_authoring.v1",
      approved_draft: authoringReference,
    }
    if (plan.authoring_digest !== calculateLocalAaAuthoringDigest(authoring)) {
      context.addIssue({ code: "custom", message: "plan authoring digest mismatch" })
    }
    if (
      plan.measurement_policy_digest !== calculateMeasurementPolicyDigest(plan.measurement_policy)
    ) {
      context.addIssue({ code: "custom", message: "measurement policy digest mismatch" })
    }
    if (plan.content_digest !== contentDigest(LOCAL_AA_DOMAINS.plan, withoutAuthAndDigest(plan))) {
      context.addIssue({ code: "custom", message: "plan content digest mismatch" })
    }
  })
export type LocalAaPairPlanV1 = z.infer<typeof LocalAaPairPlanV1Schema>

const DockerSnapshotBindSchema = z
  .object({
    source_leaf_relative: z
      .string()
      .regex(/^\.goppi\/workspaces\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}\/baseline$/),
    source_digest: DigestSchema,
    target: z.literal("/goppi/harness"),
    mode: z.literal("readonly"),
  })
  .strict()
  .readonly()

const ApprovedBundleSchema = z
  .object({
    draft_digest: DigestSchema,
    evalset: EvalsetSchema,
    approval_receipt: EvalsetApprovalReceiptSchema,
    partition_receipt: PartitionReceiptSchema,
    authoring_view: AuthoringViewSchema,
  })
  .strict()
  .readonly()

export const LocalAaTargetCriterionV1Schema = z
  .object({
    measurement_policy_digest: DigestSchema,
    method: z.literal("tango_score_interval_v1"),
    estimand: z.literal("candidate_minus_baseline_binary_success_rate"),
    two_sided_alpha: z.number().gt(0).lt(1),
    minimum_meaningful_improvement: z.number().gt(0).lt(1),
    minimum_pairs: z.number().int().positive(),
    decision_rule: z.literal("low_strictly_greater_than_minimum_meaningful_improvement"),
  })
  .strict()
  .readonly()

export const EnrollmentPayloadSchema = z
  .object({
    schema: z.literal("goppi.local_aa_pair_enrollment.v1"),
    alias: LocalAliasSchema,
    plan_digest: DigestSchema,
    aa_run_id: DigestSchema,
    workspace_namespace: z.string().regex(/^[a-f0-9]{64}$/),
    approved: ApprovedBundleSchema,
    logical_stage: z.literal("held_in"),
    private_partition: z.literal("explore"),
    ordered_case_ids: z
      .array(LocalAaCaseIdSchema)
      .min(1)
      .max(LOCAL_AA_LIMITS.maxCases)
      .readonly()
      .refine((values) => new Set(values).size === values.length, "case IDs must be unique"),
    project_config: ProjectConfigSchema,
    harness: z
      .object({
        harness_version: DigestSchema,
        manifest: HarnessManifestSchema,
        snapshot_bind: DockerSnapshotBindSchema,
        files: z
          .array(
            z
              .object({
                path: HarnessPathSchema,
                digest: DigestSchema,
                bytes: z.number().int().nonnegative(),
              })
              .strict()
              .readonly(),
          )
          .readonly(),
      })
      .strict()
      .readonly(),
    arm_order: LocalAaArmOrderSchema,
    target_criterion: LocalAaTargetCriterionV1Schema,
  })
  .strict()
  .readonly()

export const LocalAaPairEnrollmentV1Schema = EnrollmentPayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((enrollment, context) => {
    checkLocalAaEnrollment(enrollment, context)
    if (
      enrollment.content_digest !==
      contentDigest(LOCAL_AA_DOMAINS.enrollment, withoutAuthAndDigest(enrollment))
    ) {
      context.addIssue({ code: "custom", message: "enrollment content digest mismatch" })
    }
  })
export type LocalAaPairEnrollmentV1 = z.infer<typeof LocalAaPairEnrollmentV1Schema>

export const LocalAaRequestCommitmentV1Schema = z
  .object({
    schema: z.literal("goppi.local_aa_request_commitment.v1"),
    request_digest: DigestSchema,
    public_identity_digest: DigestSchema,
    argv_digest: DigestSchema,
    environment_digest: DigestSchema,
    stdin_max_bytes: z.number().int().positive(),
    stdin_fingerprint: DigestSchema,
    expected_public_identity_digest: DigestSchema.optional(),
  })
  .strict()
  .readonly()
export type LocalAaRequestCommitmentV1 = z.infer<typeof LocalAaRequestCommitmentV1Schema>

const DockerReceiptSchema = z.custom<DockerProcessReceipt>((value) => {
  try {
    verifyDockerProcessReceipt(value)
    return true
  } catch {
    return false
  }
})

export const ProcessObservationPayloadSchema = z
  .object({
    schema: z.literal("goppi.local_aa_process_observation.v1"),
    aa_run_id: DigestSchema,
    enrollment_digest: DigestSchema,
    arm: LocalAaArmSchema,
    arm_position: z.union([z.literal(0), z.literal(1)]),
    case_id: LocalAaCaseIdSchema,
    operation: z.enum(["runner", "verifier"]),
    receipt: DockerReceiptSchema,
    request_commitment: LocalAaRequestCommitmentV1Schema,
  })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    if (value.receipt.request_digest !== value.request_commitment.request_digest) {
      context.addIssue({ code: "custom", message: "receipt request commitment mismatch" })
    }
    const expected = value.request_commitment.expected_public_identity_digest
    if ((value.operation === "verifier") !== (expected !== undefined)) {
      context.addIssue({
        code: "custom",
        message: "expected identity is verifier-only and required",
      })
    }
  })

export const LocalAaProcessObservationV1Schema = ProcessObservationPayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    if (
      value.content_digest !==
      contentDigest(LOCAL_AA_DOMAINS.observation, withoutAuthAndDigest(value))
    ) {
      context.addIssue({ code: "custom", message: "process observation content digest mismatch" })
    }
  })
export type LocalAaProcessObservationV1 = z.infer<typeof LocalAaProcessObservationV1Schema>

/**
 * A binary verdict, or the verifier's refusal of the agent's answer on admission. The refusal
 * is the only non-binary outcome that decides a unit (`agent_answer`, scored `false`), so it is
 * the only one kept; every other non-binary outcome stays unrecorded and projects as
 * `verifier_infra`, as before. The reason is the verifier's own string, never a routed one.
 */
const RecordedExternalOutcomeSchema = ExternalVerifierOutcomeSchema.refine(
  (value) =>
    value.outcome.kind === "binary" ||
    ((value.outcome.kind === "unknown" || value.outcome.kind === "indeterminate") &&
      value.outcome.detail === undefined &&
      (AGENT_ANSWER_REJECTIONS as readonly string[]).includes(value.outcome.reason)),
  { message: "local A/A accepts binary or answer-admission verifier outcomes only" },
)
export const ParsedOutcomePayloadSchema = z
  .object({
    schema: z.literal("goppi.local_aa_parsed_outcome.v1"),
    aa_run_id: DigestSchema,
    enrollment_digest: DigestSchema,
    arm: LocalAaArmSchema,
    arm_position: z.union([z.literal(0), z.literal(1)]),
    case_id: LocalAaCaseIdSchema,
    verifier_attempt_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
    verifier_observation_digest: DigestSchema,
    expected_public_identity_digest: DigestSchema,
    outcome: RecordedExternalOutcomeSchema,
  })
  .strict()
  .readonly()

export const LocalAaParsedOutcomeV1Schema = ParsedOutcomePayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    if (
      value.content_digest !== contentDigest(LOCAL_AA_DOMAINS.outcome, withoutAuthAndDigest(value))
    ) {
      context.addIssue({ code: "custom", message: "parsed outcome content digest mismatch" })
    }
  })
export type LocalAaParsedOutcomeV1 = z.infer<typeof LocalAaParsedOutcomeV1Schema>

const MissingCountsSchema = z
  .object({
    total: z.number().int().nonnegative(),
    baseline: z.number().int().nonnegative(),
    candidate: z.number().int().nonnegative(),
    by_reason: z
      .object({
        infra: z.number().int().nonnegative(),
        verifier_infra: z.number().int().nonnegative(),
        exhausted_retries: z.number().int().nonnegative(),
        not_started: z.number().int().nonnegative(),
      })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly()
const EndpointFailureCountsSchema = z
  .object({
    total: z.number().int().nonnegative(),
    baseline: z.number().int().nonnegative(),
    candidate: z.number().int().nonnegative(),
    by_reason: z
      .object({
        agent_timeout: z.number().int().nonnegative(),
        agent_budget: z.number().int().nonnegative(),
        // Omitted while zero, so a projection sealed before the reason existed still matches
        // the one the projector derives again from the same facts.
        agent_answer: z.number().int().positive().optional(),
      })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly()
export const LocalAaPairedCountsV1Schema = z
  .object({
    fail_fail: z.number().int().nonnegative(),
    fail_pass: z.number().int().nonnegative(),
    pass_fail: z.number().int().nonnegative(),
    pass_pass: z.number().int().nonnegative(),
  })
  .strict()
  .readonly()
const ScoreIntervalSchema = z
  .object({
    estimate: z.number().finite(),
    level: z.number().gt(0).lt(1),
    low: z.number().finite(),
    high: z.number().finite(),
  })
  .strict()
  .readonly()

export const LocalAaUnitProjectionV1Schema = z
  .object({
    disposition: PlannedUnitDispositionV1Schema,
    runner_observation_digest: DigestSchema.optional(),
    verifier_observation_digest: DigestSchema.optional(),
    parsed_outcome_digest: DigestSchema.optional(),
  })
  .strict()
  .readonly()
  .superRefine((unit, context) => {
    const runner = unit.runner_observation_digest !== undefined
    const verifier = unit.verifier_observation_digest !== undefined
    const outcome = unit.parsed_outcome_digest !== undefined
    if (
      unit.disposition.kind === "observed" &&
      (unit.disposition.outcome.kind !== "binary" || !runner || !verifier || !outcome)
    ) {
      context.addIssue({ code: "custom", message: "observed binary unit requires all references" })
    } else if (unit.disposition.kind === "missing" && unit.disposition.reason === "not_started") {
      if (runner || verifier || outcome)
        context.addIssue({ code: "custom", message: "not-started unit forbids references" })
    } else if (
      unit.disposition.kind === "missing" &&
      unit.disposition.reason === "verifier_infra"
    ) {
      if (!runner || !verifier || outcome)
        context.addIssue({ code: "custom", message: "verifier-infra references invalid" })
    } else if (
      unit.disposition.kind === "endpoint_failure" &&
      unit.disposition.reason === "agent_answer" &&
      unit.disposition.detail !== "no_answer"
    ) {
      // The verifier refused the answer, so the refusal it returned is part of the evidence.
      if (!runner || !verifier || !outcome)
        context.addIssue({ code: "custom", message: "answer refusal references invalid" })
    } else if (unit.disposition.kind !== "observed") {
      if (!runner || verifier || outcome)
        context.addIssue({ code: "custom", message: "runner disposition references invalid" })
    }
  })
export type LocalAaUnitProjectionV1 = z.infer<typeof LocalAaUnitProjectionV1Schema>

const TargetImprovementSchema = z
  .object({
    read: z.enum(["pass", "fail", "not_measured"]),
    method: z.literal("tango_score_interval_v1"),
    minimum_pairs: z.number().int().positive(),
    minimum_meaningful_improvement: z.number().gt(0).lt(1),
    rule: z.literal("low_strictly_greater_than_minimum_meaningful_improvement"),
    limitations: z
      .array(z.enum(["missing_pairs_present", "minimum_pairs_not_met"]))
      .readonly()
      .refine(isSortedUnique),
  })
  .strict()
  .readonly()

export const LocalAaPairProjectionV1Schema = z
  .object({
    planned_pairs: z.number().int().positive(),
    complete_pairs: z.number().int().nonnegative(),
    missing_pairs: z.number().int().nonnegative(),
    paired_counts: LocalAaPairedCountsV1Schema,
    missing_units: MissingCountsSchema,
    endpoint_failures: EndpointFailureCountsSchema,
    cases: z
      .array(
        z
          .object({
            case_id: LocalAaCaseIdSchema,
            baseline: LocalAaUnitProjectionV1Schema,
            candidate: LocalAaUnitProjectionV1Schema,
          })
          .strict()
          .readonly(),
      )
      .min(1)
      .max(LOCAL_AA_LIMITS.maxCases)
      .readonly(),
    descriptive_interval: ScoreIntervalSchema.optional(),
    target_improvement: TargetImprovementSchema,
  })
  .strict()
  .readonly()
  .superRefine((projection, context) => {
    const pairedTotal = Object.values(projection.paired_counts).reduce(
      (sum, count) => sum + count,
      0,
    )
    const missingReasonTotal = Object.values(projection.missing_units.by_reason).reduce(
      (sum, count) => sum + count,
      0,
    )
    const endpointReasonTotal = Object.values(projection.endpoint_failures.by_reason).reduce(
      (sum: number, count) => sum + (count ?? 0),
      0,
    )
    if (
      projection.complete_pairs + projection.missing_pairs !== projection.planned_pairs ||
      projection.cases.length !== projection.planned_pairs ||
      new Set(projection.cases.map((entry) => entry.case_id)).size !== projection.cases.length ||
      pairedTotal !== projection.complete_pairs ||
      projection.missing_units.total !==
        projection.missing_units.baseline + projection.missing_units.candidate ||
      projection.missing_units.total !== missingReasonTotal ||
      projection.endpoint_failures.total !==
        projection.endpoint_failures.baseline + projection.endpoint_failures.candidate ||
      projection.endpoint_failures.total !== endpointReasonTotal ||
      (projection.complete_pairs === 0) !== (projection.descriptive_interval === undefined)
    ) {
      context.addIssue({ code: "custom", message: "projection accounting mismatch" })
    }
    const expectedTargetLimitations = [
      ...(projection.missing_pairs > 0 ? ["missing_pairs_present"] : []),
      ...(projection.complete_pairs < projection.target_improvement.minimum_pairs
        ? ["minimum_pairs_not_met"]
        : []),
    ].sort()
    const eligible =
      projection.missing_pairs === 0 &&
      projection.complete_pairs >= projection.target_improvement.minimum_pairs
    if (
      canonicalJson(projection.target_improvement.limitations) !==
        canonicalJson(expectedTargetLimitations) ||
      (eligible && projection.target_improvement.read === "not_measured") ||
      (!eligible && projection.target_improvement.read !== "not_measured")
    ) {
      context.addIssue({ code: "custom", message: "target improvement accounting mismatch" })
    }
  })
export type LocalAaPairProjectionV1 = z.infer<typeof LocalAaPairProjectionV1Schema>

export const LocalAaLimitationSchema = z.enum([
  "conformance_only_not_model_calibration",
  "local_integrity_not_external_attestation",
  "statistical_independence_not_established",
  "total_final_artifact_erasure_not_detectable",
  "process_separation_not_fully_observed",
  "missing_pairs_present",
  "minimum_pairs_not_met",
  "runner_output_unavailable",
  "verifier_output_unavailable",
  "runner_not_started",
  "runner_endpoint_failure",
  "execution_budget_exhausted",
  "executor_unavailable",
])
export type LocalAaLimitation = z.infer<typeof LocalAaLimitationSchema>

export const LocalAaExecutionAssuranceV1Schema = z
  .object({
    evidence_class: z.literal("trusted_local_operator_observation"),
    profile: z.literal("conformance_only"),
    assurance_scope: z.literal("single_project_same_harness_execution"),
    same_harness_bytes: z.literal(true),
    statistical_independence: z.literal("not_established"),
    operator_independence: z.literal("not_established"),
    scorer_independence: z.literal("not_established"),
    empirical_aa_calibration: z.literal(false),
    process_separation: z.enum(["observed", "not_fully_observed"]),
    started_runner_attempts: z.number().int().nonnegative(),
    distinct_runner_container_ids: z.number().int().nonnegative(),
    started_verifier_attempts: z.number().int().nonnegative(),
    distinct_verifier_container_ids: z.number().int().nonnegative(),
    confirmation_authorized: z.literal(false),
    merge_authorized: z.literal(false),
    revert_authorized: z.literal(false),
  })
  .strict()
  .readonly()
export type LocalAaExecutionAssuranceV1 = z.infer<typeof LocalAaExecutionAssuranceV1Schema>

const ProcessReferenceSchema = z
  .object({
    attempt_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
    observation_digest: DigestSchema,
  })
  .strict()
  .readonly()
const OutcomeReferenceSchema = z
  .object({
    verifier_attempt_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
    outcome_digest: DigestSchema,
  })
  .strict()
  .readonly()
export const ResultPayloadSchema = z
  .object({
    schema: z.literal("goppi.local_aa_pair_result.v1"),
    alias: LocalAliasSchema,
    aa_run_id: DigestSchema,
    plan_digest: DigestSchema,
    enrollment_digest: DigestSchema,
    status: z.enum(["complete", "partial"]),
    terminal_reason: z.enum(["completed", "budget", "executor_unavailable", "explicit_partial"]),
    process_observation_references: z
      .array(ProcessReferenceSchema)
      .max(LOCAL_AA_LIMITS.maxObservations)
      .readonly()
      .refine(
        (values) => new Set(values.map((value) => value.attempt_id)).size === values.length,
        "process observation references must be unique",
      ),
    parsed_outcome_references: z
      .array(OutcomeReferenceSchema)
      .max(LOCAL_AA_LIMITS.maxParsedOutcomes)
      .readonly()
      .refine(
        (values) =>
          new Set(values.map((value) => value.verifier_attempt_id)).size === values.length,
        "parsed outcome references must be unique",
      ),
    projection: LocalAaPairProjectionV1Schema,
    execution_assurance: LocalAaExecutionAssuranceV1Schema,
    limitations: z.array(LocalAaLimitationSchema).readonly().refine(isSortedUnique),
  })
  .strict()
  .readonly()

export const LocalAaPairResultV1Schema = ResultPayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((result, context) => {
    const complete = result.projection.missing_pairs === 0
    if (
      (complete && (result.status !== "complete" || result.terminal_reason !== "completed")) ||
      (!complete && (result.status !== "partial" || result.terminal_reason === "completed"))
    ) {
      context.addIssue({ code: "custom", message: "result status and terminal reason mismatch" })
    }
    if (
      result.content_digest !== contentDigest(LOCAL_AA_DOMAINS.result, withoutAuthAndDigest(result))
    ) {
      context.addIssue({ code: "custom", message: "result content digest mismatch" })
    }
  })
export type LocalAaPairResultV1 = z.infer<typeof LocalAaPairResultV1Schema>

const OwnerIdentitySchema = z
  .object({
    pid: z.number().int().positive(),
    hostname: z
      .string()
      .min(1)
      .max(255)
      .regex(/^[^\0\r\n]+$/),
    instance_id: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9._:-]+$/),
  })
  .strict()
  .readonly()
const OwnerReservationPayloadSchema = z
  .object({
    schema: z.literal("goppi.local_aa_pair_owner_reservation.v1"),
    alias: LocalAliasSchema,
    aa_run_id: DigestSchema,
    enrollment_digest: DigestSchema,
    arm_order: LocalAaArmOrderSchema,
    generation: z
      .number()
      .int()
      .min(0)
      .max(LOCAL_AA_LIMITS.maxOwnerGenerations - 1),
    owner: OwnerIdentitySchema,
  })
  .strict()
  .readonly()
export const LocalAaOwnerReservationV1Schema = OwnerReservationPayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) => checkContent(value, LOCAL_AA_DOMAINS.ownerReservation, context))
export type LocalAaOwnerReservationV1 = z.infer<typeof LocalAaOwnerReservationV1Schema>
export const LocalAaPairOwnerReservationV1Schema = LocalAaOwnerReservationV1Schema
export type LocalAaPairOwnerReservationV1 = LocalAaOwnerReservationV1

const OwnerReleasePayloadSchema = z
  .object({
    schema: z.literal("goppi.local_aa_pair_owner_release.v1"),
    alias: LocalAliasSchema,
    aa_run_id: DigestSchema,
    enrollment_digest: DigestSchema,
    arm_order: LocalAaArmOrderSchema,
    generation: z
      .number()
      .int()
      .min(0)
      .max(LOCAL_AA_LIMITS.maxOwnerGenerations - 1),
    owner_instance_id: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9._:-]+$/),
  })
  .strict()
  .readonly()
export const LocalAaOwnerReleaseV1Schema = OwnerReleasePayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) => checkContent(value, LOCAL_AA_DOMAINS.ownerRelease, context))
export type LocalAaOwnerReleaseV1 = z.infer<typeof LocalAaOwnerReleaseV1Schema>
export const LocalAaPairOwnerReleaseV1Schema = LocalAaOwnerReleaseV1Schema
export type LocalAaPairOwnerReleaseV1 = LocalAaOwnerReleaseV1

export const CompletionPayloadSchema = z
  .object({
    schema: z.literal("goppi.local_aa_pair_completion.v1"),
    alias: LocalAliasSchema,
    aa_run_id: DigestSchema,
    plan_digest: DigestSchema,
    enrollment_digest: DigestSchema,
    result_digest: DigestSchema,
    state: z.literal("committed"),
  })
  .strict()
  .readonly()
export const LocalAaPairCompletionV1Schema = CompletionPayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) => checkContent(value, LOCAL_AA_DOMAINS.completion, context))
export type LocalAaPairCompletionV1 = z.infer<typeof LocalAaPairCompletionV1Schema>

export const LocalAaPairSummaryV1Schema = z
  .object({
    schema: z.literal("goppi.local_aa_pair_summary.v1"),
    alias: LocalAliasSchema,
    aa_run_id: DigestSchema,
    status: z.enum(["complete", "partial"]),
    terminal_reason: z.enum(["completed", "budget", "executor_unavailable", "explicit_partial"]),
    result_digest: DigestSchema,
    completion_digest: DigestSchema,
    planned_pairs: z.number().int().positive(),
    complete_pairs: z.number().int().nonnegative(),
    missing_pairs: z.number().int().nonnegative(),
    paired_counts: LocalAaPairedCountsV1Schema,
    descriptive_interval: ScoreIntervalSchema.optional(),
    target_improvement: z
      .object({
        read: z.enum(["pass", "fail", "not_measured"]),
        minimum_pairs: z.number().int().positive(),
        minimum_meaningful_improvement: z.number().gt(0).lt(1),
      })
      .strict()
      .readonly(),
    execution_assurance: LocalAaExecutionAssuranceV1Schema,
    limitations: z.array(LocalAaLimitationSchema).readonly().refine(isSortedUnique),
    private_data_access: PrivateDataAccessSchema.optional(),
    artifacts: z
      .object({
        plan: z.string(),
        enrollment: z.string(),
        result: z.string(),
        completion: z.string(),
      })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly()
  .superRefine((summary, context) => {
    checkLocalAaSummary(summary, context)
  })
export type LocalAaPairSummaryV1 = z.infer<typeof LocalAaPairSummaryV1Schema>

export function createLocalAaPairSummary(
  resultInput: unknown,
  completionInput: unknown,
): LocalAaPairSummaryV1 {
  const result = LocalAaPairResultV1Schema.parse(resultInput)
  const completion = LocalAaPairCompletionV1Schema.parse(completionInput)
  if (
    completion.alias !== result.alias ||
    completion.aa_run_id !== result.aa_run_id ||
    completion.plan_digest !== result.plan_digest ||
    completion.enrollment_digest !== result.enrollment_digest ||
    completion.result_digest !== result.content_digest
  ) {
    throw new LocalAaError("LOCAL_AA_COMMITTED_RESULT_INVALID")
  }
  const root = `.goppi/aa-pairs/${result.alias}`
  return LocalAaPairSummaryV1Schema.parse({
    schema: "goppi.local_aa_pair_summary.v1",
    alias: result.alias,
    aa_run_id: result.aa_run_id,
    status: result.status,
    terminal_reason: result.terminal_reason,
    result_digest: result.content_digest,
    completion_digest: completion.content_digest,
    planned_pairs: result.projection.planned_pairs,
    complete_pairs: result.projection.complete_pairs,
    missing_pairs: result.projection.missing_pairs,
    paired_counts: result.projection.paired_counts,
    ...(result.projection.descriptive_interval === undefined
      ? {}
      : { descriptive_interval: result.projection.descriptive_interval }),
    target_improvement: {
      read: result.projection.target_improvement.read,
      minimum_pairs: result.projection.target_improvement.minimum_pairs,
      minimum_meaningful_improvement:
        result.projection.target_improvement.minimum_meaningful_improvement,
    },
    execution_assurance: result.execution_assurance,
    limitations: result.limitations,
    private_data_access:
      result.execution_assurance.started_runner_attempts === 0 ? "unknown" : "blocked",
    artifacts: {
      plan: `${root}/plan.json`,
      enrollment: `${root}/enrollment.json`,
      result: `${root}/result.json`,
      completion: `${root}/completed.json`,
    },
  })
}

export function serializeLocalAaPairSummary(summaryInput: unknown): string {
  return `${canonicalJson(LocalAaPairSummaryV1Schema.parse(summaryInput))}\n`
}

export function calculateLocalAaAuthoringDigest(input: unknown): string {
  assertNotRemovedGoppiDocumentWithPolicy(input)
  const authoring = LocalAaPairPlanAuthoringV1Schema.parse(input)
  return contentDigest(LOCAL_AA_DOMAINS.authoring, authoring)
}

export function createLocalAaPairPlan(
  input: Readonly<{
    forSelfImprovementGate?: boolean
    readonly authoring: unknown
    approvedDraftDigest: string
    integrityKey: Uint8Array
  }>,
): LocalAaPairPlanV1 {
  assertNotRemovedGoppiDocumentWithPolicy(input.authoring)
  assertGateStatement("lock", input.forSelfImprovementGate)
  const authoring = LocalAaPairPlanAuthoringV1Schema.parse(input.authoring)
  const approvedDraft = DigestSchema.parse(input.approvedDraftDigest)
  const payload = LocalAaPairPlanPayloadV1Schema.parse({
    ...authoring,
    schema: "goppi.local_aa_pair_plan.v1",
    approved_draft: approvedDraft,
    authoring_reference: authoring.approved_draft,
    authoring_digest: calculateLocalAaAuthoringDigest(authoring),
    measurement_policy_digest: calculateMeasurementPolicyDigest(authoring.measurement_policy),
  })
  return sealWithSchema(
    payload,
    LOCAL_AA_DOMAINS.plan,
    LOCAL_AA_DOMAINS.planAuth,
    input.integrityKey,
    LocalAaPairPlanV1Schema,
  )
}

export function deriveLocalAaAttemptId(
  aaRunId: string,
  armPosition: 0 | 1,
  arm: LocalAaArm,
  caseId: string,
  operation: "runner" | "verifier",
  backend: "docker" | "native" = "docker",
): string {
  return calculateLengthPrefixedSha256([
    backend === "native" ? "goppi:local-aa-native-attempt-id:v2" : LOCAL_AA_DOMAINS.attemptId,
    DigestSchema.parse(aaRunId),
    String(armPosition),
    LocalAaArmSchema.parse(arm),
    LocalAaCaseIdSchema.parse(caseId),
    operation,
  ]).slice("sha256:".length)
}

export const localAaAttemptId = deriveLocalAaAttemptId

export function deriveLocalAaExpectedPublicIdentityDigest(identity: unknown): string {
  return contentDigest(LOCAL_AA_DOMAINS.expectedPublicIdentity, identity)
}

export function createLocalAaRequestCommitment(
  request: DockerProcessRequest,
  integrityKey: Uint8Array,
  expectedPublicIdentity?: unknown,
): LocalAaRequestCommitmentV1 {
  const validated = validateDockerProcessRequest(request)
  if (!validated.ok) throw new LocalAaError("LOCAL_AA_INPUT_INVALID")
  if (validated.request.operation === "candidate_output")
    throw new LocalAaError("LOCAL_AA_INPUT_INVALID")
  if ((validated.request.operation === "verifier") !== (expectedPublicIdentity !== undefined)) {
    throw new LocalAaError("LOCAL_AA_INPUT_INVALID")
  }
  const validatedRequest = validated.request
  const publicIdentity = {
    schema: validatedRequest.schema,
    attempt_id: validatedRequest.attempt_id,
    operation: validatedRequest.operation,
    image_repo_digest: validatedRequest.image_repo_digest,
    executable: validatedRequest.executable,
    working_directory: validatedRequest.working_directory,
    network: validatedRequest.network,
    limits: validatedRequest.limits,
    ...(validatedRequest.schema === "goppi.docker_process_request.v2"
      ? {
          harness_snapshot: validatedRequest.harness_snapshot,
          work_tmpfs_bytes: validatedRequest.work_tmpfs_bytes,
          public_environment_names: Object.keys(validatedRequest.environment).sort(),
          private_environment_names: [...validatedRequest.private_environment_names].sort(),
        }
      : { public_environment_names: Object.keys(validatedRequest.environment).sort() }),
    stdin_max_bytes: validatedRequest.stdin.max_bytes,
  }
  return LocalAaRequestCommitmentV1Schema.parse({
    schema: "goppi.local_aa_request_commitment.v1",
    request_digest: validated.requestDigest,
    public_identity_digest: contentDigest(LOCAL_AA_DOMAINS.requestPublicIdentity, publicIdentity),
    argv_digest: localAaArgvDigest(validatedRequest.argv),
    environment_digest: contentDigest(
      LOCAL_AA_DOMAINS.requestEnvironment,
      Object.fromEntries(
        Object.entries(validatedRequest.environment).sort(([left], [right]) =>
          left.localeCompare(right),
        ),
      ),
    ),
    stdin_max_bytes: validatedRequest.stdin.max_bytes,
    stdin_fingerprint: stdinFingerprint(validatedRequest.stdin.content, integrityKey),
    ...(expectedPublicIdentity === undefined
      ? {}
      : {
          expected_public_identity_digest:
            deriveLocalAaExpectedPublicIdentityDigest(expectedPublicIdentity),
        }),
  })
}

export const sealLocalAaPairEnrollment = sealer(
  EnrollmentPayloadSchema,
  LocalAaPairEnrollmentV1Schema,
  LOCAL_AA_DOMAINS.enrollment,
  LOCAL_AA_DOMAINS.enrollmentAuth,
)
export const sealLocalAaProcessObservation = sealer(
  ProcessObservationPayloadSchema,
  LocalAaProcessObservationV1Schema,
  LOCAL_AA_DOMAINS.observation,
  LOCAL_AA_DOMAINS.observationAuth,
)
export const sealLocalAaParsedOutcome = sealer(
  ParsedOutcomePayloadSchema,
  LocalAaParsedOutcomeV1Schema,
  LOCAL_AA_DOMAINS.outcome,
  LOCAL_AA_DOMAINS.outcomeAuth,
)
export const sealLocalAaPairResult = sealer(
  ResultPayloadSchema,
  LocalAaPairResultV1Schema,
  LOCAL_AA_DOMAINS.result,
  LOCAL_AA_DOMAINS.resultAuth,
)
export const sealLocalAaOwnerReservation = sealer(
  OwnerReservationPayloadSchema,
  LocalAaOwnerReservationV1Schema,
  LOCAL_AA_DOMAINS.ownerReservation,
  LOCAL_AA_DOMAINS.ownerReservationAuth,
)
export const sealLocalAaOwnerRelease = sealer(
  OwnerReleasePayloadSchema,
  LocalAaOwnerReleaseV1Schema,
  LOCAL_AA_DOMAINS.ownerRelease,
  LOCAL_AA_DOMAINS.ownerReleaseAuth,
)
export const sealLocalAaPairCompletion = sealer(
  CompletionPayloadSchema,
  LocalAaPairCompletionV1Schema,
  LOCAL_AA_DOMAINS.completion,
  LOCAL_AA_DOMAINS.completionAuth,
)

const verifyDockerAaPairPlan = verifier(LocalAaPairPlanV1Schema, LOCAL_AA_DOMAINS.planAuth)
export const verifyLocalAaPairPlan = (input: unknown, key: Uint8Array): LocalAaPairPlanV1 => {
  assertNotRemovedGoppiDocumentWithPolicy(input)
  return verifyDockerAaPairPlan(input, key)
}
export const verifyLocalAaPairEnrollment = verifier(
  LocalAaPairEnrollmentV1Schema,
  LOCAL_AA_DOMAINS.enrollmentAuth,
)
export const verifyLocalAaProcessObservation = verifier(
  LocalAaProcessObservationV1Schema,
  LOCAL_AA_DOMAINS.observationAuth,
)
export const verifyLocalAaParsedOutcome = verifier(
  LocalAaParsedOutcomeV1Schema,
  LOCAL_AA_DOMAINS.outcomeAuth,
)
export const verifyLocalAaPairResult = verifier(
  LocalAaPairResultV1Schema,
  LOCAL_AA_DOMAINS.resultAuth,
)
export const verifyLocalAaOwnerReservation = verifier(
  LocalAaOwnerReservationV1Schema,
  LOCAL_AA_DOMAINS.ownerReservationAuth,
)
export const verifyLocalAaOwnerRelease = verifier(
  LocalAaOwnerReleaseV1Schema,
  LOCAL_AA_DOMAINS.ownerReleaseAuth,
)
export const verifyLocalAaPairCompletion = verifier(
  LocalAaPairCompletionV1Schema,
  LOCAL_AA_DOMAINS.completionAuth,
)

function sealer<TPayload, TSealed>(
  payloadSchema: z.ZodType<TPayload>,
  sealedSchema: z.ZodType<TSealed>,
  contentDomain: string,
  authDomain: string,
): (input: unknown, integrityKey: Uint8Array) => TSealed {
  return (input, integrityKey) => {
    const payload = payloadSchema.parse(input)
    return sealWithSchema(payload, contentDomain, authDomain, integrityKey, sealedSchema)
  }
}

function verifier<T>(schema: z.ZodType<T>, authDomain: string) {
  return (input: unknown, integrityKey: Uint8Array): T => {
    const parsed = schema.parse(input)
    const { authentication_tag: tag, ...authenticated } = parsed as T & {
      authentication_tag: string
    }
    const expected = authenticationTag(authDomain, authenticated, integrityKey)
    if (!safeDigestEqual(tag, expected)) throw new LocalAaError("LOCAL_AA_ARTIFACT_INVALID")
    return parsed
  }
}

function sealWithSchema<T>(
  payload: unknown,
  contentDomain: string,
  authDomain: string,
  integrityKey: Uint8Array,
  schema: z.ZodType<T>,
): T {
  const withDigest = {
    ...(payload as object),
    content_digest: contentDigest(contentDomain, payload),
  }
  return schema.parse({
    ...withDigest,
    authentication_tag: authenticationTag(authDomain, withDigest, integrityKey),
  })
}

/** The digest a Docker pair's request commitment keeps of its argv. */
export function localAaArgvDigest(argv: readonly string[]): string {
  return contentDigest(LOCAL_AA_DOMAINS.requestArgv, argv)
}

function contentDigest(domain: string, value: unknown): string {
  return calculateLengthPrefixedSha256([domain, canonicalJson(value)])
}

function authenticationTag(domain: string, value: unknown, integrityKey: Uint8Array): string {
  assertIntegrityKey(integrityKey)
  return `sha256:${createHmac("sha256", integrityKey)
    .update(domain, "utf8")
    .update(Buffer.from([0]))
    .update(canonicalJson(value), "utf8")
    .digest("hex")}`
}

function stdinFingerprint(stdin: string, integrityKey: Uint8Array): string {
  assertIntegrityKey(integrityKey)
  return `sha256:${createHmac("sha256", integrityKey)
    .update(LOCAL_AA_DOMAINS.requestStdin, "utf8")
    .update(Buffer.from([0]))
    .update(stdin, "utf8")
    .digest("hex")}`
}

function assertIntegrityKey(key: Uint8Array): void {
  if (key.byteLength !== 32) throw new LocalAaError("LOCAL_AA_INPUT_INVALID")
}

function safeDigestEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left.slice("sha256:".length), "hex")
  const rightBytes = Buffer.from(right.slice("sha256:".length), "hex")
  return leftBytes.byteLength === rightBytes.byteLength && timingSafeEqual(leftBytes, rightBytes)
}

function withoutAuthAndDigest(value: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const {
    content_digest: _contentDigest,
    authentication_tag: _authenticationTag,
    ...payload
  } = value
  return payload
}

function checkContent(
  value: Readonly<Record<string, unknown>> & { readonly content_digest?: unknown },
  domain: string,
  context: z.RefinementCtx,
): void {
  if (value.content_digest !== contentDigest(domain, withoutAuthAndDigest(value))) {
    context.addIssue({ code: "custom", message: "content digest mismatch" })
  }
}

function isSortedUnique(values: readonly string[]): boolean {
  return values.every((value, index) => index === 0 || (values[index - 1] ?? "") < value)
}
