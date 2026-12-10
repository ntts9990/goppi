import { z } from "zod"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../../contracts/common.js"
import {
  checkNativeAaContent,
  sealNativeAa,
  verifyNativeAa,
} from "../local-aa/native-authentication.js"

export const OFFLINE_ASSESSMENT_LIMITS = Object.freeze({
  maxAssessments: 64,
  maxCases: 40,
  maxAttempts: 42,
  maxSpecBytes: 8 * 1024 * 1024,
  maxVerifierSourceBytes: 65_536,
  maxAnswerBytes: 1024 * 1024,
  maxMetadataBytes: 64 * 1024 * 1024,
  maxArtifactBytes: 1024 * 1024,
  maxEntriesPerAssessment: 64,
  maxScanMilliseconds: 30_000,
  maxEffectiveTimeoutTotalMs: 1_800_000,
  maxWorkloadTimeoutMs: 60_000,
  terminationGraceMs: 1_000,
  maxStdoutBytes: 1024 * 1024,
  maxStderrBytes: 1024 * 1024,
})

export const OfflineAssessmentIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u)
const TokenSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u)
const CaseIdSchema = z.string().min(1)
export const OfflineAssessmentProducerClaimSchema = z
  .object({ id: TokenSchema, version: TokenSchema })
  .strict()
  .readonly()
const ResourceSchema = z
  .object({
    workload_timeout_ms: z
      .number()
      .int()
      .positive()
      .max(OFFLINE_ASSESSMENT_LIMITS.maxWorkloadTimeoutMs),
    termination_grace_ms: z.literal(OFFLINE_ASSESSMENT_LIMITS.terminationGraceMs),
    stdout_bytes: z.number().int().positive().max(OFFLINE_ASSESSMENT_LIMITS.maxStdoutBytes),
    stderr_bytes: z.number().int().positive().max(OFFLINE_ASSESSMENT_LIMITS.maxStderrBytes),
  })
  .strict()
  .readonly()

export { ResourceSchema as OfflineAssessmentResourcesSchema }

export type OfflineAssessmentResources = z.infer<typeof ResourceSchema>

export const OFFLINE_ASSESSMENT_DISPOSITION_ORDER = Object.freeze([
  "verifier_binary_true",
  "verifier_binary_false",
  "verifier_unknown",
  "verifier_indeterminate",
  "operational_failure",
  "not_provided",
  "not_started",
] as const)
export const OfflineAssessmentDispositionSchema = z.enum(OFFLINE_ASSESSMENT_DISPOSITION_ORDER)
export type OfflineAssessmentDisposition = z.infer<typeof OfflineAssessmentDispositionSchema>

export const OfflineAssessmentReasonCodeSchema = z.enum([
  "binary_true",
  "binary_false",
  "verifier_unknown",
  "verifier_indeterminate",
  "control_outcome_mismatch",
  "native_unavailable",
  "verifier_timeout",
  "verifier_exit_error",
  "verifier_protocol_error",
  "verifier_identity_mismatch",
  "verifier_output_limit",
  "verifier_process_failure",
  "cleanup_unresolved",
  "not_provided",
  "not_started_after_control_mismatch",
  "not_started_after_operational_failure",
])
export type OfflineAssessmentReasonCode = z.infer<typeof OfflineAssessmentReasonCodeSchema>

export const SubmissionFingerprintSchema = z.string().regex(/^hmac-sha256:[a-f0-9]{64}$/u)
const AttemptIdSchema = z.string().regex(/^[a-f0-9]{64}$/u)

