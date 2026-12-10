import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../contracts/common.js"
import { DevelopmentStageSchema } from "../contracts/stage.js"
import { type EvalTrace, EvalTraceSchema } from "../contracts/trace.js"
import { type Evalset, EvalsetSchema, PartitionReceiptSchema } from "../evalset/types.js"
import { bindVerifierOutcomes } from "./bind.js"
import { getTraceIdentities } from "./identity.js"
import { normalizeSafeIdentifier } from "./safe-identifier.js"
import { calculateTraceDigest } from "./trace-digest.js"
import { type VerifierEvidenceBundle, VerifierEvidenceBundleSchema } from "./types.js"

const ROSTER_DIGEST_DOMAIN = "goppi:paired-trajectory-roster:v1"
const CONTEXT_DIGEST_DOMAIN = "goppi:paired-trajectory-context:v1"
const UNIT_DIGEST_DOMAIN = "goppi:paired-trajectory-unit:v1"
const POLICY_DIGEST_DOMAIN = "goppi:paired-trajectory-retention-policy:v1"

export const PAIRED_TRAJECTORY_LIMITS = Object.freeze({
  maxRunBytes: 67_108_864,
  maxAdmissionBytes: 16_384,
  maxUnavailableBytes: 8_192,
  maxSlotBytes: 1_048_576,
  minSlotBytes: 111_820,
  maxPlannedUnits: 600,
  minPlannedUnits: 6,
  maxSpansPerUnit: 10_000,
  maxAttributeDepth: 32,
})

export const PAIRED_TRAJECTORY_CAPTURE_PROFILE = "native_pi_1_3_lifecycle.v1" as const
export const PAIRED_TRAJECTORY_CAPTURE_PROFILE_PI_1_5 = "native_pi_1_5_lifecycle.v1" as const
export const PairedTrajectoryCaptureProfileSchema = z.enum([
  PAIRED_TRAJECTORY_CAPTURE_PROFILE,
  PAIRED_TRAJECTORY_CAPTURE_PROFILE_PI_1_5,
])
export type PairedTrajectoryCaptureProfile = z.infer<typeof PairedTrajectoryCaptureProfileSchema>

export function pairedTrajectoryCaptureProfileForRunner(
  profile: "pi_1_3_0" | "pi_1_5_0",
): PairedTrajectoryCaptureProfile {
  return profile === "pi_1_3_0"
    ? PAIRED_TRAJECTORY_CAPTURE_PROFILE
    : PAIRED_TRAJECTORY_CAPTURE_PROFILE_PI_1_5
}

export const PairedTrajectoryUnitIdentitySchema = z
  .object({
    cycle_run_id: DigestSchema,
    stage_run_id: DigestSchema,
    stage: DevelopmentStageSchema,
    stage_input_digest: DigestSchema,
    repeat_index: z.number().int().min(0).max(99),
    repeat_run_id: DigestSchema,
    arm: z.enum(["baseline", "candidate"]),
  })
  .strict()
  .readonly()
export type PairedTrajectoryUnitIdentity = z.infer<typeof PairedTrajectoryUnitIdentitySchema>

const BoundedIdentifierSchema = z
  .string()
  .min(1)
  .max(128)
  .refine((value) => normalizeSafeIdentifier(value) === value, "unsafe trajectory identifier")

export const PairedTrajectorySourceContextSchema = z
  .object({
    plan_digest: DigestSchema,
    execution_identity_digest: DigestSchema,
    approved_draft_digest: DigestSchema,
    evalset_digest: DigestSchema,
    split_policy_digest: DigestSchema,
    assignment_digest: DigestSchema,
    config_digest: DigestSchema,
    runner_profile: z.enum(["pi_1_3_0", "pi_1_5_0"]),
    runner_model: BoundedIdentifierSchema,
    runner_base_identity_digest: DigestSchema,
    verifier_profile_identity_digest: DigestSchema,
    verifier_runtime_digest: DigestSchema,
    baseline_snapshot_digest: DigestSchema,
    candidate_snapshot_digest: DigestSchema,
    harness_identity_digest: DigestSchema,
    primary_policy_digest: DigestSchema,
    budget_policy_digest: DigestSchema,
    declared_repeats: z.number().int().min(1).max(100),
    roster_count: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    roster_digest: DigestSchema,
  })
  .strict()
  .readonly()
export type PairedTrajectorySourceContext = z.infer<typeof PairedTrajectorySourceContextSchema>

export const PairedTrajectoryRetentionPolicySchema = z
  .object({
    schema: z.literal("goppi.paired_trajectory_retention_policy.v1"),
    planned_unit_count: z.number().int().min(6).max(600),
    slot_quota_bytes: z
      .number()
      .int()
      .min(PAIRED_TRAJECTORY_LIMITS.minSlotBytes)
      .max(PAIRED_TRAJECTORY_LIMITS.maxSlotBytes),
    max_spans_per_unit: z.literal(PAIRED_TRAJECTORY_LIMITS.maxSpansPerUnit),
    max_attribute_depth: z.literal(PAIRED_TRAJECTORY_LIMITS.maxAttributeDepth),
    max_unavailable_bytes: z.literal(PAIRED_TRAJECTORY_LIMITS.maxUnavailableBytes),
  })
  .strict()
  .readonly()
  .superRefine((policy, context) => {
    if (policy.slot_quota_bytes !== calculatePairedTrajectorySlotQuota(policy.planned_unit_count))
      context.addIssue({ code: "custom", message: "trajectory slot quota mismatch" })
  })
export type PairedTrajectoryRetentionPolicy = z.infer<typeof PairedTrajectoryRetentionPolicySchema>

