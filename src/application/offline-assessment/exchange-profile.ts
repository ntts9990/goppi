import { createHash } from "node:crypto"
import { TextDecoder } from "node:util"

import { z } from "zod"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../../contracts/common.js"
import {
  OFFLINE_ASSESSMENT_LIMITS,
  OfflineAssessmentControlCountsSchema,
  OfflineAssessmentDispositionSchema,
  OfflineAssessmentIdSchema,
  OfflineAssessmentProducerClaimSchema,
  OfflineAssessmentPublicViewSchema,
  OfflineAssessmentReasonCodeSchema,
  OfflineAssessmentTerminalStatusSchema,
  validOfflineAssessmentPublicReason,
  validOfflineAssessmentTerminalSummary,
} from "./contracts.js"

export const OPERATOR_ANSWER_EXCHANGE_FORMAT_SCOPE = "terminal_operator_answer_assessment" as const
export const OPERATOR_ANSWER_EXCHANGE_ASSESSMENT_SCHEMA =
  "goppi.operator_answer_exchange_assessment.v1" as const
export const OPERATOR_ANSWER_EXCHANGE_SCHEMAS_SCHEMA =
  "goppi.operator_answer_exchange_schemas.v1" as const
export const OPERATOR_ANSWER_EXCHANGE_MANIFEST_SCHEMA =
  "goppi.operator_answer_exchange_manifest.v1" as const

const MANIFEST_DIGEST_DOMAIN = "goppi:operator-answer-exchange-manifest:v1"
const PINNED_UME1_SHA256 =
  "sha256:871b3967641728aae20974368e382fb1b571b1432b873e704ad1aae52e645245" as const
const MEMBER_PATHS = [
  "assessment.json",
  "evidence-result.json",
  "schema.json",
  "ume1-schema.json",
] as const
export const OPERATOR_ANSWER_EXCHANGE_ARTIFACT_NAMES = Object.freeze([
  ...MEMBER_PATHS,
  "manifest.json",
] as const)
export const OPERATOR_ANSWER_EXCHANGE_UME1_SCHEMA_BYTES = 13_042
const MANIFEST_MAX_BYTES = 64 * 1024
export const OPERATOR_ANSWER_EXCHANGE_MAX_TOTAL_BYTES =
  OFFLINE_ASSESSMENT_LIMITS.maxArtifactBytes * MEMBER_PATHS.length + MANIFEST_MAX_BYTES
const NOTICE_TEXT =
  "eosa / Copyright (C) 2026 ntts9990 (https://github.com/ntts9990) / The eosa app and eosa-core are licensed under the Apache License, Version 2.0. See LICENSE and LICENSING.md for the terms and file-specific scope."

const CaseIdSchema = z.string().min(1)
const CaseCountSchema = z.number().int().nonnegative().max(OFFLINE_ASSESSMENT_LIMITS.maxCases)

const ExchangeCaseSchema = z
  .object({
    case_id: CaseIdSchema,
    disposition: OfflineAssessmentDispositionSchema,
    reason_code: OfflineAssessmentReasonCodeSchema,
  })
  .strict()
  .readonly()
  .refine(
    ({ disposition, reason_code }) => validOfflineAssessmentPublicReason(disposition, reason_code),
    "case disposition and reason mismatch",
  )

const ExchangeCountsSchema = z
  .object({
    count_scope: z.literal("terminal_complete"),
    cases_planned: CaseCountSchema,
    submissions_provided: CaseCountSchema,
    cases_not_provided: CaseCountSchema,
    binary_true: CaseCountSchema,
    binary_false: CaseCountSchema,
    unknown: CaseCountSchema,
    indeterminate: CaseCountSchema,
    operational_failure: CaseCountSchema,
    not_started: CaseCountSchema,
  })
  .strict()
  .readonly()

