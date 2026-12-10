import { createHash } from "node:crypto"

import { z } from "zod"
import { AuthoredVerifierIdSchema } from "../../case-inventory/authored-case.js"
import {
  CaseInventoryCaseIdSchema,
  CaseInventoryIdSchema,
  CaseInventoryReviewerIdSchema,
  CaseInventoryTokenSchema,
} from "../../case-inventory/contracts.js"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateCapturedDecodedStringIdentity } from "../../content-addressing/decoded-string-identity.js"
import { createExactUtf8Decoder } from "../../content-addressing/exact-utf8.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../../contracts/common.js"
import {
  checkNativeAaContent,
  sealNativeAa,
  verifyNativeAa,
} from "../local-aa/native-authentication.js"
import {
  OFFLINE_ASSESSMENT_LIMITS,
  OfflineAssessmentCaseCountsSchema,
  OfflineAssessmentControlCountsSchema,
  OfflineAssessmentDispositionSchema,
  OfflineAssessmentIdSchema,
  OfflineAssessmentProducerClaimSchema,
  OfflineAssessmentReasonCodeSchema,
  OfflineAssessmentResourcesSchema,
  OfflineAssessmentTerminalStatusSchema,
  SubmissionFingerprintSchema,
  validOfflineAssessmentPublicReason,
  validOfflineAssessmentTerminalSummary,
} from "./contracts.js"

const CaseIdSchema = CaseInventoryCaseIdSchema
const AttemptIdSchema = z.string().regex(/^[a-f0-9]{64}$/u)
export const REVIEWED_ASSESSMENT_PRIVATE_CAPTURE_ARTIFACT_MAX_BYTES = 2 * 1024 * 1024

const AssessmentPrivateCapturePayloadSchema = z
  .object({
    schema: z.literal("goppi.assessment_private_capture.v1"),
    assessment_id: OfflineAssessmentIdSchema,
    raw_bytes_base64: z
      .string()
      .max(Math.ceil((OFFLINE_ASSESSMENT_LIMITS.maxAnswerBytes * 4) / 3) + 4),
    raw_sha256: DigestSchema,
    source_byte_length: z
      .number()
      .int()
      .nonnegative()
      .max(OFFLINE_ASSESSMENT_LIMITS.maxAnswerBytes),
    decoded_string_identity: DigestSchema,
    decode_profile: z.literal("utf8_strict_v1"),
    authentication_scope: z.literal("project_local_integrity_only"),
  })
  .strict()
  .readonly()
  .superRefine((value, context) => checkPrivateCaptureSemantics(value, context))

export const AssessmentPrivateCaptureSchema = AssessmentPrivateCapturePayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    checkNativeAaContent(value, "reviewed-assessment-private-capture", context)
    checkPrivateCaptureSemantics(value, context)
    if (
      Buffer.byteLength(canonicalJson(value), "utf8") >
      REVIEWED_ASSESSMENT_PRIVATE_CAPTURE_ARTIFACT_MAX_BYTES
    )
      context.addIssue({ code: "custom", message: "private capture artifact byte limit exceeded" })
  })
export type AssessmentPrivateCapture = z.infer<typeof AssessmentPrivateCaptureSchema>

export const ReviewedCaseSourceSchema = z
  .object({
    kind: z.literal("reviewed_inventory"),
    inventory_id: CaseInventoryIdSchema,
    inventory_digest: DigestSchema,
    private_closure_tag: DigestSchema,
    review_receipt_tag: DigestSchema,
  })
  .strict()
  .readonly()
export type ReviewedCaseSource = z.infer<typeof ReviewedCaseSourceSchema>

const InputSourceIdentitySchema = z
  .object({
    private_capture_digest: DigestSchema,
    raw_sha256: DigestSchema,
    source_byte_length: z
      .number()
      .int()
      .nonnegative()
      .max(OFFLINE_ASSESSMENT_LIMITS.maxAnswerBytes),
    decoded_string_identity: DigestSchema,
  })
  .strict()
  .readonly()