export const PairedTrajectoryAdmissionFactsSchema = z
  .object({
    cycle_run_id: DigestSchema,
    plan_digest: DigestSchema,
    execution_identity_digest: DigestSchema,
    core_reservation_digest: DigestSchema,
    capture_profile: PairedTrajectoryCaptureProfileSchema,
    planned_repeat_count: z.number().int().min(1).max(100),
    planned_unit_count: z.number().int().min(6).max(600),
    retention_policy: PairedTrajectoryRetentionPolicySchema,
    policy_digest: DigestSchema,
  })
  .strict()
  .readonly()
  .superRefine((admission, context) => {
    if (admission.planned_unit_count !== admission.retention_policy.planned_unit_count)
      context.addIssue({ code: "custom", message: "trajectory planned unit count mismatch" })
    if (admission.planned_unit_count !== 6 * admission.planned_repeat_count)
      context.addIssue({ code: "custom", message: "trajectory repeat unit count mismatch" })
    if (
      admission.policy_digest !== calculatePairedTrajectoryPolicyDigest(admission.retention_policy)
    )
      context.addIssue({ code: "custom", message: "trajectory policy digest mismatch" })
  })
export type PairedTrajectoryAdmissionFacts = z.infer<typeof PairedTrajectoryAdmissionFactsSchema>

const CaseOriginSchema = z.discriminatedUnion("origin", [
  z
    .object({ case_id: z.string().min(1), origin: z.literal("pi_lifecycle") })
    .strict()
    .readonly(),
  z
    .object({
      case_id: z.string().min(1),
      origin: z.literal("receipt_derived"),
      runner_attempt_id: z.string().min(1).max(256),
      recovery: z.enum(["replayed_missing_answer", "preserved_recorded_endpoint"]),
    })
    .strict()
    .readonly(),
  z
    .object({ case_id: z.string().min(1), origin: z.literal("interrupted") })
    .strict()
    .readonly(),
  z
    .object({ case_id: z.string().min(1), origin: z.literal("malformed") })
    .strict()
    .readonly(),
])
export type PairedTrajectoryCaseOrigin = z.infer<typeof CaseOriginSchema>

export const PairedTrajectoryVerifierObservationSchema = z.discriminatedUnion("status", [
  z
    .object({
      case_id: z.string().min(1),
      status: z.literal("observed"),
      attempt_id: z.string().min(1).max(256),
      receipt_identity_digest: DigestSchema,
      expected_public_identity_digest: DigestSchema,
    })
    .strict()
    .readonly(),
  z
    .object({ case_id: z.string().min(1), status: z.literal("not_observed") })
    .strict()
    .readonly(),
])
export type PairedTrajectoryVerifierObservation = z.infer<
  typeof PairedTrajectoryVerifierObservationSchema
>

export const PairedTrajectorySourceAvailabilitySchema = z.enum([
  "retained",
  "not_retained",
  "unsupported",
  "interrupted",
  "malformed",
  "storage_failure",
])
export type PairedTrajectorySourceAvailability = z.infer<
  typeof PairedTrajectorySourceAvailabilitySchema
>

export const PairedTrajectoryUnavailableReasonSchema = z.enum([
  "capture_limit_exceeded",
  "capture_policy_unrecorded",
  "recovered_bundle_not_retained",
  "capture_completion_missing",
  "profile_not_supported",
  "pi_lifecycle_interrupted",
  "pi_lifecycle_malformed",
  "receipt_derived_trace",
  "source_storage_write_failed",
  "no_evaluated_outcomes",
])
export type PairedTrajectoryUnavailableReason = z.infer<
  typeof PairedTrajectoryUnavailableReasonSchema
>

const CaptureCommonSchema = z
  .object({
    unit: PairedTrajectoryUnitIdentitySchema,
    context: PairedTrajectorySourceContextSchema,
    bundle_digest: DigestSchema,
    roster_count: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    roster_digest: DigestSchema,
  })
  .strict()

export const PairedTrajectoryRetainedCaptureSchema = CaptureCommonSchema.extend({
  source_availability: z.literal("retained"),
  unavailable_reason: z.null(),
  capture_completeness: z.literal("complete"),
  trace_digest: DigestSchema,
  trace: EvalTraceSchema,
  verifier_observations: z.array(PairedTrajectoryVerifierObservationSchema).min(1).readonly(),
})
  .strict()
  .readonly()
export type PairedTrajectoryRetainedCapture = z.infer<typeof PairedTrajectoryRetainedCaptureSchema>

export const PairedTrajectoryUnavailableCaptureSchema = CaptureCommonSchema.extend({
  source_availability: PairedTrajectorySourceAvailabilitySchema.exclude(["retained"]),
  unavailable_reason: PairedTrajectoryUnavailableReasonSchema,
  capture_completeness: z.literal("incomplete"),
})
  .strict()
  .readonly()
  .superRefine((capture, context) => {
    if (!availabilityReasonMatches(capture.source_availability, capture.unavailable_reason))
      context.addIssue({ code: "custom", message: "trajectory availability reason mismatch" })
  })
export type PairedTrajectoryUnavailableCapture = z.infer<
  typeof PairedTrajectoryUnavailableCaptureSchema
>

export const PairedTrajectoryCaptureSchema = z.union([
  PairedTrajectoryRetainedCaptureSchema,
  PairedTrajectoryUnavailableCaptureSchema,
])
export type PairedTrajectoryCapture = z.infer<typeof PairedTrajectoryCaptureSchema>

/**
 * Post-bind application fact. The paired execution owner emits it only after its ordinary
 * `bindVerifierOutcomes` call succeeds; the bounded capture preflight may therefore classify an
 * oversized trace without recursively reparsing attacker-shaped span metadata first.
 */