export const OperatorAnswerExchangeAssessmentSchema = z
  .object({
    schema: z.literal(OPERATOR_ANSWER_EXCHANGE_ASSESSMENT_SCHEMA),
    assessment_id: OfflineAssessmentIdSchema,
    approved_draft_digest: DigestSchema,
    terminal_status: OfflineAssessmentTerminalStatusSchema,
    producer_claim: OfflineAssessmentProducerClaimSchema,
    controls: OfflineAssessmentControlCountsSchema,
    counts: ExchangeCountsSchema,
    cases: z.array(ExchangeCaseSchema).min(1).max(OFFLINE_ASSESSMENT_LIMITS.maxCases).readonly(),
    producer_execution_authenticated: z.literal(false),
    control_expectations_authenticated: z.literal(false),
    verifier_external_network_or_model_contact: z.literal("not_observed"),
    goppi_model_or_provider_port_called: z.literal(false),
    provider_cost_measured: z.literal(false),
    runtime_performance_measured: z.literal(false),
    paired_effect_available: z.literal(false),
    confirmation_case_access: z.literal(false),
    human_review: z.literal("required"),
    merge_authorized: z.literal(false),
    revert_authorized: z.literal(false),
  })
  .strict()
  .readonly()
  .superRefine(validateAssessmentConsistency)
export type OperatorAnswerExchangeAssessment = z.infer<
  typeof OperatorAnswerExchangeAssessmentSchema
>

const UmeObservedItemSchema = umeItemBase().extend({
  availability: z.literal("observed"),
  value: z.boolean(),
  reason: z.null(),
  next_action: z.literal("none"),
})
const UmeMissingItemSchema = umeItemBase().extend({
  availability: z.literal("missing"),
  value: z.null(),
  reason: z.literal("SOURCE_MISSING"),
  next_action: z.literal("inspect_source"),
})
const UmeErrorItemSchema = umeItemBase().extend({
  availability: z.literal("error"),
  value: z.null(),
  reason: z.literal("SOURCE_ERROR"),
  next_action: z.literal("inspect_source"),
})
const UmeAbstainedItemSchema = umeItemBase().extend({
  availability: z.literal("abstained"),
  value: z.null(),
  reason: z.literal("SOURCE_ABSTAINED"),
  next_action: z.literal("inspect_source"),
})
const UmeItemSchema = z.discriminatedUnion("availability", [
  UmeObservedItemSchema,
  UmeMissingItemSchema,
  UmeErrorItemSchema,
  UmeAbstainedItemSchema,
])

export const OperatorAnswerExchangeUme1ResultSchema = z
  .object({
    schema: z.literal("evidence_result.v1"),
    source: z
      .object({
        format: z.literal("goppi.operator_answer_assessment"),
        format_version: z.literal("v1"),
        identity: z
          .object({ kind: z.literal("single_file"), raw_hash: DigestSchema })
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
        observed_count: CaseCountSchema,
        planned_count: CaseCountSchema,
      })
      .strict()
      .readonly(),
    items: z.array(UmeItemSchema).max(OFFLINE_ASSESSMENT_LIMITS.maxCases).readonly(),
    verification: z.tuple([]),
  })
  .strict()
  .readonly()
  .superRefine((result, context) => {
    if (
      result.population.observed_count !== result.items.length ||
      result.population.planned_count !== result.items.length
    )
      context.addIssue({ code: "custom", path: ["population"], message: "population mismatch" })
    result.items.forEach((item, index) => {
      if (item.coordinate.index !== index)
        context.addIssue({
          code: "custom",
          path: ["items", index, "coordinate", "index"],
          message: "coordinate order mismatch",
        })
    })
  })
export type OperatorAnswerExchangeUme1Result = z.infer<
  typeof OperatorAnswerExchangeUme1ResultSchema
>

const ManifestFileSchema = <Role extends string, Path extends string>(role: Role, path: Path) =>
  z
    .object({
      role: z.literal(role),
      path: z.literal(path),
      bytes: z.number().int().positive(),
      sha256: DigestSchema,
    })
    .strict()
    .readonly()

const ManifestPayloadSchema = z
  .object({
    schema: z.literal(OPERATOR_ANSWER_EXCHANGE_MANIFEST_SCHEMA),
    format_scope: z.literal(OPERATOR_ANSWER_EXCHANGE_FORMAT_SCOPE),
    status: z.literal("complete"),
    files: z
      .tuple([
        ManifestFileSchema("assessment", "assessment.json"),
        ManifestFileSchema("evidence_result", "evidence-result.json"),
        ManifestFileSchema("profile_schema", "schema.json"),
        ManifestFileSchema("ume1_schema", "ume1-schema.json"),
      ])
      .readonly(),
    source_authentication_independently_reverified: z.literal(false),
    independent_provenance_established: z.literal(false),
  })
  .strict()
  .readonly()