const IntentSlotSchema = z
  .object({
    slot_kind: z.enum(["control", "subject"]),
    slot_id: CaseIdSchema,
    case_id: CaseIdSchema,
    submission_kind: z.enum(["answer", "not_provided"]),
    submission_fingerprint: SubmissionFingerprintSchema.nullable(),
    expected_binary: z.boolean().nullable(),
    attempt_id: AttemptIdSchema.nullable(),
    request_digest: DigestSchema.nullable(),
  })
  .strict()
  .readonly()
  .superRefine((slot, context) => {
    const control = slot.slot_kind === "control"
    const provided = slot.submission_kind === "answer"
    if (
      (control && !TokenSchema.safeParse(slot.slot_id).success) ||
      control !== (slot.expected_binary !== null) ||
      provided !== (slot.submission_fingerprint !== null) ||
      provided !== (slot.attempt_id !== null) ||
      provided !== (slot.request_digest !== null) ||
      (control && !provided)
    )
      context.addIssue({ code: "custom", message: "intent slot binding mismatch" })
  })

const IntentPayloadSchema = z
  .object({
    schema: z.literal("goppi.offline_answer_assessment_intent.v1"),
    assessment_id: OfflineAssessmentIdSchema,
    spec_digest: DigestSchema,
    binding_digest: DigestSchema,
    producer_claim: OfflineAssessmentProducerClaimSchema,
    approved: z
      .object({
        draft_digest: DigestSchema,
        evalset_digest: DigestSchema,
        approval_receipt_digest: DigestSchema,
        split_policy_digest: DigestSchema,
        assignment_digest: DigestSchema,
      })
      .strict()
      .readonly(),
    verifier: z
      .object({
        source_digest: DigestSchema,
        workspace_source_digest: DigestSchema,
        graph_digest: DigestSchema,
        materialization_binding_digest: DigestSchema,
        data_identity_digest: DigestSchema,
        executable_digest: DigestSchema,
        profile_identity_digest: DigestSchema,
        runtime_digest_set: DigestSchema,
      })
      .strict()
      .readonly(),
    resources: ResourceSchema,
    slots: z
      .array(IntentSlotSchema)
      .min(3)
      .max(OFFLINE_ASSESSMENT_LIMITS.maxCases + 2)
      .readonly(),
  })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    if (
      value.slots[0]?.slot_kind !== "control" ||
      value.slots[1]?.slot_kind !== "control" ||
      value.slots.slice(2).some(({ slot_kind: kind }) => kind !== "subject") ||
      new Set(value.slots.map(({ slot_kind: kind, slot_id: id }) => `${kind}\0${id}`)).size !==
        value.slots.length
    )
      context.addIssue({ code: "custom", message: "intent inventory mismatch" })
  })

export const OfflineAssessmentIntentSchema = IntentPayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) =>
    checkNativeAaContent(value, "offline-assessment-intent", context),
  )
export type OfflineAssessmentIntent = z.infer<typeof OfflineAssessmentIntentSchema>

const AdmissionPayloadSchema = z
  .object({
    schema: z.literal("goppi.offline_answer_assessment_admission.v1"),
    slot: z
      .number()
      .int()
      .min(0)
      .max(OFFLINE_ASSESSMENT_LIMITS.maxAssessments - 1),
    assessment_id: OfflineAssessmentIdSchema,
  })
  .strict()
  .readonly()
export const OfflineAssessmentAdmissionSchema = AdmissionPayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) =>
    checkNativeAaContent(value, "offline-assessment-admission", context),
  )
export type OfflineAssessmentAdmission = z.infer<typeof OfflineAssessmentAdmissionSchema>

const OwnerSchema = z
  .object({
    pid: z.number().int().positive(),
    hostname: z.string().min(1).max(1024),
    instance_id: z.string().uuid(),
  })
  .strict()
  .readonly()
const LeasePayloadSchema = z
  .object({
    schema: z.literal("goppi.offline_answer_assessment_lease.v1"),
    assessment_id: OfflineAssessmentIdSchema,
    intent_digest: DigestSchema,
    owner: OwnerSchema,
  })
  .strict()
  .readonly()
export const OfflineAssessmentLeaseSchema = LeasePayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) => checkNativeAaContent(value, "offline-assessment-lease", context))
export type OfflineAssessmentLease = z.infer<typeof OfflineAssessmentLeaseSchema>

