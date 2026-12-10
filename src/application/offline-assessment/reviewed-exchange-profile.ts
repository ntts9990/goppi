import { createHash } from "node:crypto"

import { z } from "zod"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { exactUtf8 } from "../../content-addressing/exact-utf8.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import {
  calculateSaltedCommitment,
  SALTED_COMMITMENT_PROFILE,
  SALTED_COMMITMENT_SALT_BYTES,
} from "../../content-addressing/salted-commitment.js"
import { Base64Salt32Schema } from "../../contracts/common.js"
import {
  OFFLINE_ASSESSMENT_LIMITS,
  OfflineAssessmentIdSchema,
  validOfflineAssessmentTerminalSummary,
} from "./contracts.js"
import {
  assertPinnedOperatorAnswerUme1Schema,
  OPERATOR_ANSWER_UME1_ATTRIBUTION,
  OperatorAnswerUme1AttributionSchema,
  operatorAnswerUmeAvailability,
} from "./exchange-profile.js"

export const REVIEWED_ANSWER_EXCHANGE_FORMAT_SCOPE =
  "terminal_reviewed_external_answer_assessment" as const
export const REVIEWED_ANSWER_EXCHANGE_ASSESSMENT_SCHEMA =
  "goppi.reviewed_answer_exchange_assessment.v1" as const
export const REVIEWED_ANSWER_EXCHANGE_SCHEMAS_SCHEMA =
  "goppi.reviewed_answer_exchange_schemas.v1" as const
export const REVIEWED_ANSWER_EXCHANGE_MANIFEST_SCHEMA =
  "goppi.reviewed_answer_exchange_manifest.v1" as const

export const REVIEWED_ANSWER_SOURCE_COMMITMENT_PROFILE = SALTED_COMMITMENT_PROFILE
export const REVIEWED_ANSWER_SOURCE_SALT_SCHEMA =
  "goppi.reviewed_answer_exchange_source_salt.v1" as const
/** CSPRNG bytes per export, the shared salted commitment size. */
export const REVIEWED_ANSWER_SOURCE_SALT_BYTES = SALTED_COMMITMENT_SALT_BYTES
export const REVIEWED_ANSWER_SOURCE_SALT_MAX_FILE_BYTES = 512
/** The one member of the private salt directory that export writes beside, not inside, the exchange. */
export const REVIEWED_ANSWER_SOURCE_SALT_FILE = "source-salt.json"

const MANIFEST_DIGEST_DOMAIN = "goppi:reviewed-answer-exchange-manifest:v1"
const SOURCE_COMMITMENT_DOMAIN = "goppi:reviewed-answer-source-commitment:v1"
/**
 * The exact schemas.json bytes of this profile version. Verification compares their digest and
 * never regenerates them, so a later JSON Schema generator change cannot invalidate an exchange
 * already written; the build refuses to emit schemas that drift from them.
 */
const PINNED_SCHEMA_BUNDLE_SHA256 =
  "sha256:a6f422bec4e84e004972d870c69508e0db0e74f9418f32d87e9b918955a4ac74" as const
const MEMBER_PATHS = [
  "assessment.json",
  "evidence-result.json",
  "schemas.json",
  "ume1-schema.json",
] as const
export const REVIEWED_ANSWER_EXCHANGE_ARTIFACT_NAMES = Object.freeze([
  ...MEMBER_PATHS,
  "manifest.json",
] as const)
const MANIFEST_MAX_BYTES = 64 * 1024
const ReviewedDigestSchema = z
  .string()
  .regex(/^sha256:[0-9a-f]{64}$/)
  .readonly()

const OperationalReasonSchema = z.enum([
  "native_unavailable",
  "verifier_timeout",
  "verifier_exit_error",
  "verifier_protocol_error",
  "verifier_identity_mismatch",
  "verifier_output_limit",
  "verifier_process_failure",
  "cleanup_unresolved",
])
const CaseCoordinateSchema = z
  .object({ kind: z.literal("case"), index: z.literal(0) })
  .strict()
  .readonly()