export type PairedTrajectoryArmFact = Readonly<{
  unit: PairedTrajectoryUnitIdentity
  context: PairedTrajectorySourceContext
  bundle: VerifierEvidenceBundle
  trace: EvalTrace
  evalset: Evalset
  receipt: z.infer<typeof PartitionReceiptSchema>
  expected_case_ids: readonly string[]
  case_origins: readonly PairedTrajectoryCaseOrigin[]
  verifier_observations: readonly PairedTrajectoryVerifierObservation[]
}>

export const PairedTrajectoryAuthenticatedRunnerObservationSchema = z
  .object({
    unit: PairedTrajectoryUnitIdentitySchema,
    case_id: z.string().min(1),
    operation: z.literal("runner"),
    attempt_id: z.string().min(1).max(256),
    recorded_disposition: z.enum(["infra", "agent_timeout", "agent_budget", "agent_transport"]),
  })
  .strict()
  .readonly()
export type PairedTrajectoryAuthenticatedRunnerObservation = z.infer<
  typeof PairedTrajectoryAuthenticatedRunnerObservationSchema
>

export const PairedTrajectoryResumeEvidenceSchema = z
  .object({
    observations: z.array(PairedTrajectoryAuthenticatedRunnerObservationSchema).readonly(),
    replay_attempt_ids: z.array(z.string().min(1).max(256)).readonly(),
  })
  .strict()
  .readonly()
export type PairedTrajectoryResumeEvidence = z.infer<typeof PairedTrajectoryResumeEvidenceSchema>

export const PairedTrajectoryProjectedSpanSchema = z.discriminatedUnion("kind", [
  z
    .object({ span_id: z.string().min(1), kind: z.literal("llm") })
    .strict()
    .readonly(),
  z
    .object({
      span_id: z.string().min(1),
      kind: z.literal("tool"),
      tool_name: BoundedIdentifierSchema,
      status: z.enum(["ok", "error"]),
    })
    .strict()
    .readonly(),
])
export type PairedTrajectoryProjectedSpan = z.infer<typeof PairedTrajectoryProjectedSpanSchema>

export const PairedTrajectoryProjectedCaseSchema = z
  .object({
    case_id: z.string().min(1),
    spans: z.array(PairedTrajectoryProjectedSpanSchema).max(10_000).readonly(),
  })
  .strict()
  .readonly()
export type PairedTrajectoryProjectedCase = z.infer<typeof PairedTrajectoryProjectedCaseSchema>

export const PairedTrajectoryRowKeySchema = z
  .object({
    cycle_run_id: DigestSchema,
    stage_run_id: DigestSchema,
    repeat_run_id: DigestSchema,
    stage: DevelopmentStageSchema,
    split: z.enum(["explore", "confirm"]),
    case_id: z.string().min(1),
    arm: z.enum(["baseline", "candidate"]),
    repeat_index: z.number().int().min(0).max(99),
  })
  .strict()
  .readonly()
export type PairedTrajectoryRowKey = z.infer<typeof PairedTrajectoryRowKeySchema>

export const PairedTrajectoryResolvedCaseSchema = z
  .object({
    row_key: PairedTrajectoryRowKeySchema,
    evidence_digest: DigestSchema,
    trace_digest: DigestSchema,
    verifier: z
      .object({ verifier_id: z.string().min(1).max(128), verifier_digest: DigestSchema })
      .strict()
      .readonly(),
    verifier_observation: PairedTrajectoryVerifierObservationSchema.nullable(),
    spans: z.array(PairedTrajectoryProjectedSpanSchema).max(10_000).readonly(),
  })
  .strict()
  .readonly()
export type PairedTrajectoryResolvedCase = z.infer<typeof PairedTrajectoryResolvedCaseSchema>

export const PairedTrajectoryResolvedUnitSchema = z
  .object({
    schema: z.literal("goppi.paired_trajectory_resolved_unit.v1"),
    unit: PairedTrajectoryUnitIdentitySchema,
    context: PairedTrajectorySourceContextSchema.nullable(),
    capture_profile: PairedTrajectoryCaptureProfileSchema.nullable(),
    bundle_digest: DigestSchema,
    source_availability: PairedTrajectorySourceAvailabilitySchema,
    unavailable_reason: PairedTrajectoryUnavailableReasonSchema.nullable(),
    capture_completeness: z.enum(["complete", "incomplete"]),
    roster_count: z.number().int().min(1).max(10_000),
    roster_digest: DigestSchema,
    cases: z.array(PairedTrajectoryResolvedCaseSchema).min(1).max(10_000).readonly(),
  })
  .strict()
  .readonly()
  .superRefine((unit, context) => {
    if (unit.source_availability === "retained") {
      if (unit.unavailable_reason !== null || unit.capture_completeness !== "complete")
        context.addIssue({ code: "custom", message: "retained trajectory state mismatch" })
    } else if (
      unit.unavailable_reason === null ||
      unit.capture_completeness !== "incomplete" ||
      !availabilityReasonMatches(unit.source_availability, unit.unavailable_reason)
    ) {
      context.addIssue({ code: "custom", message: "unavailable trajectory state mismatch" })
    }
    const contextAbsentState =
      (unit.source_availability === "unsupported" &&
        unit.unavailable_reason === "profile_not_supported") ||
      (unit.source_availability === "not_retained" &&
        unit.unavailable_reason === "capture_policy_unrecorded")
    if ((unit.context === null) !== (unit.capture_profile === null))
      context.addIssue({ code: "custom", message: "resolved trajectory context mismatch" })
    if (
      unit.source_availability === "retained" &&
      (unit.context === null || unit.capture_profile === null)
    )
      context.addIssue({ code: "custom", message: "retained trajectory context missing" })
    if (contextAbsentState !== (unit.context === null && unit.capture_profile === null))
      context.addIssue({ code: "custom", message: "resolved trajectory missing context mismatch" })
  })