export const OperatorAnswerExchangeManifestSchema = ManifestPayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema })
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
export type OperatorAnswerExchangeManifest = z.infer<typeof OperatorAnswerExchangeManifestSchema>

const JsonSchemaObjectSchema = z.record(z.string(), z.unknown()).readonly()
export const OperatorAnswerUme1AttributionSchema = z
  .object({
    project: z.literal("eosa"),
    url: z.literal("https://github.com/ntts9990/eosa"),
    commit: z.literal("36f6ace6d9cf2c2a278feb0cf56b26fb42c90b6a"),
    path: z.literal("contracts/evidence_result.v1.schema.json"),
    sha256: z.literal(PINNED_UME1_SHA256),
    license: z.literal("Apache-2.0"),
    notice_text: z.literal(NOTICE_TEXT),
  })
  .strict()
  .readonly()
/** The pinned UME-1 schema's source and notice, carried by every exchange that ships it. */
export const OPERATOR_ANSWER_UME1_ATTRIBUTION = Object.freeze({
  project: "eosa",
  url: "https://github.com/ntts9990/eosa",
  commit: "36f6ace6d9cf2c2a278feb0cf56b26fb42c90b6a",
  path: "contracts/evidence_result.v1.schema.json",
  sha256: PINNED_UME1_SHA256,
  license: "Apache-2.0",
  notice_text: NOTICE_TEXT,
} as const)

export const OperatorAnswerExchangeSchemaBundleSchema = z
  .object({
    schema: z.literal(OPERATOR_ANSWER_EXCHANGE_SCHEMAS_SCHEMA),
    format_scope: z.literal(OPERATOR_ANSWER_EXCHANGE_FORMAT_SCOPE),
    members: z
      .tuple([
        z.literal("assessment.json"),
        z.literal("evidence-result.json"),
        z.literal("schema.json"),
        z.literal("ume1-schema.json"),
      ])
      .readonly(),
    assessment: JsonSchemaObjectSchema,
    manifest: JsonSchemaObjectSchema,
    ume1: OperatorAnswerUme1AttributionSchema,
  })
  .strict()
  .readonly()
  .superRefine((bundle, context) => {
    if (canonicalJson(bundle.assessment) !== canonicalJson(assessmentJsonSchema()))
      context.addIssue({
        code: "custom",
        path: ["assessment"],
        message: "assessment schema mismatch",
      })
    if (canonicalJson(bundle.manifest) !== canonicalJson(manifestJsonSchema()))
      context.addIssue({
        code: "custom",
        path: ["manifest"],
        message: "manifest schema mismatch",
      })
  })
export type OperatorAnswerExchangeSchemaBundle = z.infer<
  typeof OperatorAnswerExchangeSchemaBundleSchema
>

export const OperatorAnswerExchangeSnapshotSchema = z
  .object({
    public_view: OfflineAssessmentPublicViewSchema,
    approved_draft_digest: DigestSchema,
    approved_subject_ids: z
      .array(CaseIdSchema)
      .min(1)
      .max(OFFLINE_ASSESSMENT_LIMITS.maxCases)
      .readonly()
      .refine((ids) => new Set(ids).size === ids.length, "duplicate approved subject id"),
  })
  .strict()
  .readonly()
  .superRefine((snapshot, context) => {
    const view = snapshot.public_view
    if (view.view_state !== "terminal" || view.terminal_status === null)
      context.addIssue({ code: "custom", path: ["public_view"], message: "terminal view required" })
    if (
      snapshot.approved_subject_ids.length !== view.cases.length ||
      snapshot.approved_subject_ids.some((id, index) => id !== view.cases[index]?.case_id)
    )
      context.addIssue({
        code: "custom",
        path: ["approved_subject_ids"],
        message: "approved subject order mismatch",
      })
  })
export type OperatorAnswerExchangeSnapshot = z.infer<typeof OperatorAnswerExchangeSnapshotSchema>

export type OperatorAnswerExchangeArtifactName =
  (typeof OPERATOR_ANSWER_EXCHANGE_ARTIFACT_NAMES)[number]