const ReviewedCaseSchema = z.union([
  reviewedCase("verifier_binary_true", "binary_true"),
  reviewedCase("verifier_binary_false", "binary_false"),
  reviewedCase("verifier_unknown", "verifier_unknown"),
  reviewedCase("verifier_indeterminate", "verifier_indeterminate"),
  ...OperationalReasonSchema.options.map((reason) => reviewedCase("operational_failure", reason)),
  reviewedCase("not_started", "not_started_after_control_mismatch"),
  reviewedCase("not_started", "not_started_after_operational_failure"),
])
const ControlCountSchema = z.number().int().nonnegative().max(2)
const ReviewedControlsSchema = z
  .object({
    controls_planned: z.literal(2),
    controls_matched: ControlCountSchema,
    controls_mismatched: ControlCountSchema,
    controls_operational: ControlCountSchema,
    controls_unstarted: ControlCountSchema,
  })
  .strict()
  .readonly()
const SubjectCountSchema = z.number().int().nonnegative().max(1)
const ReviewedCountsSchema = z
  .object({
    count_scope: z.literal("terminal_complete"),
    cases_planned: z.literal(1),
    submissions_provided: z.literal(1),
    cases_not_provided: z.literal(0),
    binary_true: SubjectCountSchema,
    binary_false: SubjectCountSchema,
    unknown: SubjectCountSchema,
    indeterminate: SubjectCountSchema,
    operational_failure: SubjectCountSchema,
    not_started: SubjectCountSchema,
  })
  .strict()
  .readonly()
const ReviewedTerminalStatusSchema = z.enum(["complete", "blocked_controls", "partial_operational"])
/**
 * The retained answer appears only as a salted commitment: neither its plain digest nor its exact
 * length, either of which lets a reader confirm a guessed short or templated answer.
 */
const SourceBindingSchema = z
  .object({
    read_profile: z.literal("single_utf8_final_message"),
    decode_profile: z.literal("utf8_strict_v1"),
    commitment_profile: z.literal(REVIEWED_ANSWER_SOURCE_COMMITMENT_PROFILE),
    source_commitment: ReviewedDigestSchema,
  })
  .strict()
  .readonly()
const ReviewedAnswerSourceSaltSchema = z
  .object({
    schema: z.literal(REVIEWED_ANSWER_SOURCE_SALT_SCHEMA),
    source_commitment: ReviewedDigestSchema,
    salt: Base64Salt32Schema,
  })
  .strict()
  .readonly()
export const ReviewedExporterLocalChainChecksSchema = z
  .object({
    private_capture_to_input_binding: z.literal("checked_existing_key"),
    reviewed_answer_set_spec_to_intent: z.literal("checked_existing_key"),
    case_inventory_review: z.literal("checked_existing_key"),
    rows_result_completion: z.literal("checked_existing_key"),
    public_projection: z.literal("recomputed_and_matched"),
  })
  .strict()
  .readonly()
const ReviewDeclarationsSchema = z
  .object({
    case_inventory_review: z.literal("present_locally_authenticated_declaration"),
    answer_review_required_scope: z.literal("complete_locally_authenticated_declaration"),
    subject_answer_seen_before_decision: z.literal(true),
    reviewer_identity_authenticated: z.literal(false),
  })
  .strict()
  .readonly()