const ReleasePayloadSchema = z
  .object({
    schema: z.literal("goppi.offline_answer_assessment_release.v1"),
    assessment_id: OfflineAssessmentIdSchema,
    intent_digest: DigestSchema,
    lease_digest: DigestSchema,
    owner_instance_id: z.string().uuid(),
    result_digest: DigestSchema,
  })
  .strict()
  .readonly()
export const OfflineAssessmentReleaseSchema = ReleasePayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) =>
    checkNativeAaContent(value, "offline-assessment-release", context),
  )
export type OfflineAssessmentRelease = z.infer<typeof OfflineAssessmentReleaseSchema>

const StoredRowPayloadSchema = z
  .object({
    schema: z.literal("goppi.offline_answer_assessment_row.v1"),
    assessment_id: OfflineAssessmentIdSchema,
    intent_digest: DigestSchema,
    ordinal: z
      .number()
      .int()
      .min(0)
      .max(OFFLINE_ASSESSMENT_LIMITS.maxAttempts - 1),
    slot_kind: z.enum(["control", "subject"]),
    slot_id: CaseIdSchema,
    case_id: CaseIdSchema,
    disposition: OfflineAssessmentDispositionSchema,
    reason_code: OfflineAssessmentReasonCodeSchema,
    submission_fingerprint: SubmissionFingerprintSchema.nullable(),
    expected_binary: z.boolean().nullable(),
    matched: z.boolean().nullable(),
    attempt_id: AttemptIdSchema.nullable(),
    request_digest: DigestSchema.nullable(),
    receipt_digest: DigestSchema.nullable(),
  })
  .strict()
  .readonly()
  .superRefine((row, context) => {
    const control = row.slot_kind === "control"
    const planned = row.attempt_id !== null || row.request_digest !== null
    const terminalVerifier = [
      "verifier_binary_true",
      "verifier_binary_false",
      "verifier_unknown",
      "verifier_indeterminate",
      "operational_failure",
    ].includes(row.disposition)
    if (
      (control && !TokenSchema.safeParse(row.slot_id).success) ||
      control !== (row.expected_binary !== null) ||
      (row.slot_kind === "subject" && row.matched !== null) ||
      (row.disposition === "not_provided" && row.submission_fingerprint !== null) ||
      (row.disposition !== "not_provided" && row.submission_fingerprint === null) ||
      (row.attempt_id === null) !== (row.request_digest === null) ||
      planned !== (row.disposition !== "not_provided") ||
      (!terminalVerifier && row.receipt_digest !== null) ||
      (terminalVerifier && row.receipt_digest === null && row.reason_code !== "native_unavailable")
    )
      context.addIssue({ code: "custom", message: "stored row binding mismatch" })
  })
export const OfflineAssessmentStoredRowSchema = StoredRowPayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) => checkNativeAaContent(value, "offline-assessment-row", context))
export type OfflineAssessmentStoredRow = z.infer<typeof OfflineAssessmentStoredRowSchema>

export const OfflineAssessmentTerminalStatusSchema = z.enum([
  "complete",
  "blocked_controls",
  "partial_operational",
])
export type OfflineAssessmentTerminalStatus = z.infer<typeof OfflineAssessmentTerminalStatusSchema>

export const OfflineAssessmentControlCountsSchema = z
  .object({
    controls_planned: z.literal(2),
    controls_matched: z.number().int().nonnegative().max(2),
    controls_mismatched: z.number().int().nonnegative().max(2),
    controls_operational: z.number().int().nonnegative().max(2),
    controls_unstarted: z.number().int().nonnegative().max(2),
  })
  .strict()
  .readonly()
  .refine(
    (value) =>
      value.controls_matched +
        value.controls_mismatched +
        value.controls_operational +
        value.controls_unstarted ===
      value.controls_planned,
    { message: "control counts mismatch" },
  )