export type OperatorAnswerExchangeArtifact = Readonly<{
  name: OperatorAnswerExchangeArtifactName
  bytes: Uint8Array
}>
export type OperatorAnswerExchangeArtifacts = readonly [
  OperatorAnswerExchangeArtifact,
  OperatorAnswerExchangeArtifact,
  OperatorAnswerExchangeArtifact,
  OperatorAnswerExchangeArtifact,
  OperatorAnswerExchangeArtifact,
]
export type ValidatedOperatorAnswerExchangeClosure = Readonly<{
  assessment: OperatorAnswerExchangeAssessment
  evidence_result: OperatorAnswerExchangeUme1Result
  schema_bundle: OperatorAnswerExchangeSchemaBundle
  manifest: OperatorAnswerExchangeManifest
}>

export function buildOperatorAnswerExchangeArtifacts(
  input: unknown,
  pinnedUme1SchemaBytes: Uint8Array,
): OperatorAnswerExchangeArtifacts {
  const snapshot = OperatorAnswerExchangeSnapshotSchema.parse(input)
  const pinnedBytes = copyBytes(
    pinnedUme1SchemaBytes,
    operatorAnswerExchangeArtifactMaxBytes("ume1-schema.json"),
  )
  assertPinnedOperatorAnswerUme1Schema(pinnedBytes)

  const view = snapshot.public_view
  const assessment = OperatorAnswerExchangeAssessmentSchema.parse({
    schema: OPERATOR_ANSWER_EXCHANGE_ASSESSMENT_SCHEMA,
    assessment_id: view.assessment_id,
    approved_draft_digest: snapshot.approved_draft_digest,
    terminal_status: view.terminal_status,
    producer_claim: view.producer_claim,
    controls: view.controls,
    counts: view.counts,
    cases: view.cases.map(({ case_id, disposition, reason_code }) => ({
      case_id,
      disposition,
      reason_code,
    })),
    producer_execution_authenticated: view.producer_execution_authenticated,
    control_expectations_authenticated: view.control_expectations_authenticated,
    verifier_external_network_or_model_contact: view.verifier_external_network_or_model_contact,
    goppi_model_or_provider_port_called: view.goppi_model_or_provider_port_called,
    provider_cost_measured: view.provider_cost_measured,
    runtime_performance_measured: view.runtime_performance_measured,
    paired_effect_available: view.paired_effect_available,
    confirmation_case_access: view.confirmation_case_access,
    human_review: view.human_review,
    merge_authorized: view.merge_authorized,
    revert_authorized: view.revert_authorized,
  })
  const assessmentBytes = jsonBytes(assessment)
  const evidenceResult = buildUmeResult(assessment, rawSha256(assessmentBytes))
  const schemaBundle = OperatorAnswerExchangeSchemaBundleSchema.parse({
    schema: OPERATOR_ANSWER_EXCHANGE_SCHEMAS_SCHEMA,
    format_scope: OPERATOR_ANSWER_EXCHANGE_FORMAT_SCOPE,
    members: MEMBER_PATHS,
    assessment: assessmentJsonSchema(),
    manifest: manifestJsonSchema(),
    ume1: OPERATOR_ANSWER_UME1_ATTRIBUTION,
  })
  const members = [
    artifact("assessment.json", assessmentBytes),
    artifact("evidence-result.json", jsonBytes(evidenceResult)),
    artifact("schema.json", jsonBytes(schemaBundle)),
    artifact("ume1-schema.json", pinnedBytes),
  ] as const
  const manifestPayload = ManifestPayloadSchema.parse({
    schema: OPERATOR_ANSWER_EXCHANGE_MANIFEST_SCHEMA,
    format_scope: OPERATOR_ANSWER_EXCHANGE_FORMAT_SCOPE,
    status: "complete",
    files: members.map((member, index) => ({
      role: ["assessment", "evidence_result", "profile_schema", "ume1_schema"][index],
      path: member.name,
      bytes: member.bytes.byteLength,
      sha256: rawSha256(member.bytes),
    })),
    source_authentication_independently_reverified: false,
    independent_provenance_established: false,
  })
  const manifest = OperatorAnswerExchangeManifestSchema.parse({
    ...manifestPayload,
    content_digest: manifestDigest(manifestPayload),
  })
  const artifacts: OperatorAnswerExchangeArtifacts = Object.freeze([
    ...members,
    artifact("manifest.json", jsonBytes(manifest)),
  ])
  validateOperatorAnswerExchangeClosure(artifacts)
  return artifacts
}