const ExplicitCaseMappingSchema = z
  .object({
    case_id: CaseIdSchema,
    submission: z
      .object({
        kind: z.literal("answer"),
        decoded_string_identity: DigestSchema,
      })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly()

const InputMappingReviewSchema = z
  .object({
    reviewer_id: CaseInventoryReviewerIdSchema,
    reviewed_at: z.string().datetime(),
    source_and_mapping_reviewed: z.literal(true),
  })
  .strict()
  .readonly()

const AssessmentInputBindingPayloadSchema = z
  .object({
    schema: z.literal("goppi.assessment_input_binding.v1"),
    assessment_id: OfflineAssessmentIdSchema,
    source: InputSourceIdentitySchema,
    decode_profile: z.literal("utf8_strict_v1"),
    read_profile: z.literal("single_utf8_final_message"),
    mapping_origin: z.literal("explicit_operator_binding"),
    mappings: z.tuple([ExplicitCaseMappingSchema]).readonly(),
    review: InputMappingReviewSchema,
    authentication_scope: z.literal("project_local_integrity_only"),
  })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    if (
      value.mappings[0].submission.decoded_string_identity !== value.source.decoded_string_identity
    )
      context.addIssue({
        code: "custom",
        path: ["mappings", 0, "submission", "decoded_string_identity"],
        message: "mapping must reference the exact decoded source string",
      })
  })

export const AssessmentInputBindingSchema = AssessmentInputBindingPayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    checkNativeAaContent(value, "reviewed-assessment-input-binding", context)
    if (
      value.mappings[0].submission.decoded_string_identity !== value.source.decoded_string_identity
    )
      context.addIssue({ code: "custom", message: "input binding mapping mismatch" })
  })
export type AssessmentInputBinding = z.infer<typeof AssessmentInputBindingSchema>

export const ReviewedNeutralVerifierReferenceSchema = z
  .object({
    verifier_id: AuthoredVerifierIdSchema,
    verifier_identity_digest: DigestSchema,
    source_digest: DigestSchema,
    profile_identity_digest: DigestSchema,
    protocol: z.literal("json_stdio_assessment_v1"),
  })
  .strict()
  .readonly()
export type ReviewedNeutralVerifierReference = z.infer<
  typeof ReviewedNeutralVerifierReferenceSchema
>

const SubjectReferenceSchema = z
  .object({
    case_id: CaseIdSchema,
    mapping_index: z.literal(0),
    decoded_string_identity: DigestSchema,
  })
  .strict()
  .readonly()

export const ReviewedOperatorAnswerSetSpecSchema = z
  .object({
    schema: z.literal("goppi.reviewed_answer_set.v1"),
    assessment_id: OfflineAssessmentIdSchema,
    case_source: ReviewedCaseSourceSchema,
    input_binding_digest: DigestSchema,
    verifier: ReviewedNeutralVerifierReferenceSchema,
    resources: OfflineAssessmentResourcesSchema,
    producer_claim: OfflineAssessmentProducerClaimSchema,
    subject: SubjectReferenceSchema,
    control_ids: z.tuple([CaseInventoryTokenSchema, CaseInventoryTokenSchema]).readonly(),
  })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    if (value.control_ids[0] === value.control_ids[1])
      context.addIssue({
        code: "custom",
        path: ["control_ids"],
        message: "control IDs must differ",
      })
  })
export type ReviewedOperatorAnswerSetSpec = z.infer<typeof ReviewedOperatorAnswerSetSpecSchema>

const ReviewedAnswerSetReviewScopeSchema = z
  .object({
    instructions_and_private_material_reviewed: z.boolean(),
    controls_reviewed: z.boolean(),
    verifier_source_reviewed: z.boolean(),
    source_claims_reviewed: z.boolean(),
    resources_reviewed: z.literal(true),
    producer_claim_reviewed: z.literal(true),
    case_source_and_input_mapping_reviewed: z.literal(true),
    verifier_reference_reviewed: z.literal(true),
    control_references_reviewed: z.literal(true),
    trusted_local_verifier_filesystem_and_network_access_acknowledged: z.literal(true),
  })
  .strict()
  .readonly()

const ReviewedAnswerSetRecordPayloadSchema = z
  .object({
    schema: z.literal("goppi.reviewed_answer_set_record.v1"),
    spec: ReviewedOperatorAnswerSetSpecSchema,
    reviewer_id: CaseInventoryReviewerIdSchema,
    reviewed_at: z.string().datetime(),
    review_scope: ReviewedAnswerSetReviewScopeSchema,
    review_exposure: z
      .object({
        subject_answer_seen_before_decision: z.literal(true),
        external_exposure: z.enum(["none_known", "known", "unknown"]),
      })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly()

export const ReviewedAnswerSetRecordSchema = ReviewedAnswerSetRecordPayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) =>
    checkNativeAaContent(value, "reviewed-answer-set-record", context),
  )