const AssessmentBaseSchema = z
  .object({
    schema: z.literal(REVIEWED_ANSWER_EXCHANGE_ASSESSMENT_SCHEMA),
    assessment_id: OfflineAssessmentIdSchema,
    terminal_status: ReviewedTerminalStatusSchema,
    source: SourceBindingSchema,
    case: ReviewedCaseSchema,
    controls: ReviewedControlsSchema,
    counts: ReviewedCountsSchema,
    review_declarations: ReviewDeclarationsSchema,
    exporter_local_chain_checks: ReviewedExporterLocalChainChecksSchema,
    execution: z
      .object({
        verifier_process_starts_during_export: z.literal(0),
        goppi_model_or_provider_port_called: z.literal(false),
        provider_credential_resolver_called: z.literal(false),
        grant_consumed: z.literal(false),
      })
      .strict()
      .readonly(),
    trust: z
      .object({
        producer_execution_authenticated: z.literal(false),
        control_expectations_independently_authenticated: z.literal(false),
        verifier_external_network_or_model_contact: z.literal("not_observed"),
        runtime_performance_measured: z.literal(false),
        provider_cost_measured: z.literal(false),
        paired_effect_available: z.literal(false),
        independent_provenance_established: z.literal(false),
        human_review: z.literal("required"),
        operational_effect_authorized: z.literal(false),
        merge_authorized: z.literal(false),
        revert_authorized: z.literal(false),
      })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly()

export const ReviewedAnswerExchangeAssessmentSchema = AssessmentBaseSchema.superRefine(
  (assessment, context) => {
    if (
      assessment.controls.controls_matched +
        assessment.controls.controls_mismatched +
        assessment.controls.controls_operational +
        assessment.controls.controls_unstarted !==
        assessment.controls.controls_planned ||
      !validOfflineAssessmentTerminalSummary({
        terminal_status: assessment.terminal_status,
        controls: assessment.controls,
        counts: assessment.counts,
        cases: [{ case_id: "reviewed-exchange-case", ...assessment.case }],
      })
    )
      context.addIssue({ code: "custom", message: "terminal assessment summary mismatch" })
  },
)
export type ReviewedAnswerExchangeAssessment = z.infer<
  typeof ReviewedAnswerExchangeAssessmentSchema
>

export const ReviewedAnswerExchangeSnapshotSchema = z
  .object({
    assessment_id: OfflineAssessmentIdSchema,
    terminal_status: ReviewedTerminalStatusSchema,
    source: SourceBindingSchema,
    case: ReviewedCaseSchema,
    controls: ReviewedControlsSchema,
    counts: ReviewedCountsSchema,
    review_declarations: ReviewDeclarationsSchema,
    exporter_local_chain_checks: ReviewedExporterLocalChainChecksSchema,
  })
  .strict()
  .readonly()
export type ReviewedAnswerExchangeSnapshot = z.infer<typeof ReviewedAnswerExchangeSnapshotSchema>

const UmeItemBaseSchema = z
  .object({
    coordinate: CaseCoordinateSchema,
    metric: z
      .object({ semantic_binding: z.literal("unbound"), source_metric_index: z.literal(0) })
      .strict()
      .readonly(),
    applicability: z.literal("applicable"),
    origin: z.literal("source_claim"),
    method: z.null(),
    policy: z.null(),
    permitted_effect: z.literal("descriptive"),
  })
  .strict()
const ReviewedUmeItemSchema = z.discriminatedUnion("availability", [
  UmeItemBaseSchema.extend({
    availability: z.literal("observed"),
    value: z.boolean(),
    reason: z.null(),
    next_action: z.literal("none"),
  }),
  UmeItemBaseSchema.extend({
    availability: z.literal("abstained"),
    value: z.null(),
    reason: z.literal("SOURCE_ABSTAINED"),
    next_action: z.literal("inspect_source"),
  }),
  UmeItemBaseSchema.extend({
    availability: z.literal("error"),
    value: z.null(),
    reason: z.literal("SOURCE_ERROR"),
    next_action: z.literal("inspect_source"),
  }),
  UmeItemBaseSchema.extend({
    availability: z.literal("missing"),
    value: z.null(),
    reason: z.literal("SOURCE_MISSING"),
    next_action: z.literal("inspect_source"),
  }),
])
export const ReviewedAnswerExchangeUme1ResultSchema = z
  .object({
    schema: z.literal("evidence_result.v1"),
    source: z
      .object({
        format: z.literal("goppi.reviewed_answer_assessment"),
        format_version: z.literal("v1"),
        identity: z
          .object({ kind: z.literal("single_file"), raw_hash: ReviewedDigestSchema })
          .strict()
          .readonly(),
      })
      .strict()
      .readonly(),
    processing: z
      .object({ state: z.literal("analyzed"), reason: z.null(), next_action: z.literal("none") })
      .strict()
      .readonly(),
    population: z
      .object({
        unit: z.literal("case"),
        planned_count: z.literal(1),
        observed_count: z.literal(1),
      })
      .strict()
      .readonly(),
    items: z.tuple([ReviewedUmeItemSchema]).readonly(),
    verification: z.tuple([]),
  })
  .strict()
  .readonly()
export type ReviewedAnswerExchangeUme1Result = z.infer<
  typeof ReviewedAnswerExchangeUme1ResultSchema
>

const ManifestFileSchema = <Role extends string, Path extends string>(role: Role, path: Path) =>
  z
    .object({
      role: z.literal(role),
      path: z.literal(path),
      bytes: z.number().int().positive(),
      sha256: ReviewedDigestSchema,
    })
    .strict()
    .readonly()
const ManifestPayloadSchema = z
  .object({
    schema: z.literal(REVIEWED_ANSWER_EXCHANGE_MANIFEST_SCHEMA),
    format_scope: z.literal(REVIEWED_ANSWER_EXCHANGE_FORMAT_SCOPE),
    status: z.literal("complete"),
    files: z
      .tuple([
        ManifestFileSchema("assessment", "assessment.json"),
        ManifestFileSchema("evidence_result", "evidence-result.json"),
        ManifestFileSchema("profile_schemas", "schemas.json"),
        ManifestFileSchema("ume1_schema", "ume1-schema.json"),
      ])
      .readonly(),
    exporter_local_chain_authentication: z.literal("exporter_claimed_checked_not_reverified"),
    source_authentication_independently_reverified: z.literal(false),
    independent_provenance_established: z.literal(false),
  })
  .strict()
  .readonly()
export const ReviewedAnswerExchangeManifestSchema = ManifestPayloadSchema.unwrap()
  .extend({ content_digest: ReviewedDigestSchema })
  .strict()
  .readonly()
  .superRefine((manifest, context) => {
    const { content_digest: _contentDigest, ...payload } = manifest
    if (manifest.content_digest !== manifestDigest(payload))
      context.addIssue({
        code: "custom",
        path: ["content_digest"],
        message: "manifest content digest mismatch",
      })
  })
export type ReviewedAnswerExchangeManifest = z.infer<typeof ReviewedAnswerExchangeManifestSchema>

const JsonSchemaObjectSchema = z.record(z.string(), z.unknown()).readonly()
export const ReviewedAnswerExchangeSchemaBundleSchema = z
  .object({
    schema: z.literal(REVIEWED_ANSWER_EXCHANGE_SCHEMAS_SCHEMA),
    format_scope: z.literal(REVIEWED_ANSWER_EXCHANGE_FORMAT_SCOPE),
    members: z
      .tuple([
        z.literal("assessment.json"),
        z.literal("evidence-result.json"),
        z.literal("schemas.json"),
        z.literal("ume1-schema.json"),
      ])
      .readonly(),
    assessment: JsonSchemaObjectSchema,
    manifest: JsonSchemaObjectSchema,
    ume1: OperatorAnswerUme1AttributionSchema,
  })
  .strict()
  .readonly()
export type ReviewedAnswerExchangeSchemaBundle = z.infer<
  typeof ReviewedAnswerExchangeSchemaBundleSchema
>

export type ReviewedAnswerExchangeArtifactName =
  (typeof REVIEWED_ANSWER_EXCHANGE_ARTIFACT_NAMES)[number]
export type ReviewedAnswerExchangeArtifact = Readonly<{
  name: ReviewedAnswerExchangeArtifactName
  bytes: Uint8Array
}>
export type ReviewedAnswerExchangeArtifacts = readonly [
  ReviewedAnswerExchangeArtifact,
  ReviewedAnswerExchangeArtifact,
  ReviewedAnswerExchangeArtifact,
  ReviewedAnswerExchangeArtifact,
  ReviewedAnswerExchangeArtifact,
]
export type ValidatedReviewedAnswerExchangeClosure = Readonly<{
  assessment: ReviewedAnswerExchangeAssessment
  evidence_result: ReviewedAnswerExchangeUme1Result
  schema_bundle: ReviewedAnswerExchangeSchemaBundle
  manifest: ReviewedAnswerExchangeManifest
}>

export function buildReviewedAnswerExchangeArtifacts(
  input: unknown,
  pinnedUme1SchemaBytes: Uint8Array,
): ReviewedAnswerExchangeArtifacts {
  const snapshot = ReviewedAnswerExchangeSnapshotSchema.parse(input)
  const pinnedBytes = copyBytes(
    pinnedUme1SchemaBytes,
    reviewedAnswerExchangeArtifactMaxBytes("ume1-schema.json"),
  )
  assertPinnedOperatorAnswerUme1Schema(pinnedBytes)
  const assessment = ReviewedAnswerExchangeAssessmentSchema.parse({
    schema: REVIEWED_ANSWER_EXCHANGE_ASSESSMENT_SCHEMA,
    ...snapshot,
    execution: {
      verifier_process_starts_during_export: 0,
      goppi_model_or_provider_port_called: false,
      provider_credential_resolver_called: false,
      grant_consumed: false,
    },
    trust: {
      producer_execution_authenticated: false,
      control_expectations_independently_authenticated: false,
      verifier_external_network_or_model_contact: "not_observed",
      runtime_performance_measured: false,
      provider_cost_measured: false,
      paired_effect_available: false,
      independent_provenance_established: false,
      human_review: "required",
      operational_effect_authorized: false,
      merge_authorized: false,
      revert_authorized: false,
    },
  })
  const assessmentBytes = jsonBytes(assessment)
  const evidenceResult = buildUmeResult(assessment, rawSha256(assessmentBytes))
  const schemaBundle = ReviewedAnswerExchangeSchemaBundleSchema.parse({
    schema: REVIEWED_ANSWER_EXCHANGE_SCHEMAS_SCHEMA,
    format_scope: REVIEWED_ANSWER_EXCHANGE_FORMAT_SCOPE,
    members: MEMBER_PATHS,
    assessment: assessmentJsonSchema(),
    manifest: manifestJsonSchema(),
    ume1: OPERATOR_ANSWER_UME1_ATTRIBUTION,
  })
  const schemaBundleBytes = jsonBytes(schemaBundle)
  if (rawSha256(schemaBundleBytes) !== PINNED_SCHEMA_BUNDLE_SHA256)
    throw new TypeError("reviewed answer exchange schemas drifted from the pinned bytes")
  const members = [
    artifact("assessment.json", assessmentBytes),
    artifact("evidence-result.json", jsonBytes(evidenceResult)),
    artifact("schemas.json", schemaBundleBytes),
    artifact("ume1-schema.json", pinnedBytes),
  ] as const
  const manifestPayload = ManifestPayloadSchema.parse({
    schema: REVIEWED_ANSWER_EXCHANGE_MANIFEST_SCHEMA,
    format_scope: REVIEWED_ANSWER_EXCHANGE_FORMAT_SCOPE,
    status: "complete",
    files: members.map((member, index) => ({
      role: ["assessment", "evidence_result", "profile_schemas", "ume1_schema"][index],
      path: member.name,
      bytes: member.bytes.byteLength,
      sha256: rawSha256(member.bytes),
    })),
    exporter_local_chain_authentication: "exporter_claimed_checked_not_reverified",
    source_authentication_independently_reverified: false,
    independent_provenance_established: false,
  })
  const manifest = ReviewedAnswerExchangeManifestSchema.parse({
    ...manifestPayload,
    content_digest: manifestDigest(manifestPayload),
  })
  const artifacts: ReviewedAnswerExchangeArtifacts = Object.freeze([
    ...members,
    artifact("manifest.json", jsonBytes(manifest)),
  ])
  validateReviewedAnswerExchangeClosure(artifacts)
  return artifacts
}

export function validateReviewedAnswerExchangeClosure(
  artifacts: readonly ReviewedAnswerExchangeArtifact[],
): ValidatedReviewedAnswerExchangeClosure {
  if (
    artifacts.length !== REVIEWED_ANSWER_EXCHANGE_ARTIFACT_NAMES.length ||
    artifacts.some((entry, index) => entry.name !== REVIEWED_ANSWER_EXCHANGE_ARTIFACT_NAMES[index])
  )
    throw new TypeError("reviewed answer exchange artifact order mismatch")
  const stable = artifacts.map((entry) => ({
    name: entry.name,
    bytes: copyBytes(entry.bytes, reviewedAnswerExchangeArtifactMaxBytes(entry.name)),
  }))
  const [assessmentArtifact, evidenceArtifact, schemasArtifact, umeArtifact, manifestArtifact] =
    stable
  if (
    assessmentArtifact === undefined ||
    evidenceArtifact === undefined ||
    schemasArtifact === undefined ||
    umeArtifact === undefined ||
    manifestArtifact === undefined
  )
    throw new TypeError("reviewed answer exchange is incomplete")
  const assessment = parseCanonicalJson(
    assessmentArtifact.bytes,
    ReviewedAnswerExchangeAssessmentSchema,
  )
  const evidenceResult = parseCanonicalJson(
    evidenceArtifact.bytes,
    ReviewedAnswerExchangeUme1ResultSchema,
  )
  if (rawSha256(schemasArtifact.bytes) !== PINNED_SCHEMA_BUNDLE_SHA256)
    throw new TypeError("reviewed answer exchange schemas mismatch")
  const schemaBundle = parseCanonicalJson(
    schemasArtifact.bytes,
    ReviewedAnswerExchangeSchemaBundleSchema,
  )
  assertPinnedOperatorAnswerUme1Schema(umeArtifact.bytes)
  const manifest = parseCanonicalJson(manifestArtifact.bytes, ReviewedAnswerExchangeManifestSchema)
  const members = stable.slice(0, MEMBER_PATHS.length)
  manifest.files.forEach((file, index) => {
    const member = members[index]
    if (
      member === undefined ||
      file.path !== member.name ||
      file.bytes !== member.bytes.byteLength ||
      file.sha256 !== rawSha256(member.bytes)
    )
      throw new TypeError(`reviewed answer exchange member mismatch: ${file.path}`)
  })
  if (evidenceResult.source.identity.raw_hash !== rawSha256(assessmentArtifact.bytes))
    throw new TypeError("reviewed answer exchange source binding mismatch")
  if (schemaBundle.ume1.sha256 !== rawSha256(umeArtifact.bytes))
    throw new TypeError("reviewed answer exchange UME-1 pin mismatch")
  const expectedResult = buildUmeResult(assessment, rawSha256(assessmentArtifact.bytes))
  if (canonicalJson(evidenceResult) !== canonicalJson(expectedResult))
    throw new TypeError("reviewed answer exchange UME-1 mapping mismatch")
  return Object.freeze({
    assessment,
    evidence_result: evidenceResult,
    schema_bundle: schemaBundle,
    manifest,
  })
}

export function reviewedAnswerExchangeArtifactMaxBytes(
  name: ReviewedAnswerExchangeArtifactName,
): number {
  // The pinned schema's exact length is a content check, not a read bound: a schema of another
  // length is a different pin and is refused as an invalid exchange, not as oversized input.
  if (name === "manifest.json") return MANIFEST_MAX_BYTES
  return OFFLINE_ASSESSMENT_LIMITS.maxArtifactBytes
}

/**
 * The salted commitment to the exact retained answer bytes: the length-prefixed SHA-256 of the
 * domain `goppi:reviewed-answer-source-commitment:v1`, the 32 salt bytes and the answer bytes.
 * Without the salt, which stays outside the exchange, a reader cannot test a guessed answer.
 */
export function reviewedAnswerSourceCommitment(salt: Uint8Array, source: Uint8Array): string {
  if (!(salt instanceof Uint8Array) || salt.byteLength !== REVIEWED_ANSWER_SOURCE_SALT_BYTES)
    throw new RangeError("reviewed answer source salt must be 32 bytes")
  if (
    !(source instanceof Uint8Array) ||
    source.byteLength > OFFLINE_ASSESSMENT_LIMITS.maxAnswerBytes
  )
    throw new RangeError("reviewed answer source size limit")
  return calculateSaltedCommitment(SOURCE_COMMITMENT_DOMAIN, salt, source)
}

/** The private salt file, written outside the exchange: canonical JSON and a newline. */
export function serializeReviewedAnswerSourceSalt(
  salt: Uint8Array,
  sourceCommitment: string,
): Uint8Array {
  return jsonBytes(
    ReviewedAnswerSourceSaltSchema.parse({
      schema: REVIEWED_ANSWER_SOURCE_SALT_SCHEMA,
      source_commitment: sourceCommitment,
      salt: Buffer.from(salt).toString("base64"),
    }),
  )
}

export function parseReviewedAnswerSourceSalt(
  bytes: Uint8Array,
): Readonly<{ salt: Uint8Array; source_commitment: string }> {
  if (bytes.byteLength > REVIEWED_ANSWER_SOURCE_SALT_MAX_FILE_BYTES)
    throw new RangeError("reviewed answer source salt file size limit")
  const record = parseCanonicalJson(bytes, ReviewedAnswerSourceSaltSchema)
  return Object.freeze({
    salt: Uint8Array.from(Buffer.from(record.salt, "base64")),
    source_commitment: record.source_commitment,
  })
}

function reviewedCase<Disposition extends string, Reason extends string>(
  disposition: Disposition,
  reason_code: Reason,
) {
  return z
    .object({
      coordinate: CaseCoordinateSchema,
      disposition: z.literal(disposition),
      reason_code: z.literal(reason_code),
    })
    .strict()
    .readonly()
}

function buildUmeResult(
  assessment: ReviewedAnswerExchangeAssessment,
  sourceHash: string,
): ReviewedAnswerExchangeUme1Result {
  return ReviewedAnswerExchangeUme1ResultSchema.parse({
    schema: "evidence_result.v1",
    source: {
      format: "goppi.reviewed_answer_assessment",
      format_version: "v1",
      identity: { kind: "single_file", raw_hash: sourceHash },
    },
    processing: { state: "analyzed", reason: null, next_action: "none" },
    population: { unit: "case", planned_count: 1, observed_count: 1 },
    items: [
      {
        coordinate: { kind: "case", index: 0 },
        metric: { semantic_binding: "unbound", source_metric_index: 0 },
        applicability: "applicable",
        ...operatorAnswerUmeAvailability(assessment.case.disposition),
        origin: "source_claim",
        method: null,
        policy: null,
        permitted_effect: "descriptive",
      },
    ],
    verification: [],
  })
}

function assessmentJsonSchema(): Readonly<Record<string, unknown>> {
  const schema = normalizeGeneratedJsonSchema(z.toJSONSchema(AssessmentBaseSchema)) as Record<
    string,
    unknown
  > & {
    properties: Record<string, unknown> & {
      case?: Record<string, unknown> & { anyOf?: unknown; oneOf?: unknown }
    }
  }
  const caseSchema = schema.properties.case
  if (caseSchema?.anyOf !== undefined) {
    caseSchema.oneOf = caseSchema.anyOf
    delete caseSchema.anyOf
  }
  return { ...schema, allOf: [{ oneOf: TERMINAL_SUMMARIES.map(summaryJsonSchema) }] }
}

function manifestJsonSchema(): Readonly<Record<string, unknown>> {
  return normalizeGeneratedJsonSchema(
    z.toJSONSchema(ReviewedAnswerExchangeManifestSchema),
  ) as Readonly<Record<string, unknown>>
}

function normalizeGeneratedJsonSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeGeneratedJsonSchema)
  if (typeof value !== "object" || value === null) return value
  const input = value as Record<string, unknown> & { prefixItems?: unknown; pattern?: unknown }
  const output: Record<string, unknown> & { required?: unknown } = {}
  for (const [key, entry] of Object.entries(input)) {
    if (key === "items" && entry === false && Array.isArray(input.prefixItems)) continue
    if (key === "readOnly" && input.pattern !== "^sha256:[0-9a-f]{64}$") continue
    output[key] = normalizeGeneratedJsonSchema(entry)
  }
  if (Array.isArray(output.required)) output.required = [...output.required].sort()
  return output
}