export type PairedTrajectoryResolvedUnit = z.infer<typeof PairedTrajectoryResolvedUnitSchema>

export class PairedTrajectoryError extends Error {
  constructor(
    readonly code:
      | "PAIRED_TRAJECTORY_INPUT_INVALID"
      | "PAIRED_TRAJECTORY_ROSTER_MISMATCH"
      | "PAIRED_TRAJECTORY_BINDING_MISMATCH"
      | "PAIRED_TRAJECTORY_PROJECTION_INVALID"
      | "PAIRED_TRAJECTORY_CAPTURE_CONFLICT",
    options?: ErrorOptions,
  ) {
    super(code, options)
    this.name = "PairedTrajectoryError"
  }
}

export function calculatePairedTrajectorySlotQuota(plannedUnitCount: number): number {
  if (
    !Number.isInteger(plannedUnitCount) ||
    plannedUnitCount < PAIRED_TRAJECTORY_LIMITS.minPlannedUnits ||
    plannedUnitCount > PAIRED_TRAJECTORY_LIMITS.maxPlannedUnits
  )
    throw new PairedTrajectoryError("PAIRED_TRAJECTORY_INPUT_INVALID")
  return Math.min(
    PAIRED_TRAJECTORY_LIMITS.maxSlotBytes,
    Math.floor(
      (PAIRED_TRAJECTORY_LIMITS.maxRunBytes - PAIRED_TRAJECTORY_LIMITS.maxAdmissionBytes) /
        plannedUnitCount,
    ),
  )
}

export function createPairedTrajectoryRetentionPolicy(
  plannedUnitCount: number,
): PairedTrajectoryRetentionPolicy {
  return PairedTrajectoryRetentionPolicySchema.parse({
    schema: "goppi.paired_trajectory_retention_policy.v1",
    planned_unit_count: plannedUnitCount,
    slot_quota_bytes: calculatePairedTrajectorySlotQuota(plannedUnitCount),
    max_spans_per_unit: PAIRED_TRAJECTORY_LIMITS.maxSpansPerUnit,
    max_attribute_depth: PAIRED_TRAJECTORY_LIMITS.maxAttributeDepth,
    max_unavailable_bytes: PAIRED_TRAJECTORY_LIMITS.maxUnavailableBytes,
  })
}

export function calculatePairedTrajectoryPolicyDigest(
  input: PairedTrajectoryRetentionPolicy,
): string {
  return calculateLengthPrefixedSha256([
    POLICY_DIGEST_DOMAIN,
    canonicalJson(PairedTrajectoryRetentionPolicySchema.parse(input)),
  ])
}

export function calculatePairedTrajectoryRosterDigest(caseIds: readonly string[]): string {
  const parsed = z.array(z.string().min(1)).min(1).readonly().parse(caseIds)
  if (new Set(parsed).size !== parsed.length)
    throw new PairedTrajectoryError("PAIRED_TRAJECTORY_ROSTER_MISMATCH")
  return calculateLengthPrefixedSha256([ROSTER_DIGEST_DOMAIN, ...parsed])
}

export function calculatePairedTrajectoryUnitDigest(input: PairedTrajectoryUnitIdentity): string {
  return calculateLengthPrefixedSha256([
    UNIT_DIGEST_DOMAIN,
    canonicalJson(PairedTrajectoryUnitIdentitySchema.parse(input)),
  ])
}

export function calculatePairedTrajectoryContextDigest(
  input: PairedTrajectorySourceContext,
): string {
  return calculateLengthPrefixedSha256([
    CONTEXT_DIGEST_DOMAIN,
    canonicalJson(PairedTrajectorySourceContextSchema.parse(input)),
  ])
}

export function buildPairedTrajectoryCapture(
  input: PairedTrajectoryArmFact,
  policyInput: PairedTrajectoryRetentionPolicy,
): PairedTrajectoryCapture {
  const policy = PairedTrajectoryRetentionPolicySchema.parse(policyInput)
  const unit = PairedTrajectoryUnitIdentitySchema.parse(input.unit)
  const context = PairedTrajectorySourceContextSchema.parse(input.context)
  const bundle = VerifierEvidenceBundleSchema.parse(input.bundle)
  const expectedCaseIds = parseExactRoster(input.expected_case_ids, context)
  const origins = parseCaseOrigins(input.case_origins, expectedCaseIds)
  assertBundleIdentity(bundle, unit, context, expectedCaseIds)
  const common = {
    unit,
    context,
    bundle_digest: bundle.content_digest,
    roster_count: expectedCaseIds.length,
    roster_digest: context.roster_digest,
  }
  const unavailable = unavailableForOrigins(origins)
  if (unavailable !== undefined) {
    if (unavailable.unavailable_reason === "receipt_derived_trace")
      bindExactTrace(input, bundle, expectedCaseIds)
    return PairedTrajectoryUnavailableCaptureSchema.parse({ ...common, ...unavailable })
  }
  const capturePreflight = inspectTraceInput(input.trace, policy.max_attribute_depth)
  if (
    capturePreflight.attributeDepthExceeded ||
    countRawSpans(input.trace) > policy.max_spans_per_unit
  )
    return PairedTrajectoryUnavailableCaptureSchema.parse({
      ...common,
      source_availability: "not_retained",
      unavailable_reason: "capture_limit_exceeded",
      capture_completeness: "incomplete",
    })
  const { trace, traceDigest } = bindExactTrace(input, bundle, expectedCaseIds)
  const spanCount = countSpans(trace)
  const observations = parseVerifierObservations(input.verifier_observations, expectedCaseIds)
  const retained = PairedTrajectoryRetainedCaptureSchema.parse({
    ...common,
    source_availability: "retained",
    unavailable_reason: null,
    capture_completeness: "complete",
    trace_digest: traceDigest,
    trace,
    verifier_observations: observations,
  })
  if (spanCount > policy.max_spans_per_unit || canonicalBytes(retained) > policy.slot_quota_bytes) {
    return PairedTrajectoryUnavailableCaptureSchema.parse({
      ...common,
      source_availability: "not_retained",
      unavailable_reason: "capture_limit_exceeded",
      capture_completeness: "incomplete",
    })
  }
  return retained
}