export type ReviewedAnswerSetRecord = z.infer<typeof ReviewedAnswerSetRecordSchema>

const ReviewedIntentSlotSchema = z
  .object({
    slot_kind: z.enum(["control", "subject"]),
    slot_id: CaseIdSchema,
    case_id: CaseIdSchema,
    submission_kind: z.literal("answer"),
    submission_fingerprint: SubmissionFingerprintSchema,
    expected_binary: z.boolean().nullable(),
    attempt_id: AttemptIdSchema,
    request_digest: DigestSchema,
  })
  .strict()
  .readonly()
  .superRefine((slot, context) => {
    const control = slot.slot_kind === "control"
    if (
      control !== (slot.expected_binary !== null) ||
      (control && !CaseInventoryTokenSchema.safeParse(slot.slot_id).success) ||
      (!control && slot.slot_id !== slot.case_id)
    )
      context.addIssue({ code: "custom", message: "reviewed intent slot binding mismatch" })
  })

const ReviewedIntentVerifierSchema = ReviewedNeutralVerifierReferenceSchema.unwrap()
  .extend({
    workspace_source_digest: DigestSchema,
    graph_digest: DigestSchema,
    materialization_binding_digest: DigestSchema,
    data_identity_digest: DigestSchema,
    executable_digest: DigestSchema,
    runtime_digest_set: DigestSchema,
  })
  .strict()
  .readonly()

const ReviewedIntentPayloadSchema = z
  .object({
    schema: z.literal("goppi.reviewed_answer_assessment_intent.v1"),
    assessment_id: OfflineAssessmentIdSchema,
    spec_digest: DigestSchema,
    input_binding_digest: DigestSchema,
    case_source: ReviewedCaseSourceSchema,
    producer_claim: OfflineAssessmentProducerClaimSchema,
    verifier: ReviewedIntentVerifierSchema,
    resources: OfflineAssessmentResourcesSchema,
    slots: z
      .tuple([ReviewedIntentSlotSchema, ReviewedIntentSlotSchema, ReviewedIntentSlotSchema])
      .readonly(),
  })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    if (!validReviewedIntentInventory(value.slots))
      context.addIssue({
        code: "custom",
        path: ["slots"],
        message: "one subject and true/false controls required",
      })
  })

export const ReviewedOfflineAssessmentIntentSchema = ReviewedIntentPayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    checkNativeAaContent(value, "reviewed-answer-assessment-intent", context)
    if (!validReviewedIntentInventory(value.slots))
      context.addIssue({ code: "custom", message: "reviewed intent inventory mismatch" })
  })
export type ReviewedOfflineAssessmentIntent = z.infer<typeof ReviewedOfflineAssessmentIntentSchema>

function validReviewedIntentInventory(
  slots: readonly [
    z.infer<typeof ReviewedIntentSlotSchema>,
    z.infer<typeof ReviewedIntentSlotSchema>,
    z.infer<typeof ReviewedIntentSlotSchema>,
  ],
): boolean {
  const [first, second, subject] = slots
  return (
    first.slot_kind === "control" &&
    second.slot_kind === "control" &&
    subject.slot_kind === "subject" &&
    first.slot_id !== second.slot_id &&
    first.case_id === subject.case_id &&
    second.case_id === subject.case_id &&
    subject.slot_id === subject.case_id &&
    first.expected_binary !== second.expected_binary
  )
}

const ReviewedPublicCaseSchema = z
  .object({
    case_id: CaseIdSchema,
    disposition: OfflineAssessmentDispositionSchema.exclude(["not_provided"]),
    reason_code: OfflineAssessmentReasonCodeSchema,
    submission_fingerprint: SubmissionFingerprintSchema,
  })
  .strict()
  .readonly()
  .superRefine((row, context) => {
    if (!validOfflineAssessmentPublicReason(row.disposition, row.reason_code))
      context.addIssue({ code: "custom", message: "reviewed public case binding mismatch" })
  })