const TERMINAL_SUMMARIES = Object.freeze([
  terminalSummary("complete", [2, 0, 0, 0], "verifier_binary_true", "binary_true"),
  terminalSummary("complete", [2, 0, 0, 0], "verifier_binary_false", "binary_false"),
  terminalSummary("complete", [2, 0, 0, 0], "verifier_unknown", "verifier_unknown"),
  terminalSummary("complete", [2, 0, 0, 0], "verifier_indeterminate", "verifier_indeterminate"),
  ...OperationalReasonSchema.options.map((reason) =>
    terminalSummary("partial_operational", [2, 0, 0, 0], "operational_failure", reason),
  ),
  terminalSummary(
    "blocked_controls",
    [1, 1, 0, 0],
    "not_started",
    "not_started_after_control_mismatch",
  ),
  terminalSummary(
    "blocked_controls",
    [0, 2, 0, 0],
    "not_started",
    "not_started_after_control_mismatch",
  ),
  terminalSummary(
    "partial_operational",
    [1, 0, 1, 0],
    "not_started",
    "not_started_after_operational_failure",
  ),
  terminalSummary(
    "partial_operational",
    [0, 1, 1, 0],
    "not_started",
    "not_started_after_operational_failure",
  ),
  terminalSummary(
    "partial_operational",
    [0, 0, 1, 1],
    "not_started",
    "not_started_after_operational_failure",
  ),
] as const)