export function projectPairedTrajectoryTrace(
  traceInput: unknown,
  expectedCaseIds: readonly string[],
): readonly PairedTrajectoryProjectedCase[] {
  if (
    inspectTraceInput(traceInput, PAIRED_TRAJECTORY_LIMITS.maxAttributeDepth).attributeDepthExceeded
  )
    throw new PairedTrajectoryError("PAIRED_TRAJECTORY_PROJECTION_INVALID")
  const trace = EvalTraceSchema.parse(traceInput)
  assertTraceRoster(trace, expectedCaseIds)
  return trace.resourceSpans.map((resource) =>
    PairedTrajectoryProjectedCaseSchema.parse({
      case_id: requiredStringAttribute(resource.resource.attributes, "eval.case_id"),
      spans: resource.scopeSpans.flatMap(({ spans }) => spans.map(projectSpan)),
    }),
  )
}

export function resolvePairedTrajectoryUnit(
  captureInput: PairedTrajectoryCapture,
  bundleInput: VerifierEvidenceBundle,
  expectedCaseIds: readonly string[],
): PairedTrajectoryResolvedUnit {
  const capture = PairedTrajectoryCaptureSchema.parse(captureInput)
  validateCaptureStructure(capture)
  const bundle = VerifierEvidenceBundleSchema.parse(bundleInput)
  if (capture.bundle_digest !== bundle.content_digest)
    throw new PairedTrajectoryError("PAIRED_TRAJECTORY_BINDING_MISMATCH")
  if (capture.source_availability === "retained" && capture.trace_digest !== bundle.trace_digest)
    throw new PairedTrajectoryError("PAIRED_TRAJECTORY_BINDING_MISMATCH")
  const caseIds = parseExactRoster(expectedCaseIds, capture.context)
  assertBundleIdentity(bundle, capture.unit, capture.context, caseIds)
  const projected =
    capture.source_availability === "retained"
      ? new Map(
          projectPairedTrajectoryTrace(capture.trace, caseIds).map((value) => [
            value.case_id,
            value.spans,
          ]),
        )
      : new Map<string, readonly PairedTrajectoryProjectedSpan[]>()
  const verifierObservations =
    capture.source_availability === "retained"
      ? new Map(capture.verifier_observations.map((value) => [value.case_id, value]))
      : new Map<string, PairedTrajectoryVerifierObservation>()
  return PairedTrajectoryResolvedUnitSchema.parse({
    schema: "goppi.paired_trajectory_resolved_unit.v1",
    unit: capture.unit,
    context: capture.context,
    capture_profile: pairedTrajectoryCaptureProfileForRunner(capture.context.runner_profile),
    bundle_digest: capture.bundle_digest,
    source_availability: capture.source_availability,
    unavailable_reason: capture.unavailable_reason,
    capture_completeness: capture.capture_completeness,
    roster_count: capture.roster_count,
    roster_digest: capture.roster_digest,
    cases: resolveCases(capture.unit, bundle, caseIds, projected, verifierObservations),
  })
}

export function createUnavailablePairedTrajectoryResolvedUnit(
  input: Readonly<{
    unit: PairedTrajectoryUnitIdentity
    bundle: VerifierEvidenceBundle
    expected_case_ids: readonly string[]
    source_availability: "unsupported" | "not_retained"
    unavailable_reason: "profile_not_supported" | "capture_policy_unrecorded"
  }>,
): PairedTrajectoryResolvedUnit {
  const unit = PairedTrajectoryUnitIdentitySchema.parse(input.unit)
  const bundle = VerifierEvidenceBundleSchema.parse(input.bundle)
  const caseIds = z
    .array(z.string().min(1))
    .min(1)
    .max(10_000)
    .readonly()
    .parse(input.expected_case_ids)
  if (
    new Set(caseIds).size !== caseIds.length ||
    !availabilityReasonMatches(input.source_availability, input.unavailable_reason)
  )
    throw new PairedTrajectoryError("PAIRED_TRAJECTORY_ROSTER_MISMATCH")
  assertBundleUnitRoster(bundle, unit, caseIds)
  return PairedTrajectoryResolvedUnitSchema.parse({
    schema: "goppi.paired_trajectory_resolved_unit.v1",
    unit,
    context: null,
    capture_profile: null,
    bundle_digest: bundle.content_digest,
    source_availability: input.source_availability,
    unavailable_reason: input.unavailable_reason,
    capture_completeness: "incomplete",
    roster_count: caseIds.length,
    roster_digest: calculatePairedTrajectoryRosterDigest(caseIds),
    cases: resolveCases(unit, bundle, caseIds),
  })
}

export type PairedTrajectoryResolution = Readonly<
  | { action: "publish"; capture: PairedTrajectoryCapture }
  | { action: "reuse_existing"; capture: PairedTrajectoryCapture }
  | {
      action: "preserved_prior_capture"
      capture: PairedTrajectoryCapture
      effective_source_availability: "not_retained"
      effective_unavailable_reason: "recovered_bundle_not_retained"
    }
>