export function validateOperatorAnswerExchangeClosure(
  artifacts: readonly OperatorAnswerExchangeArtifact[],
): ValidatedOperatorAnswerExchangeClosure {
  if (
    artifacts.length !== OPERATOR_ANSWER_EXCHANGE_ARTIFACT_NAMES.length ||
    artifacts.some((entry, index) => entry.name !== OPERATOR_ANSWER_EXCHANGE_ARTIFACT_NAMES[index])
  )
    throw new TypeError("operator answer exchange artifact order mismatch")
  const stableArtifacts = artifacts.map((entry) => ({
    name: entry.name,
    bytes: copyBytes(entry.bytes, operatorAnswerExchangeArtifactMaxBytes(entry.name)),
  }))
  const [
    assessmentArtifact,
    evidenceArtifact,
    schemaArtifact,
    umeSchemaArtifact,
    manifestArtifact,
  ] = stableArtifacts
  if (
    assessmentArtifact === undefined ||
    evidenceArtifact === undefined ||
    schemaArtifact === undefined ||
    umeSchemaArtifact === undefined ||
    manifestArtifact === undefined
  )
    throw new TypeError("operator answer exchange is incomplete")

  const assessment = parseCanonicalJson(
    assessmentArtifact.bytes,
    OperatorAnswerExchangeAssessmentSchema,
  )
  const evidenceResult = parseCanonicalJson(
    evidenceArtifact.bytes,
    OperatorAnswerExchangeUme1ResultSchema,
  )
  const schemaBundle = parseCanonicalJson(
    schemaArtifact.bytes,
    OperatorAnswerExchangeSchemaBundleSchema,
  )
  assertPinnedOperatorAnswerUme1Schema(umeSchemaArtifact.bytes)
  const manifest = parseCanonicalJson(manifestArtifact.bytes, OperatorAnswerExchangeManifestSchema)

  const members = stableArtifacts.slice(0, MEMBER_PATHS.length)
  manifest.files.forEach((file, index) => {
    const member = members[index]
    if (
      member === undefined ||
      file.path !== member.name ||
      file.bytes !== member.bytes.byteLength ||
      file.sha256 !== rawSha256(member.bytes)
    )
      throw new TypeError(`operator answer exchange member mismatch: ${file.path}`)
  })
  if (evidenceResult.source.identity.raw_hash !== rawSha256(assessmentArtifact.bytes))
    throw new TypeError("operator answer exchange source binding mismatch")
  if (schemaBundle.ume1.sha256 !== rawSha256(umeSchemaArtifact.bytes))
    throw new TypeError("operator answer exchange UME-1 pin mismatch")

  const expectedResult = buildUmeResult(assessment, rawSha256(assessmentArtifact.bytes))
  if (canonicalJson(evidenceResult) !== canonicalJson(expectedResult))
    throw new TypeError("operator answer exchange UME-1 mapping mismatch")

  return Object.freeze({
    assessment,
    evidence_result: evidenceResult,
    schema_bundle: schemaBundle,
    manifest,
  })
}