function terminalSummary(
  terminal_status: string,
  controls: readonly [number, number, number, number],
  disposition: string,
  reason_code: string,
) {
  return { terminal_status, controls, disposition, reason_code } as const
}

function summaryJsonSchema(summary: (typeof TERMINAL_SUMMARIES)[number]) {
  const countKey =
    summary.disposition === "verifier_binary_true"
      ? "binary_true"
      : summary.disposition === "verifier_binary_false"
        ? "binary_false"
        : summary.disposition === "verifier_unknown"
          ? "unknown"
          : summary.disposition === "verifier_indeterminate"
            ? "indeterminate"
            : summary.disposition
  const counts = Object.fromEntries(
    [
      "binary_false",
      "binary_true",
      "indeterminate",
      "not_started",
      "operational_failure",
      "unknown",
    ].map((key) => [key, { const: key === countKey ? 1 : 0 }]),
  )
  return {
    type: "object",
    properties: {
      case: {
        type: "object",
        properties: {
          disposition: { const: summary.disposition },
          reason_code: { const: summary.reason_code },
        },
        required: ["disposition", "reason_code"],
      },
      controls: {
        type: "object",
        properties: {
          controls_matched: { const: summary.controls[0] },
          controls_mismatched: { const: summary.controls[1] },
          controls_operational: { const: summary.controls[2] },
          controls_unstarted: { const: summary.controls[3] },
        },
        required: [
          "controls_matched",
          "controls_mismatched",
          "controls_operational",
          "controls_unstarted",
        ],
      },
      counts: {
        type: "object",
        properties: counts,
        required: [
          "binary_false",
          "binary_true",
          "indeterminate",
          "not_started",
          "operational_failure",
          "unknown",
        ],
      },
      terminal_status: { const: summary.terminal_status },
    },
    required: ["case", "controls", "counts", "terminal_status"],
  }
}