const ReviewedPublicViewCoreSchema = z
  .object({
    schema: z.literal("goppi.reviewed_answer_assessment.v1"),
    assessment_id: OfflineAssessmentIdSchema,
    view_state: z.enum(["terminal", "activity_unknown"]),
    terminal_status: OfflineAssessmentTerminalStatusSchema.nullable(),
    case_source: z
      .object({ kind: z.literal("reviewed_inventory"), inventory_id: CaseInventoryIdSchema })
      .strict()
      .readonly(),
    assessment_scope: z
      .object({
        case_count: z.literal(1),
        outcome: z.literal("binary"),
        comparative_design_available: z.literal(false),
      })
      .strict()
      .readonly(),
    producer_claim: OfflineAssessmentProducerClaimSchema,
    controls: OfflineAssessmentControlCountsSchema,
    counts: OfflineAssessmentCaseCountsSchema,
    cases: z.tuple([ReviewedPublicCaseSchema]).or(z.tuple([])),
    submission_source: z.literal("operator_submitted"),
    input_binding_authenticated: z.literal(true),
    inventory_review_authenticated: z.literal(true),
    review_authority: z.literal("operator_declaration_unverified_identity"),
    reviewer_identity_authenticated: z.literal(false),
    producer_execution_authenticated: z.literal(false),
    runner_started_by_goppi: z.literal(false),
    goppi_model_or_provider_port_called: z.literal(false),
    credential_resolver_called: z.literal(false),
    grant_consumed: z.literal(false),
    runtime_performance_measured: z.literal(false),
    provider_cost_measured: z.literal(false),
    paired_effect_available: z.literal(false),
    confirmation_case_access: z.literal(false),
    control_expectations_authenticated: z.literal(true),
    verifier_external_network_or_model_contact: z.literal("not_observed"),
    human_review: z.literal("required"),
    merge_authorized: z.literal(false),
    revert_authorized: z.literal(false),
  })
  .strict()

const ReviewedAssessViewPayloadSchema = ReviewedPublicViewCoreSchema.extend({
  action: z.literal("execute"),
  next_command: z.string().min(1).max(512),
}).strict()

const ReviewedInspectViewPayloadSchema = ReviewedPublicViewCoreSchema.extend({
  action: z.literal("show"),
  next_command: z.null(),
  next_action: z.enum(["review_terminal_evidence", "investigate_unresolved_activity"]),
}).strict()

const ReviewedPublicViewPayloadSchema = z
  .discriminatedUnion("action", [
    ReviewedAssessViewPayloadSchema.readonly(),
    ReviewedInspectViewPayloadSchema.readonly(),
  ])
  .superRefine((value, context) => {
    if (!validReviewedPublicView(value))
      context.addIssue({ code: "custom", message: "reviewed public view state mismatch" })
  })

export const ReviewedOfflineAssessmentPublicViewSchema = z
  .discriminatedUnion("action", [
    ReviewedAssessViewPayloadSchema.extend({ public_projection_digest: DigestSchema })
      .strict()
      .readonly(),
    ReviewedInspectViewPayloadSchema.extend({ public_projection_digest: DigestSchema })
      .strict()
      .readonly(),
  ])
  .superRefine((value, context) => {
    const { public_projection_digest: _digest, ...payload } = value
    if (!validReviewedPublicView(payload))
      context.addIssue({ code: "custom", message: "reviewed public view state mismatch" })
    if (value.public_projection_digest !== calculateReviewedPublicProjectionDigest(payload))
      context.addIssue({ code: "custom", message: "reviewed public projection digest mismatch" })
  })
export type ReviewedOfflineAssessmentPublicView = z.infer<
  typeof ReviewedOfflineAssessmentPublicViewSchema
>

const ReviewedStoredResultPayloadSchema = z
  .object({
    schema: z.literal("goppi.reviewed_answer_assessment_result.v1"),
    assessment_id: OfflineAssessmentIdSchema,
    intent_digest: DigestSchema,
    lease_digest: DigestSchema,
    row_digests: z.tuple([DigestSchema, DigestSchema, DigestSchema]).readonly(),
    public_view: ReviewedOfflineAssessmentPublicViewSchema.refine(
      (view) => view.action === "execute" && view.view_state === "terminal",
    ),
  })
  .strict()
  .readonly()

export const ReviewedOfflineAssessmentStoredResultSchema =
  ReviewedStoredResultPayloadSchema.unwrap()
    .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
    .strict()
    .readonly()
    .superRefine((value, context) =>
      checkNativeAaContent(value, "reviewed-answer-assessment-result", context),
    )
export type ReviewedOfflineAssessmentStoredResult = z.infer<
  typeof ReviewedOfflineAssessmentStoredResultSchema
>