function umeItemBase() {
  return z
    .object({
      coordinate: z
        .object({ kind: z.literal("case"), index: CaseCountSchema })
        .strict()
        .readonly(),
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
}

function validateAssessmentConsistency(
  assessment: Readonly<{
    terminal_status: z.infer<typeof OfflineAssessmentTerminalStatusSchema>
    controls: z.infer<typeof OfflineAssessmentControlCountsSchema>
    counts: z.infer<typeof ExchangeCountsSchema>
    cases: readonly z.infer<typeof ExchangeCaseSchema>[]
  }>,
  context: z.RefinementCtx,
): void {
  if (!validOfflineAssessmentTerminalSummary(assessment))
    context.addIssue({
      code: "custom",
      message: "terminal assessment summary mismatch",
    })
}

function buildUmeResult(
  assessment: OperatorAnswerExchangeAssessment,
  sourceHash: string,
): OperatorAnswerExchangeUme1Result {
  return OperatorAnswerExchangeUme1ResultSchema.parse({
    schema: "evidence_result.v1",
    source: {
      format: "goppi.operator_answer_assessment",
      format_version: "v1",
      identity: { kind: "single_file", raw_hash: sourceHash },
    },
    processing: { state: "analyzed", reason: null, next_action: "none" },
    population: {
      unit: "case",
      observed_count: assessment.cases.length,
      planned_count: assessment.cases.length,
    },
    items: assessment.cases.map((item, index) => ({
      coordinate: { kind: "case", index },
      metric: { semantic_binding: "unbound", source_metric_index: 0 },
      applicability: "applicable",
      ...operatorAnswerUmeAvailability(item.disposition),
      origin: "source_claim",
      method: null,
      policy: null,
      permitted_effect: "descriptive",
    })),
    verification: [],
  })
}

export function operatorAnswerUmeAvailability(
  disposition: z.infer<typeof OfflineAssessmentDispositionSchema>,
) {
  switch (disposition) {
    case "verifier_binary_true":
      return {
        availability: "observed" as const,
        value: true,
        reason: null,
        next_action: "none" as const,
      }
    case "verifier_binary_false":
      return {
        availability: "observed" as const,
        value: false,
        reason: null,
        next_action: "none" as const,
      }
    case "verifier_unknown":
    case "verifier_indeterminate":
      return {
        availability: "abstained" as const,
        value: null,
        reason: "SOURCE_ABSTAINED" as const,
        next_action: "inspect_source" as const,
      }
    case "operational_failure":
      return {
        availability: "error" as const,
        value: null,
        reason: "SOURCE_ERROR" as const,
        next_action: "inspect_source" as const,
      }
    case "not_provided":
    case "not_started":
      return {
        availability: "missing" as const,
        value: null,
        reason: "SOURCE_MISSING" as const,
        next_action: "inspect_source" as const,
      }
  }
}

function manifestDigest(payload: z.infer<typeof ManifestPayloadSchema>): string {
  return calculateLengthPrefixedSha256([MANIFEST_DIGEST_DOMAIN, canonicalJson(payload)])
}

function assessmentJsonSchema(): Readonly<Record<string, unknown>> {
  return z.toJSONSchema(OperatorAnswerExchangeAssessmentSchema) as Readonly<Record<string, unknown>>
}

function manifestJsonSchema(): Readonly<Record<string, unknown>> {
  return z.toJSONSchema(OperatorAnswerExchangeManifestSchema) as Readonly<Record<string, unknown>>
}

function jsonBytes(value: unknown): Uint8Array {
  return Buffer.from(`${canonicalJson(value)}\n`, "utf8")
}

function parseCanonicalJson<Schema extends z.ZodType>(
  bytes: Uint8Array,
  schema: Schema,
): z.infer<Schema> {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  const parsed: unknown = JSON.parse(text)
  const value = schema.parse(parsed)
  if (text !== `${canonicalJson(value)}\n`)
    throw new TypeError("operator answer exchange JSON is not canonical")
  return value
}

function artifact<Name extends OperatorAnswerExchangeArtifactName>(
  name: Name,
  bytes: Uint8Array,
): Readonly<{ name: Name; bytes: Uint8Array }> {
  const stored = copyBytes(bytes, operatorAnswerExchangeArtifactMaxBytes(name))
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

export function operatorAnswerExchangeArtifactMaxBytes(
  name: OperatorAnswerExchangeArtifactName,
): number {
  // The pinned schema's exact length is a content check, not a read bound: a schema of another
  // length is a different pin and is refused as an invalid exchange, not as oversized input.
  if (name === "manifest.json") return MANIFEST_MAX_BYTES
  return OFFLINE_ASSESSMENT_LIMITS.maxArtifactBytes
}

function copyBytes(bytes: Uint8Array, maxBytes: number): Uint8Array {
  if (!(bytes instanceof Uint8Array)) throw new TypeError("artifact bytes must be Uint8Array")
  if (bytes.byteLength > maxBytes || bytes.byteLength === 0)
    throw new RangeError("operator answer exchange artifact size limit")
  return Uint8Array.from(bytes)
}

export function assertPinnedOperatorAnswerUme1Schema(bytes: Uint8Array): void {
  if (bytes.byteLength !== OPERATOR_ANSWER_EXCHANGE_UME1_SCHEMA_BYTES)
    throw new RangeError("pinned UME-1 schema byte length mismatch")
  if (rawSha256(bytes) !== PINNED_UME1_SHA256)
    throw new TypeError("pinned UME-1 schema digest mismatch")
  const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("$id" in parsed) ||
    parsed.$id !== "urn:eosa:contract:evidence_result.v1"
  )
    throw new TypeError("pinned UME-1 schema identity mismatch")
}