export function resolveCaptureForBundle(
  input: Readonly<{
    expected_unit: PairedTrajectoryUnitIdentity
    expected_context: PairedTrajectorySourceContext
    candidate: PairedTrajectoryCapture
    existing?: PairedTrajectoryCapture
    current_case_origins: readonly PairedTrajectoryCaseOrigin[]
    resume_evidence: PairedTrajectoryResumeEvidence
  }>,
): PairedTrajectoryResolution {
  const unit = PairedTrajectoryUnitIdentitySchema.parse(input.expected_unit)
  const context = PairedTrajectorySourceContextSchema.parse(input.expected_context)
  const candidate = PairedTrajectoryCaptureSchema.parse(input.candidate)
  validateCaptureStructure(candidate)
  assertSameCaptureIdentity(candidate, unit, context)
  if (input.existing === undefined) return { action: "publish", capture: candidate }
  const existing = PairedTrajectoryCaptureSchema.parse(input.existing)
  validateCaptureStructure(existing)
  assertSameCaptureIdentity(existing, unit, context)
  if (existing.bundle_digest === candidate.bundle_digest)
    return { action: "reuse_existing", capture: existing }
  if (
    candidate.source_availability === "not_retained" &&
    candidate.unavailable_reason === "receipt_derived_trace" &&
    hasExactResumeProof(unit, context, input.current_case_origins, input.resume_evidence)
  ) {
    return {
      action: "preserved_prior_capture",
      capture: existing,
      effective_source_availability: "not_retained",
      effective_unavailable_reason: "recovered_bundle_not_retained",
    }
  }
  throw new PairedTrajectoryError("PAIRED_TRAJECTORY_CAPTURE_CONFLICT")
}

function parseExactRoster(
  caseIds: readonly string[],
  context: PairedTrajectorySourceContext,
): readonly string[] {
  const parsed = z.array(z.string().min(1)).min(1).readonly().parse(caseIds)
  if (
    parsed.length !== context.roster_count ||
    calculatePairedTrajectoryRosterDigest(parsed) !== context.roster_digest
  )
    throw new PairedTrajectoryError("PAIRED_TRAJECTORY_ROSTER_MISMATCH")
  return parsed
}

function parseCaseOrigins(
  input: readonly PairedTrajectoryCaseOrigin[],
  caseIds: readonly string[],
): readonly PairedTrajectoryCaseOrigin[] {
  const origins = z.array(CaseOriginSchema).min(1).readonly().parse(input)
  if (
    !sameOrderedValues(
      origins.map(({ case_id }) => case_id),
      caseIds,
    )
  )
    throw new PairedTrajectoryError("PAIRED_TRAJECTORY_ROSTER_MISMATCH")
  return origins
}

function parseVerifierObservations(
  input: readonly PairedTrajectoryVerifierObservation[],
  caseIds: readonly string[],
): readonly PairedTrajectoryVerifierObservation[] {
  const observations = z
    .array(PairedTrajectoryVerifierObservationSchema)
    .min(1)
    .readonly()
    .parse(input)
  if (
    !sameOrderedValues(
      observations.map(({ case_id }) => case_id),
      caseIds,
    )
  )
    throw new PairedTrajectoryError("PAIRED_TRAJECTORY_ROSTER_MISMATCH")
  return observations
}

function unavailableForOrigins(
  origins: readonly PairedTrajectoryCaseOrigin[],
):
  | Pick<
      PairedTrajectoryUnavailableCapture,
      "source_availability" | "unavailable_reason" | "capture_completeness"
    >
  | undefined {
  if (origins.some(({ origin }) => origin === "receipt_derived"))
    return {
      source_availability: "not_retained",
      unavailable_reason: "receipt_derived_trace",
      capture_completeness: "incomplete",
    }
  if (origins.some(({ origin }) => origin === "malformed"))
    return {
      source_availability: "malformed",
      unavailable_reason: "pi_lifecycle_malformed",
      capture_completeness: "incomplete",
    }
  if (origins.some(({ origin }) => origin === "interrupted"))
    return {
      source_availability: "interrupted",
      unavailable_reason: "pi_lifecycle_interrupted",
      capture_completeness: "incomplete",
    }
  return undefined
}

function availabilityReasonMatches(
  availability: Exclude<PairedTrajectorySourceAvailability, "retained">,
  reason: PairedTrajectoryUnavailableReason,
): boolean {
  if (availability === "unsupported") return reason === "profile_not_supported"
  if (availability === "interrupted")
    return reason === "pi_lifecycle_interrupted" || reason === "capture_completion_missing"
  if (availability === "malformed") return reason === "pi_lifecycle_malformed"
  if (availability === "storage_failure") return reason === "source_storage_write_failed"
  return [
    "capture_limit_exceeded",
    "capture_policy_unrecorded",
    "recovered_bundle_not_retained",
    "receipt_derived_trace",
    "no_evaluated_outcomes",
  ].includes(reason)
}

function assertTraceRoster(trace: EvalTrace, expected: readonly string[]): void {
  const actual = [...getTraceIdentities(trace).keys()]
  if (!sameOrderedValues(actual, expected))
    throw new PairedTrajectoryError("PAIRED_TRAJECTORY_ROSTER_MISMATCH")
}

function bindExactTrace(
  input: PairedTrajectoryArmFact,
  bundle: VerifierEvidenceBundle,
  expectedCaseIds: readonly string[],
): Readonly<{ trace: EvalTrace; traceDigest: string }> {
  const trace = EvalTraceSchema.parse(input.trace)
  assertTraceRoster(trace, expectedCaseIds)
  const traceDigest = calculateTraceDigest(trace)
  const rebuilt = bindVerifierOutcomes({
    trace,
    evalset: EvalsetSchema.parse(input.evalset),
    receipt: PartitionReceiptSchema.parse(input.receipt),
    outcomes: bundle.outcomes,
  })
  if (rebuilt.content_digest !== bundle.content_digest || rebuilt.trace_digest !== traceDigest)
    throw new PairedTrajectoryError("PAIRED_TRAJECTORY_BINDING_MISMATCH")
  return { trace, traceDigest }
}