export function calculateAssessmentInputBindingDigest(input: unknown): string {
  return AssessmentInputBindingSchema.parse(input).content_digest
}

export function createAssessmentPrivateCapture(
  input: Readonly<{
    assessment_id: string
    raw_bytes: Uint8Array
  }>,
  key: Uint8Array,
): AssessmentPrivateCapture {
  if (input.raw_bytes.byteLength > OFFLINE_ASSESSMENT_LIMITS.maxAnswerBytes)
    throw new RangeError("ASSESSMENT_PRIVATE_CAPTURE_TOO_LARGE")
  const decoded = createExactUtf8Decoder().decode(input.raw_bytes)
  return sealNativeAa(
    AssessmentPrivateCaptureSchema,
    "reviewed-assessment-private-capture",
    AssessmentPrivateCapturePayloadSchema.parse({
      schema: "goppi.assessment_private_capture.v1",
      assessment_id: input.assessment_id,
      raw_bytes_base64: Buffer.from(input.raw_bytes).toString("base64"),
      raw_sha256: rawSha256(input.raw_bytes),
      source_byte_length: input.raw_bytes.byteLength,
      decoded_string_identity: calculateCapturedDecodedStringIdentity(decoded),
      decode_profile: "utf8_strict_v1",
      authentication_scope: "project_local_integrity_only",
    }),
    key,
  )
}

export function verifyAssessmentPrivateCapture(input: unknown, key: Uint8Array) {
  return verifyNativeAa(
    AssessmentPrivateCaptureSchema,
    "reviewed-assessment-private-capture",
    input,
    key,
  )
}

export function readAssessmentPrivateCapture(
  input: unknown,
  key: Uint8Array,
): Readonly<{ capture: AssessmentPrivateCapture; decoded_string: string }> {
  const capture = verifyAssessmentPrivateCapture(input, key)
  const raw = Buffer.from(capture.raw_bytes_base64, "base64")
  return {
    capture,
    decoded_string: createExactUtf8Decoder().decode(raw),
  }
}

export function createAssessmentInputBinding(
  input: Readonly<{
    assessment_id: string
    case_id: string
    private_capture: unknown
    reviewer_id: string
    reviewed_at: string
  }>,
  key: Uint8Array,
): AssessmentInputBinding {
  const capture = verifyAssessmentPrivateCapture(input.private_capture, key)
  if (capture.assessment_id !== input.assessment_id)
    throw new Error("ASSESSMENT_PRIVATE_CAPTURE_BINDING_MISMATCH")
  return sealAssessmentInputBinding(
    {
      schema: "goppi.assessment_input_binding.v1",
      assessment_id: input.assessment_id,
      source: {
        private_capture_digest: capture.content_digest,
        raw_sha256: capture.raw_sha256,
        source_byte_length: capture.source_byte_length,
        decoded_string_identity: capture.decoded_string_identity,
      },
      decode_profile: capture.decode_profile,
      read_profile: "single_utf8_final_message",
      mapping_origin: "explicit_operator_binding",
      mappings: [
        {
          case_id: input.case_id,
          submission: {
            kind: "answer",
            decoded_string_identity: capture.decoded_string_identity,
          },
        },
      ],
      review: {
        reviewer_id: input.reviewer_id,
        reviewed_at: input.reviewed_at,
        source_and_mapping_reviewed: true,
      },
      authentication_scope: "project_local_integrity_only",
    },
    key,
  )
}

export function sealAssessmentInputBinding(
  input: unknown,
  key: Uint8Array,
): AssessmentInputBinding {
  return sealNativeAa(
    AssessmentInputBindingSchema,
    "reviewed-assessment-input-binding",
    AssessmentInputBindingPayloadSchema.parse(input),
    key,
  )
}

export function verifyAssessmentInputBinding(input: unknown, key: Uint8Array) {
  return verifyNativeAa(
    AssessmentInputBindingSchema,
    "reviewed-assessment-input-binding",
    input,
    key,
  )
}

export function calculateReviewedOperatorAnswerSetSpecDigest(input: unknown): string {
  return calculateLengthPrefixedSha256([
    "goppi:reviewed-answer-set-spec:v1",
    canonicalJson(ReviewedOperatorAnswerSetSpecSchema.parse(input)),
  ])
}

export function createReviewedAnswerSetRecord(
  input: unknown,
  key: Uint8Array,
): ReviewedAnswerSetRecord {
  return sealNativeAa(
    ReviewedAnswerSetRecordSchema,
    "reviewed-answer-set-record",
    ReviewedAnswerSetRecordPayloadSchema.parse(input),
    key,
  )
}