export type OfflineAssessmentControlCounts = z.infer<typeof OfflineAssessmentControlCountsSchema>

export const OfflineAssessmentCaseCountsSchema = z
  .object({
    count_scope: z.enum(["terminal_complete", "authenticated_prefix"]),
    cases_planned: z.number().int().min(1).max(OFFLINE_ASSESSMENT_LIMITS.maxCases),
    submissions_provided: z.number().int().nonnegative().max(OFFLINE_ASSESSMENT_LIMITS.maxCases),
    cases_not_provided: z.number().int().nonnegative().max(OFFLINE_ASSESSMENT_LIMITS.maxCases),
    binary_true: z.number().int().nonnegative().max(OFFLINE_ASSESSMENT_LIMITS.maxCases),
    binary_false: z.number().int().nonnegative().max(OFFLINE_ASSESSMENT_LIMITS.maxCases),
    unknown: z.number().int().nonnegative().max(OFFLINE_ASSESSMENT_LIMITS.maxCases),
    indeterminate: z.number().int().nonnegative().max(OFFLINE_ASSESSMENT_LIMITS.maxCases),
    operational_failure: z.number().int().nonnegative().max(OFFLINE_ASSESSMENT_LIMITS.maxCases),
    not_started: z.number().int().nonnegative().max(OFFLINE_ASSESSMENT_LIMITS.maxCases),
  })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    if (value.submissions_provided + value.cases_not_provided !== value.cases_planned)
      context.addIssue({ code: "custom", message: "case inventory counts mismatch" })
    const observed =
      value.binary_true +
      value.binary_false +
      value.unknown +
      value.indeterminate +
      value.operational_failure +
      value.not_started
    if (
      (value.count_scope === "terminal_complete" && observed !== value.submissions_provided) ||
      (value.count_scope === "authenticated_prefix" && observed > value.submissions_provided)
    )
      context.addIssue({ code: "custom", message: "provided submission counts mismatch" })
  })
export type OfflineAssessmentCaseCounts = z.infer<typeof OfflineAssessmentCaseCountsSchema>

const PublicCaseSchema = z
  .object({
    case_id: CaseIdSchema,
    disposition: OfflineAssessmentDispositionSchema,
    reason_code: OfflineAssessmentReasonCodeSchema,
    submission_fingerprint: SubmissionFingerprintSchema.nullable(),
  })
  .strict()
  .superRefine((row, context) => {
    if (
      (row.disposition === "not_provided") !== (row.submission_fingerprint === null) ||
      !validOfflineAssessmentPublicReason(row.disposition, row.reason_code)
    )
      context.addIssue({ code: "custom", message: "public case binding mismatch" })
  })
export type OfflineAssessmentPublicCase = z.infer<typeof PublicCaseSchema>