function resolveCases(
  unit: PairedTrajectoryUnitIdentity,
  bundle: VerifierEvidenceBundle,
  caseIds: readonly string[],
  projected: ReadonlyMap<string, readonly PairedTrajectoryProjectedSpan[]> = new Map(),
  verifierObservations: ReadonlyMap<string, PairedTrajectoryVerifierObservation> = new Map(),
): readonly PairedTrajectoryResolvedCase[] {
  const outcomes = new Map(bundle.outcomes.map((outcome) => [outcome.case_id, outcome]))
  return caseIds.map((caseId) => {
    const outcome = outcomes.get(caseId)
    if (outcome === undefined) throw new PairedTrajectoryError("PAIRED_TRAJECTORY_BINDING_MISMATCH")
    return PairedTrajectoryResolvedCaseSchema.parse({
      row_key: {
        cycle_run_id: unit.cycle_run_id,
        stage_run_id: unit.stage_run_id,
        repeat_run_id: unit.repeat_run_id,
        stage: unit.stage,
        split: unit.stage === "held_out" ? "confirm" : "explore",
        case_id: caseId,
        arm: unit.arm,
        repeat_index: unit.repeat_index,
      },
      evidence_digest: bundle.content_digest,
      trace_digest: outcome.trace_digest,
      verifier: outcome.verifier,
      verifier_observation: verifierObservations.get(caseId) ?? null,
      spans: projected.get(caseId) ?? [],
    })
  })
}

function assertBundleIdentity(
  bundle: VerifierEvidenceBundle,
  unit: PairedTrajectoryUnitIdentity,
  context: PairedTrajectorySourceContext,
  expectedCaseIds: readonly string[],
): void {
  if (
    bundle.evalset_digest !== context.evalset_digest ||
    bundle.split_policy_digest !== context.split_policy_digest ||
    bundle.assignment_digest !== context.assignment_digest ||
    !bundleMatchesUnitRoster(bundle, unit, expectedCaseIds) ||
    bundle.outcomes.some((outcome) => outcome.config_hash !== context.config_digest)
  )
    throw new PairedTrajectoryError("PAIRED_TRAJECTORY_BINDING_MISMATCH")
}

function assertBundleUnitRoster(
  bundle: VerifierEvidenceBundle,
  unit: PairedTrajectoryUnitIdentity,
  expectedCaseIds: readonly string[],
): void {
  if (!bundleMatchesUnitRoster(bundle, unit, expectedCaseIds))
    throw new PairedTrajectoryError("PAIRED_TRAJECTORY_BINDING_MISMATCH")
}

function bundleMatchesUnitRoster(
  bundle: VerifierEvidenceBundle,
  unit: PairedTrajectoryUnitIdentity,
  expectedCaseIds: readonly string[],
): boolean {
  return (
    sameOrderedValues(
      bundle.outcomes.map(({ case_id: caseId }) => caseId),
      expectedCaseIds,
    ) &&
    bundle.outcomes.every(
      (outcome) =>
        outcome.run_id === unit.repeat_run_id &&
        outcome.variant_id === unit.arm &&
        outcome.split === unit.stage,
    )
  )
}

function projectSpan(
  span: EvalTrace["resourceSpans"][number]["scopeSpans"][number]["spans"][number],
): PairedTrajectoryProjectedSpan {
  const kind = requiredStringAttribute(span.attributes, "openinference.span.kind")
  if (kind === "LLM") return { span_id: span.spanId, kind: "llm" }
  if (kind !== "TOOL") throw new PairedTrajectoryError("PAIRED_TRAJECTORY_PROJECTION_INVALID")
  const toolName = requiredStringAttribute(span.attributes, "tool.name")
  const status = requiredStringAttribute(span.attributes, "goppi.tool.status")
  if (status !== "ok" && status !== "error")
    throw new PairedTrajectoryError("PAIRED_TRAJECTORY_PROJECTION_INVALID")
  return {
    span_id: span.spanId,
    kind: "tool",
    tool_name: normalizeSafeIdentifier(toolName),
    status,
  }
}

function requiredStringAttribute(
  attributes: EvalTrace["resourceSpans"][number]["resource"]["attributes"],
  key: string,
): string {
  const selected = attributes.filter((attribute) => attribute.key === key)
  const value = selected[0]?.value
  if (selected.length !== 1 || value === undefined || !("stringValue" in value))
    throw new PairedTrajectoryError("PAIRED_TRAJECTORY_PROJECTION_INVALID")
  return value.stringValue
}

function countSpans(trace: EvalTrace): number {
  return trace.resourceSpans.reduce(
    (total, resource) =>
      total + resource.scopeSpans.reduce((sum, scope) => sum + scope.spans.length, 0),
    0,
  )
}

function inspectTraceInput(
  input: unknown,
  maxAttributeDepth: number,
): Readonly<{ attributeDepthExceeded: boolean }> {
  const seen = new WeakSet<object>()
  let exceeded = false
  const stack: Array<Readonly<{ value: unknown; attributeDepth?: number; exit?: boolean }>> = [
    { value: input },
  ]
  while (stack.length > 0) {
    const frame = stack.pop()
    if (frame === undefined) break
    const { value, attributeDepth } = frame
    if (typeof value !== "object" || value === null) continue
    if (frame.exit === true) {
      seen.delete(value)
      continue
    }
    if (seen.has(value)) throw new PairedTrajectoryError("PAIRED_TRAJECTORY_INPUT_INVALID")
    seen.add(value)
    stack.push({ value, exit: true })
    if (attributeDepth !== undefined && attributeDepth > maxAttributeDepth) {
      exceeded = true
      continue
    }
    if (attributeDepth !== undefined) {
      for (const containerName of ["arrayValue", "kvlistValue"] as const) {
        if (!(containerName in value)) continue
        const container = Reflect.get(value, containerName)
        if (typeof container !== "object" || container === null || !("values" in container))
          continue
        const values = Reflect.get(container, "values")
        if (!Array.isArray(values)) continue
        for (const entry of values) {
          const nested =
            containerName === "kvlistValue" &&
            typeof entry === "object" &&
            entry !== null &&
            "value" in entry
              ? Reflect.get(entry, "value")
              : entry
          stack.push({ value: nested, attributeDepth: attributeDepth + 1 })
        }
      }
      continue
    }
    if ("key" in value && "value" in value) {
      stack.push({ value: Reflect.get(value, "value"), attributeDepth: 1 })
      continue
    }
    for (const nested of Array.isArray(value) ? value : Object.values(value))
      stack.push({ value: nested })
  }
  return { attributeDepthExceeded: exceeded }
}