export function verifyReviewedAnswerSetRecord(input: unknown, key: Uint8Array) {
  return verifyNativeAa(ReviewedAnswerSetRecordSchema, "reviewed-answer-set-record", input, key)
}

export function sealReviewedOfflineAssessmentIntent(
  input: unknown,
  key: Uint8Array,
): ReviewedOfflineAssessmentIntent {
  return sealNativeAa(
    ReviewedOfflineAssessmentIntentSchema,
    "reviewed-answer-assessment-intent",
    ReviewedIntentPayloadSchema.parse(input),
    key,
  )
}

export function verifyReviewedOfflineAssessmentIntent(input: unknown, key: Uint8Array) {
  return verifyNativeAa(
    ReviewedOfflineAssessmentIntentSchema,
    "reviewed-answer-assessment-intent",
    input,
    key,
  )
}

export function createReviewedOfflineAssessmentPublicView(
  input: unknown,
): ReviewedOfflineAssessmentPublicView {
  const payload = ReviewedPublicViewPayloadSchema.parse(input)
  return ReviewedOfflineAssessmentPublicViewSchema.parse({
    ...payload,
    public_projection_digest: calculateReviewedPublicProjectionDigest(payload),
  })
}

export function sealReviewedOfflineAssessmentResult(input: unknown, key: Uint8Array) {
  return sealNativeAa(
    ReviewedOfflineAssessmentStoredResultSchema,
    "reviewed-answer-assessment-result",
    ReviewedStoredResultPayloadSchema.parse(input),
    key,
  )
}

export function verifyReviewedOfflineAssessmentResult(input: unknown, key: Uint8Array) {
  return verifyNativeAa(
    ReviewedOfflineAssessmentStoredResultSchema,
    "reviewed-answer-assessment-result",
    input,
    key,
  )
}

function calculateReviewedPublicProjectionDigest(input: unknown): string {
  return calculateLengthPrefixedSha256([
    "goppi:reviewed-answer-assessment-public-projection:v1",
    canonicalJson(input),
  ])
}

function checkPrivateCaptureSemantics(
  value: Readonly<{
    raw_bytes_base64: string
    raw_sha256: string
    source_byte_length: number
    decoded_string_identity: string
  }>,
  context: z.RefinementCtx,
): void {
  let raw: Buffer
  try {
    raw = Buffer.from(value.raw_bytes_base64, "base64")
  } catch {
    context.addIssue({ code: "custom", path: ["raw_bytes_base64"], message: "invalid base64" })
    return
  }
  if (raw.toString("base64") !== value.raw_bytes_base64) {
    context.addIssue({
      code: "custom",
      path: ["raw_bytes_base64"],
      message: "non-canonical base64",
    })
    return
  }
  let decoded: string
  try {
    decoded = createExactUtf8Decoder().decode(raw)
  } catch {
    context.addIssue({ code: "custom", path: ["raw_bytes_base64"], message: "invalid UTF-8" })
    return
  }
  if (
    raw.byteLength !== value.source_byte_length ||
    rawSha256(raw) !== value.raw_sha256 ||
    calculateCapturedDecodedStringIdentity(decoded) !== value.decoded_string_identity
  )
    context.addIssue({ code: "custom", message: "private capture identity mismatch" })
}

function rawSha256(value: Uint8Array): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`
}

function validReviewedPublicView(value: z.infer<typeof ReviewedPublicViewPayloadSchema>): boolean {
  const terminal = value.view_state === "terminal"
  if (
    terminal !== (value.terminal_status !== null) ||
    terminal !== (value.counts.count_scope === "terminal_complete") ||
    (terminal ? value.cases.length !== 1 : value.cases.length !== 0) ||
    value.counts.cases_planned !== 1 ||
    value.counts.submissions_provided !== 1 ||
    value.counts.cases_not_provided !== 0 ||
    (value.action === "show" &&
      value.next_action !==
        (terminal ? "review_terminal_evidence" : "investigate_unresolved_activity"))
  )
    return false
  return (
    !terminal ||
    value.terminal_status === null ||
    validOfflineAssessmentTerminalSummary({
      terminal_status: value.terminal_status,
      controls: value.controls,
      counts: value.counts,
      cases: value.cases,
    })
  )
}