export function validOfflineAssessmentTerminalSummary(
  input: Readonly<{
    terminal_status: OfflineAssessmentTerminalStatus
    controls: OfflineAssessmentControlCounts
    counts: OfflineAssessmentCaseCounts
    cases: readonly Readonly<{
      case_id: string
      disposition: z.infer<typeof OfflineAssessmentDispositionSchema>
      reason_code: z.infer<typeof OfflineAssessmentReasonCodeSchema>
    }>[]
  }>,
): boolean {
  const { controls, counts, cases, terminal_status: status } = input
  if (counts.count_scope !== "terminal_complete" || cases.length !== counts.cases_planned)
    return false
  if (new Set(cases.map(({ case_id }) => case_id)).size !== cases.length) return false
  const count = (disposition: z.infer<typeof OfflineAssessmentDispositionSchema>) =>
    cases.filter((row) => row.disposition === disposition).length
  if (
    counts.cases_not_provided !== count("not_provided") ||
    counts.submissions_provided !== cases.length - counts.cases_not_provided ||
    counts.binary_true !== count("verifier_binary_true") ||
    counts.binary_false !== count("verifier_binary_false") ||
    counts.unknown !== count("verifier_unknown") ||
    counts.indeterminate !== count("verifier_indeterminate") ||
    counts.operational_failure !== count("operational_failure") ||
    counts.not_started !== count("not_started") ||
    controls.controls_operational > 1 ||
    controls.controls_unstarted > 1 ||
    (controls.controls_unstarted === 1 && controls.controls_operational !== 1) ||
    (controls.controls_operational === 1 &&
      controls.controls_unstarted === 1 &&
      controls.controls_matched + controls.controls_mismatched !== 0)
  )
    return false

  const controlOperational = controls.controls_operational === 1
  const controlMismatch = controls.controls_mismatched > 0
  let subjectOperational = false
  for (const row of cases) {
    if (row.disposition === "not_provided") continue
    if (controlOperational || controlMismatch || subjectOperational) {
      if (
        row.disposition !== "not_started" ||
        row.reason_code !==
          (controlOperational
            ? "not_started_after_operational_failure"
            : controlMismatch
              ? "not_started_after_control_mismatch"
              : "not_started_after_operational_failure")
      )
        return false
    } else if (row.disposition === "operational_failure") subjectOperational = true
    else if (row.disposition === "not_started") return false
  }
  const expectedStatus =
    controlOperational || subjectOperational
      ? "partial_operational"
      : controlMismatch
        ? "blocked_controls"
        : "complete"
  return status === expectedStatus
}

const PublicViewCoreSchema = z
  .object({
    schema: z.literal("goppi.offline_answer_assessment.v1"),
    assessment_id: OfflineAssessmentIdSchema,
    view_state: z.enum(["terminal", "activity_unknown"]),
    terminal_status: OfflineAssessmentTerminalStatusSchema.nullable(),
    producer_claim: OfflineAssessmentProducerClaimSchema,
    controls: OfflineAssessmentControlCountsSchema,
    counts: OfflineAssessmentCaseCountsSchema,
    cases: z.array(PublicCaseSchema).max(OFFLINE_ASSESSMENT_LIMITS.maxCases),
    submission_source: z.literal("operator_submitted"),
    producer_execution_authenticated: z.literal(false),
    runner_started_by_goppi: z.literal(false),
    goppi_model_or_provider_port_called: z.literal(false),
    credential_resolver_called: z.literal(false),
    grant_consumed: z.literal(false),
    runtime_performance_measured: z.literal(false),
    provider_cost_measured: z.literal(false),
    paired_effect_available: z.literal(false),
    confirmation_case_access: z.literal(false),
    control_expectations_authenticated: z.literal(false),
    verifier_external_network_or_model_contact: z.literal("not_observed"),
    human_review: z.literal("required"),
    merge_authorized: z.literal(false),
    revert_authorized: z.literal(false),
  })
  .strict()

const AssessPublicViewPayloadSchema = PublicViewCoreSchema.extend({
  action: z.literal("assess_answers"),
  next_command: z.string().min(1).max(512),
}).strict()

const InspectPublicViewPayloadSchema = PublicViewCoreSchema.extend({
  action: z.literal("inspect_assessment"),
  next_command: z.null(),
  next_action: z.enum(["review_terminal_evidence", "investigate_unresolved_activity"]),
}).strict()

const PublicViewPayloadSchema = z
  .discriminatedUnion("action", [
    AssessPublicViewPayloadSchema.readonly(),
    InspectPublicViewPayloadSchema.readonly(),
  ])
  .superRefine((value, context) => {
    if (!validOfflineAssessmentViewState(value))
      context.addIssue({ code: "custom", message: "public view state mismatch" })
    if (!validOfflineAssessmentGuidance(value))
      context.addIssue({ code: "custom", message: "public view guidance mismatch" })
  })