function countRawSpans(input: unknown): number {
  if (typeof input !== "object" || input === null) return 0
  const resources = Reflect.get(input, "resourceSpans")
  if (!Array.isArray(resources)) return 0
  let total = 0
  for (const resource of resources) {
    if (typeof resource !== "object" || resource === null) continue
    const scopes = Reflect.get(resource, "scopeSpans")
    if (!Array.isArray(scopes)) continue
    for (const scope of scopes) {
      if (typeof scope !== "object" || scope === null) continue
      const spans = Reflect.get(scope, "spans")
      if (Array.isArray(spans)) total += spans.length
    }
  }
  return total
}

function validateCaptureStructure(capture: PairedTrajectoryCapture): void {
  if (
    capture.roster_count !== capture.context.roster_count ||
    capture.roster_digest !== capture.context.roster_digest
  )
    throw new PairedTrajectoryError("PAIRED_TRAJECTORY_CAPTURE_CONFLICT")
  if (capture.source_availability === "retained") {
    if (
      calculateTraceDigest(capture.trace) !== capture.trace_digest ||
      measurePairedTrajectoryCanonicalBytes(capture) > PAIRED_TRAJECTORY_LIMITS.maxSlotBytes
    )
      throw new PairedTrajectoryError("PAIRED_TRAJECTORY_CAPTURE_CONFLICT")
    const caseIds = [...getTraceIdentities(capture.trace).keys()]
    if (
      caseIds.length !== capture.roster_count ||
      calculatePairedTrajectoryRosterDigest(caseIds) !== capture.roster_digest ||
      !sameOrderedValues(
        capture.verifier_observations.map(({ case_id: caseId }) => caseId),
        caseIds,
      )
    )
      throw new PairedTrajectoryError("PAIRED_TRAJECTORY_CAPTURE_CONFLICT")
  } else if (
    measurePairedTrajectoryCanonicalBytes(capture) > PAIRED_TRAJECTORY_LIMITS.maxUnavailableBytes
  ) {
    throw new PairedTrajectoryError("PAIRED_TRAJECTORY_CAPTURE_CONFLICT")
  }
}

function assertSameCaptureIdentity(
  capture: PairedTrajectoryCapture,
  unit: PairedTrajectoryUnitIdentity,
  context: PairedTrajectorySourceContext,
): void {
  if (
    calculatePairedTrajectoryUnitDigest(capture.unit) !==
      calculatePairedTrajectoryUnitDigest(unit) ||
    calculatePairedTrajectoryContextDigest(capture.context) !==
      calculatePairedTrajectoryContextDigest(context)
  )
    throw new PairedTrajectoryError("PAIRED_TRAJECTORY_CAPTURE_CONFLICT")
}

function hasExactResumeProof(
  unit: PairedTrajectoryUnitIdentity,
  context: PairedTrajectorySourceContext,
  originsInput: readonly PairedTrajectoryCaseOrigin[],
  evidenceInput: PairedTrajectoryResumeEvidence,
): boolean {
  const origins = z.array(CaseOriginSchema).min(1).readonly().parse(originsInput)
  if (
    origins.length !== context.roster_count ||
    calculatePairedTrajectoryRosterDigest(origins.map(({ case_id }) => case_id)) !==
      context.roster_digest ||
    origins.every(({ origin }) => origin !== "receipt_derived")
  )
    return false
  const evidence = PairedTrajectoryResumeEvidenceSchema.parse(evidenceInput)
  const replayIds = new Set(evidence.replay_attempt_ids)
  const receiptOrigins = origins.flatMap((origin) =>
    origin.origin === "receipt_derived" ? [origin] : [],
  )
  const originAttemptIds = receiptOrigins.map((origin) => origin.runner_attempt_id)
  if (
    replayIds.size !== evidence.replay_attempt_ids.length ||
    new Set(originAttemptIds).size !== originAttemptIds.length
  )
    return false
  return receiptOrigins.every((origin) => {
    const matches = evidence.observations.filter(
      (observation) =>
        observation.attempt_id === origin.runner_attempt_id &&
        observation.case_id === origin.case_id &&
        calculatePairedTrajectoryUnitDigest(observation.unit) ===
          calculatePairedTrajectoryUnitDigest(unit),
    )
    const observation = matches[0]
    if (matches.length !== 1 || observation === undefined) return false
    return origin.recovery === "replayed_missing_answer"
      ? observation.recorded_disposition === "infra" && replayIds.has(origin.runner_attempt_id)
      : observation.recorded_disposition !== "infra" && !replayIds.has(origin.runner_attempt_id)
  })
}

export function measurePairedTrajectoryCanonicalBytes(value: unknown): number {
  return Buffer.byteLength(`${canonicalJson(value)}\n`, "utf8")
}

const canonicalBytes = measurePairedTrajectoryCanonicalBytes

function sameOrderedValues(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}