function manifestDigest(payload: z.infer<typeof ManifestPayloadSchema>): string {
  return calculateLengthPrefixedSha256([MANIFEST_DIGEST_DOMAIN, canonicalJson(payload)])
}

function jsonBytes(value: unknown): Uint8Array {
  return Buffer.from(`${canonicalJson(value)}\n`, "utf8")
}

function parseCanonicalJson<Schema extends z.ZodType>(
  bytes: Uint8Array,
  schema: Schema,
): z.infer<Schema> {
  const text = exactUtf8(bytes)
  if (text === null) throw new TypeError("reviewed answer exchange JSON is not UTF-8")
  if (text.startsWith("\uFEFF"))
    throw new TypeError("reviewed answer exchange JSON is not canonical")
  const parsed: unknown = JSON.parse(text)
  const value = schema.parse(parsed)
  if (text !== `${canonicalJson(value)}\n`)
    throw new TypeError("reviewed answer exchange JSON is not canonical")
  return value
}

function artifact<Name extends ReviewedAnswerExchangeArtifactName>(
  name: Name,
  bytes: Uint8Array,
): Readonly<{ name: Name; bytes: Uint8Array }> {
  const stored = copyBytes(bytes, reviewedAnswerExchangeArtifactMaxBytes(name))
  return Object.freeze({
    name,
    get bytes() {
      return Uint8Array.from(stored)
    },
  })
}

function rawSha256(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`
}

function copyBytes(bytes: Uint8Array, maxBytes: number): Uint8Array {
  if (!(bytes instanceof Uint8Array)) throw new TypeError("artifact bytes must be Uint8Array")
  if (bytes.byteLength > maxBytes || bytes.byteLength === 0)
    throw new RangeError("reviewed answer exchange artifact size limit")
  return Uint8Array.from(bytes)
}