function validOfflineAssessmentGuidance(value: z.infer<typeof PublicViewPayloadSchema>): boolean {
  return (
    value.action === "assess_answers" ||
    value.next_action ===
      (value.view_state === "terminal"
        ? "review_terminal_evidence"
        : "investigate_unresolved_activity")
  )
}

function validOfflineAssessmentViewState(value: z.infer<typeof PublicViewPayloadSchema>): boolean {
  return (
    (value.view_state === "terminal") === (value.terminal_status !== null) &&
    (value.view_state !== "terminal" || value.cases.length === value.counts.cases_planned) &&
    (value.view_state !== "activity_unknown" || value.cases.length === 0) &&
    (value.view_state === "terminal") === (value.counts.count_scope === "terminal_complete") &&
    (value.view_state !== "terminal" ||
      value.terminal_status === null ||
      validOfflineAssessmentTerminalSummary({
        terminal_status: value.terminal_status,
        controls: value.controls,
        counts: value.counts,
        cases: value.cases,
      }))
  )
}

export const OfflineAssessmentPublicViewSchema = z
  .discriminatedUnion("action", [
    AssessPublicViewPayloadSchema.extend({ public_projection_digest: DigestSchema })
      .strict()
      .readonly(),
    InspectPublicViewPayloadSchema.extend({ public_projection_digest: DigestSchema })
      .strict()
      .readonly(),
  ])
  .superRefine((value, context) => {
    const { public_projection_digest: _digest, ...payload } = value
    if (!validOfflineAssessmentViewState(payload))
      context.addIssue({ code: "custom", message: "public view state mismatch" })
    if (!validOfflineAssessmentGuidance(payload))
      context.addIssue({ code: "custom", message: "public view guidance mismatch" })
    if (value.public_projection_digest !== publicProjectionDigest(payload))
      context.addIssue({ code: "custom", message: "public projection digest mismatch" })
  })
export type OfflineAssessmentPublicView = z.infer<typeof OfflineAssessmentPublicViewSchema>

const StoredResultPayloadSchema = z
  .object({
    schema: z.literal("goppi.offline_answer_assessment_result.v1"),
    assessment_id: OfflineAssessmentIdSchema,
    intent_digest: DigestSchema,
    lease_digest: DigestSchema,
    row_digests: z.array(DigestSchema).min(3).max(OFFLINE_ASSESSMENT_LIMITS.maxAttempts).readonly(),
    public_view: OfflineAssessmentPublicViewSchema.refine(
      (view) => view.action === "assess_answers" && view.view_state === "terminal",
    ),
  })
  .strict()
  .readonly()
export const OfflineAssessmentStoredResultSchema = StoredResultPayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) =>
    checkNativeAaContent(value, "offline-assessment-result", context),
  )
export type OfflineAssessmentStoredResult = z.infer<typeof OfflineAssessmentStoredResultSchema>

const CompletionPayloadSchema = z
  .object({
    schema: z.literal("goppi.offline_answer_assessment_completion.v1"),
    assessment_id: OfflineAssessmentIdSchema,
    intent_digest: DigestSchema,
    lease_digest: DigestSchema,
    result_digest: DigestSchema,
    release_digest: DigestSchema,
    complete: z.literal(true),
  })
  .strict()
  .readonly()
export const OfflineAssessmentCompletionSchema = CompletionPayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) =>
    checkNativeAaContent(value, "offline-assessment-completion", context),
  )
export type OfflineAssessmentCompletion = z.infer<typeof OfflineAssessmentCompletionSchema>

export function verifyOfflineAssessmentIntent(input: unknown, key: Uint8Array) {
  return verifyNativeAa(OfflineAssessmentIntentSchema, "offline-assessment-intent", input, key)
}
export function sealOfflineAssessmentAdmission(input: unknown, key: Uint8Array) {
  return sealNativeAa(
    OfflineAssessmentAdmissionSchema,
    "offline-assessment-admission",
    AdmissionPayloadSchema.parse(input),
    key,
  )
}
export function verifyOfflineAssessmentAdmission(input: unknown, key: Uint8Array) {
  return verifyNativeAa(
    OfflineAssessmentAdmissionSchema,
    "offline-assessment-admission",
    input,
    key,
  )
}
export function sealOfflineAssessmentLease(input: unknown, key: Uint8Array) {
  return sealNativeAa(
    OfflineAssessmentLeaseSchema,
    "offline-assessment-lease",
    LeasePayloadSchema.parse(input),
    key,
  )
}
export function verifyOfflineAssessmentLease(input: unknown, key: Uint8Array) {
  return verifyNativeAa(OfflineAssessmentLeaseSchema, "offline-assessment-lease", input, key)
}
export function sealOfflineAssessmentRelease(input: unknown, key: Uint8Array) {
  return sealNativeAa(
    OfflineAssessmentReleaseSchema,
    "offline-assessment-release",
    ReleasePayloadSchema.parse(input),
    key,
  )
}
export function verifyOfflineAssessmentRelease(input: unknown, key: Uint8Array) {
  return verifyNativeAa(OfflineAssessmentReleaseSchema, "offline-assessment-release", input, key)
}
export function sealOfflineAssessmentRow(input: unknown, key: Uint8Array) {
  return sealNativeAa(
    OfflineAssessmentStoredRowSchema,
    "offline-assessment-row",
    StoredRowPayloadSchema.parse(input),
    key,
  )
}
export function verifyOfflineAssessmentRow(input: unknown, key: Uint8Array) {
  return verifyNativeAa(OfflineAssessmentStoredRowSchema, "offline-assessment-row", input, key)
}
export function createOfflineAssessmentPublicView(input: unknown): OfflineAssessmentPublicView {
  const payload = PublicViewPayloadSchema.parse(input)
  return OfflineAssessmentPublicViewSchema.parse({
    ...payload,
    public_projection_digest: publicProjectionDigest(payload),
  })
}
export function verifyOfflineAssessmentResult(input: unknown, key: Uint8Array) {
  return verifyNativeAa(
    OfflineAssessmentStoredResultSchema,
    "offline-assessment-result",
    input,
    key,
  )
}
export function sealOfflineAssessmentCompletion(input: unknown, key: Uint8Array) {
  return sealNativeAa(
    OfflineAssessmentCompletionSchema,
    "offline-assessment-completion",
    CompletionPayloadSchema.parse(input),
    key,
  )
}
export function verifyOfflineAssessmentCompletion(input: unknown, key: Uint8Array) {
  return verifyNativeAa(
    OfflineAssessmentCompletionSchema,
    "offline-assessment-completion",
    input,
    key,
  )
}

function publicProjectionDigest(input: unknown): string {
  return calculateLengthPrefixedSha256([
    "goppi:offline-answer-assessment-public-projection:v1",
    canonicalJson(input),
  ])
}

export function validOfflineAssessmentPublicReason(
  disposition: z.infer<typeof OfflineAssessmentDispositionSchema>,
  reason: z.infer<typeof OfflineAssessmentReasonCodeSchema>,
): boolean {
  switch (disposition) {
    case "verifier_binary_true":
      return reason === "binary_true"
    case "verifier_binary_false":
      return reason === "binary_false"
    case "verifier_unknown":
      return reason === "verifier_unknown"
    case "verifier_indeterminate":
      return reason === "verifier_indeterminate"
    case "operational_failure":
      return [
        "native_unavailable",
        "verifier_timeout",
        "verifier_exit_error",
        "verifier_protocol_error",
        "verifier_identity_mismatch",
        "verifier_output_limit",
        "verifier_process_failure",
        "cleanup_unresolved",
      ].includes(reason)
    case "not_provided":
      return reason === "not_provided"
    case "not_started":
      return (
        reason === "not_started_after_control_mismatch" ||
        reason === "not_started_after_operational_failure"
      )
  }
}
