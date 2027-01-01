import { createHash } from "node:crypto"

import { z } from "zod"

import {
  calculatePairedTrajectoryRosterDigest,
  calculatePairedTrajectoryUnitDigest,
  PAIRED_TRAJECTORY_CAPTURE_PROFILE,
  PAIRED_TRAJECTORY_LIMITS,
  PairedTrajectoryCaptureProfileSchema,
  type PairedTrajectoryResolvedUnit,
  PairedTrajectoryResolvedUnitSchema,
  PairedTrajectoryRowKeySchema,
  pairedTrajectoryCaptureProfileForRunner,
} from "../binding/paired-trajectory.js"
import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { SALTED_COMMITMENT_PROFILE } from "../content-addressing/salted-commitment.js"
import { DigestSchema } from "../contracts/common.js"
import { DevelopmentStageSchema } from "../contracts/stage.js"
import {
  checkPairedTextLimit,
  PAIRED_EXECUTION_SCHEMA_V2,
  PAIRED_EXECUTION_SCHEMA_V3,
  PAIRED_EXECUTION_SCHEMA_V4,
  PAIRED_MAX_ROWS,
  PairedAssignmentBindingSchema,
  type PairedExchangeBytes,
  type PairedRunExchangeExecution,
  type PairedRunExchangeExecutionV2,
  type PairedRunExchangeExecutionV3,
  type PairedRunExchangeExecutionV4,
  type PairedRunExchangeManifest,
  type PairedRunExchangeRow,
  type PairedRunExchangeRowV2,
  type PairedRunExchangeRowV3,
} from "./paired-run-exchange.js"

export const TRAJECTORY_DOCUMENT_SCHEMA = "goppi.paired_trajectory_exchange.document.v1" as const
export const TRAJECTORY_DOCUMENT_SCHEMA_V2 = "goppi.paired_trajectory_exchange.document.v2" as const
export const TRAJECTORY_MANIFEST_SCHEMA = "goppi.paired_trajectory_exchange.manifest.v1" as const
export const TRAJECTORY_FILES = ["trajectory.json", "schema.json", "manifest.json"] as const
export const TRAJECTORY_MAX_BYTES = 64 * 1024 * 1024
export const TRAJECTORY_SCHEMA_MAX_BYTES = 1024 * 1024
export const TRAJECTORY_MANIFEST_MAX_BYTES = 64 * 1024
const MANIFEST_DOMAIN = "goppi:paired-trajectory-exchange-manifest:v1"
const HISTORICAL_TRAJECTORY_SCHEMA_V1 = Object.freeze({
  bytes: 11_253,
  sha256: "56501dee20f0b2afc28066c6d8a2b8af04dbe31d62b46bd26107377be66cd8dd",
})

const CountSchema = z.number().int().min(0).max(PAIRED_MAX_ROWS)
export const TrajectoryAvailabilityCountsSchema = z
  .object({
    retained: CountSchema,
    not_retained: CountSchema,
    unsupported: CountSchema,
    interrupted: CountSchema,
    malformed: CountSchema,
    storage_failure: CountSchema,
    total: CountSchema,
  })
  .strict()
  .readonly()

const ProducerClaimsSchema = z
  .object({
    source_authentication_checked: z.literal(true),
    projection_binding_checked: z.literal(true),
    independent_provenance_established: z.literal(false),
  })
  .strict()
  .readonly()

export const PairedTrajectoryDocumentSchema = z
  .object({
    schema: z.literal(TRAJECTORY_DOCUMENT_SCHEMA),
    profile: PairedTrajectoryCaptureProfileSchema,
    paired_manifest_digest: DigestSchema,
    paired_manifest_sha256: DigestSchema,
    source: z
      .object({
        cycle_run_id: DigestSchema,
        plan_digest: DigestSchema,
        execution_identity_digest: DigestSchema,
      })
      .strict()
      .readonly(),
    units: z
      .array(PairedTrajectoryResolvedUnitSchema)
      .max(PAIRED_TRAJECTORY_LIMITS.maxPlannedUnits)
      .readonly(),
    closed_stages: z.array(DevelopmentStageSchema).max(3).readonly(),
    availability_counts: TrajectoryAvailabilityCountsSchema,
    redaction: z.literal("allowlisted_metadata_only"),
    call_relationships: z.literal("not_captured"),
    producer_claims: ProducerClaimsSchema,
  })
  .strict()
  .readonly()
export type PairedTrajectoryDocument = z.infer<typeof PairedTrajectoryDocumentSchema>

/** A v1 document whose case contexts carry the paired v2 export's assignment commitment. */
export const PairedTrajectoryDocumentV2Schema = PairedTrajectoryDocumentSchema.unwrap()
  .extend({
    schema: z.literal(TRAJECTORY_DOCUMENT_SCHEMA_V2),
    assignment_binding: PairedAssignmentBindingSchema,
  })
  .strict()
  .readonly()
export type PairedTrajectoryDocumentV2 = z.infer<typeof PairedTrajectoryDocumentV2Schema>
type AnyTrajectoryDocument = PairedTrajectoryDocument | PairedTrajectoryDocumentV2

const FileClaimSchema = z
  .object({
    path: z.enum(["trajectory.json", "schema.json"]),
    sha256: DigestSchema,
    bytes: z.number().int().nonnegative().max(TRAJECTORY_MAX_BYTES),
  })
  .strict()
  .readonly()
export const PairedTrajectoryManifestSchema = z
  .object({
    schema: z.literal(TRAJECTORY_MANIFEST_SCHEMA),
    status: z.literal("complete"),
    paired_manifest_digest: DigestSchema,
    paired_manifest_sha256: DigestSchema,
    files: z.tuple([FileClaimSchema, FileClaimSchema]).readonly(),
    content_digest: DigestSchema,
  })
  .strict()
  .readonly()
  .superRefine((manifest, context) => {
    const { content_digest, ...payload } = manifest
    if (
      manifest.files[0].path !== "trajectory.json" ||
      manifest.files[1].path !== "schema.json" ||
      content_digest !== trajectoryManifestDigest(payload)
    )
      context.addIssue({ code: "custom", message: "trajectory manifest mismatch" })
  })
export type PairedTrajectoryManifest = z.infer<typeof PairedTrajectoryManifestSchema>
export type TrajectoryBytes = Readonly<Record<(typeof TRAJECTORY_FILES)[number], Buffer>>
export type PairedClosure = Readonly<{
  rows: readonly PairedRunExchangeRow[]
  execution: PairedRunExchangeExecution
  manifest: PairedRunExchangeManifest
  bytes: PairedExchangeBytes
}>
/** v3 adds only the analysis plan, so it shares the v2 companion. */
export type PairedClosureV2 = Readonly<{
  rows: readonly (PairedRunExchangeRowV2 | PairedRunExchangeRowV3)[]
  execution:
    | PairedRunExchangeExecutionV2
    | PairedRunExchangeExecutionV3
    | PairedRunExchangeExecutionV4
  manifest: PairedRunExchangeManifest
  bytes: PairedExchangeBytes
}>
type AnyPairedClosure = PairedClosure | PairedClosureV2

function hasSaltedAssignment(paired: AnyPairedClosure): paired is PairedClosureV2 {
  return (
    paired.execution.schema === PAIRED_EXECUTION_SCHEMA_V2 ||
    paired.execution.schema === PAIRED_EXECUTION_SCHEMA_V3 ||
    paired.execution.schema === PAIRED_EXECUTION_SCHEMA_V4
  )
}

export function trajectoryManifestDigest(payload: unknown): string {
  return calculateLengthPrefixedSha256([MANIFEST_DOMAIN, canonicalJson(payload)])
}

export function trajectorySchemaBytes(): Buffer {
  return documentBytes({
    schema: "goppi.paired_trajectory_exchange.schema.v1",
    documents: {
      trajectory: z.toJSONSchema(PairedTrajectoryDocumentSchema),
      manifest: z.toJSONSchema(PairedTrajectoryManifestSchema),
    },
    limits: {
      ...PAIRED_TRAJECTORY_LIMITS,
      maxRows: PAIRED_MAX_ROWS,
      maxPortableBytes: TRAJECTORY_MAX_BYTES,
    },
    topology: { root: ["paired", "trajectory"], trajectory: TRAJECTORY_FILES },
  })
}

export function trajectorySchemaBytesV2(): Buffer {
  return documentBytes({
    schema: "goppi.paired_trajectory_exchange.schema.v2",
    documents: {
      trajectory: z.toJSONSchema(PairedTrajectoryDocumentV2Schema),
      manifest: z.toJSONSchema(PairedTrajectoryManifestSchema),
    },
    limits: {
      ...PAIRED_TRAJECTORY_LIMITS,
      maxRows: PAIRED_MAX_ROWS,
      maxPortableBytes: TRAJECTORY_MAX_BYTES,
    },
    topology: { root: ["paired", "trajectory"], trajectory: TRAJECTORY_FILES },
  })
}

function isSupportedTrajectorySchemaBytes(
  bytes: Buffer,
  document: PairedTrajectoryDocument,
): boolean {
  if (bytes.equals(trajectorySchemaBytes())) return true
  if (
    bytes.byteLength !== HISTORICAL_TRAJECTORY_SCHEMA_V1.bytes ||
    createHash("sha256").update(bytes).digest("hex") !== HISTORICAL_TRAJECTORY_SCHEMA_V1.sha256
  )
    return false
  return (
    document.profile === PAIRED_TRAJECTORY_CAPTURE_PROFILE &&
    document.units.every((unit) => unit.context?.runner_profile !== "pi_1_8_0")
  )
}

export function prepareTrajectoryExchange(
  paired: PairedClosure,
  units: readonly PairedTrajectoryResolvedUnit[],
) {
  const document = PairedTrajectoryDocumentSchema.parse({
    schema: TRAJECTORY_DOCUMENT_SCHEMA,
    ...documentFields(paired, units),
  })
  return closeTrajectoryExchange(document, trajectorySchemaBytes(), paired)
}

/**
 * The v2 companion of a paired v2 closure. Each case context replaces exactly the plain assignment
 * digest it was bound to with the paired export's commitment, so no plain copy remains.
 */
export function prepareTrajectoryExchangeV2(
  paired: PairedClosureV2,
  units: readonly PairedTrajectoryResolvedUnit[],
  plainAssignmentDigest: string,
) {
  const commitment = paired.execution.source.assignment_digest
  const committed = units.map((unit) => {
    if (unit.context === null) return unit
    if (unit.context.assignment_digest !== plainAssignmentDigest)
      throw new TypeError("PAIRED_TRAJECTORY_BINDING_INVALID")
    return PairedTrajectoryResolvedUnitSchema.parse({
      ...unit,
      context: { ...unit.context, assignment_digest: commitment },
    })
  })
  const document = PairedTrajectoryDocumentV2Schema.parse({
    schema: TRAJECTORY_DOCUMENT_SCHEMA_V2,
    ...documentFields(paired, committed),
    assignment_binding: { commitment_profile: SALTED_COMMITMENT_PROFILE },
  })
  return closeTrajectoryExchange(document, trajectorySchemaBytesV2(), paired)
}

function documentFields(paired: AnyPairedClosure, units: readonly PairedTrajectoryResolvedUnit[]) {
  return {
    profile: expectedCaptureProfile(paired),
    paired_manifest_digest: paired.manifest.content_digest,
    paired_manifest_sha256: sha256(paired.bytes["manifest.json"]),
    source: {
      cycle_run_id: paired.execution.source.cycle_run_id,
      plan_digest: paired.execution.source.plan_digest,
      execution_identity_digest: paired.execution.source.execution_identity_digest,
    },
    units,
    closed_stages: closedStages(paired),
    availability_counts: trajectoryAvailabilityCounts(units),
    redaction: "allowlisted_metadata_only",
    call_relationships: "not_captured",
    producer_claims: {
      source_authentication_checked: true,
      projection_binding_checked: true,
      independent_provenance_established: false,
    },
  } as const
}

function closeTrajectoryExchange<Document extends AnyTrajectoryDocument>(
  document: Document,
  schemaBytes: Buffer,
  paired: AnyPairedClosure,
) {
  const trajectoryBytes = documentBytes(document)
  const payload = {
    schema: TRAJECTORY_MANIFEST_SCHEMA,
    status: "complete" as const,
    paired_manifest_digest: document.paired_manifest_digest,
    paired_manifest_sha256: document.paired_manifest_sha256,
    files: [
      fileClaim("trajectory.json", trajectoryBytes),
      fileClaim("schema.json", schemaBytes),
    ] as const,
  }
  const manifest = PairedTrajectoryManifestSchema.parse({
    ...payload,
    content_digest: trajectoryManifestDigest(payload),
  })
  const bytes = {
    "trajectory.json": trajectoryBytes,
    "schema.json": schemaBytes,
    "manifest.json": documentBytes(manifest),
  }
  validateParsedTrajectoryExchange({ document, manifest, bytes }, paired)
  return { document, manifest, bytes, totalBytes: byteCount(bytes) }
}

export function validateTrajectoryExchange(
  input: Readonly<{
    document: AnyTrajectoryDocument
    manifest: PairedTrajectoryManifest
    bytes: TrajectoryBytes
  }>,
  paired: AnyPairedClosure,
): void {
  validateParsedTrajectoryExchange(
    {
      ...input,
      document:
        input.document.schema === TRAJECTORY_DOCUMENT_SCHEMA_V2
          ? PairedTrajectoryDocumentV2Schema.parse(input.document)
          : PairedTrajectoryDocumentSchema.parse(input.document),
      manifest: PairedTrajectoryManifestSchema.parse(input.manifest),
    },
    paired,
  )
}

/** Parses the companion that matches the selected paired format; another format is refused. */
export function parseTrajectoryDocument(
  value: unknown,
  paired: AnyPairedClosure,
): AnyTrajectoryDocument {
  return hasSaltedAssignment(paired)
    ? PairedTrajectoryDocumentV2Schema.parse(value)
    : PairedTrajectoryDocumentSchema.parse(value)
}

function validateParsedTrajectoryExchange(
  input: Readonly<{
    document: AnyTrajectoryDocument
    manifest: PairedTrajectoryManifest
    bytes: TrajectoryBytes
  }>,
  paired: AnyPairedClosure,
): void {
  const { document, manifest } = input
  if (paired.execution.schema === PAIRED_EXECUTION_SCHEMA_V4)
    checkPairedTextLimit(input.bytes["trajectory.json"])
  const v2 = document.schema === TRAJECTORY_DOCUMENT_SCHEMA_V2
  if (v2 !== hasSaltedAssignment(paired)) throw new TypeError("PAIRED_TRAJECTORY_FORMAT_MISMATCH")
  if (
    document.schema === TRAJECTORY_DOCUMENT_SCHEMA_V2
      ? !input.bytes["schema.json"].equals(trajectorySchemaBytesV2())
      : !isSupportedTrajectorySchemaBytes(input.bytes["schema.json"], document)
  )
    throw new TypeError("PAIRED_TRAJECTORY_SCHEMA_UNSUPPORTED")
  const expected = {
    "trajectory.json": documentBytes(document),
    "schema.json": input.bytes["schema.json"],
    "manifest.json": documentBytes(manifest),
  }
  for (const name of TRAJECTORY_FILES)
    if (!input.bytes[name].equals(expected[name]))
      throw new TypeError("PAIRED_TRAJECTORY_NONCANONICAL")
  if (
    byteCount(expected) > TRAJECTORY_MAX_BYTES ||
    expected["schema.json"].byteLength > TRAJECTORY_SCHEMA_MAX_BYTES ||
    expected["manifest.json"].byteLength > TRAJECTORY_MANIFEST_MAX_BYTES
  )
    throw new RangeError("PAIRED_TRAJECTORY_LIMIT_EXCEEDED")
  for (const [index, name] of ["trajectory.json", "schema.json"].entries()) {
    const field = name as "trajectory.json" | "schema.json"
    if (canonicalJson(manifest.files[index]) !== canonicalJson(fileClaim(field, expected[field])))
      throw new TypeError("PAIRED_TRAJECTORY_FILE_CLAIM_INVALID")
  }
  if (
    manifest.paired_manifest_digest !== document.paired_manifest_digest ||
    manifest.paired_manifest_sha256 !== document.paired_manifest_sha256
  )
    throw new TypeError("PAIRED_TRAJECTORY_MANIFEST_LINK_INVALID")
  validateTrajectoryBindings(document, paired)
}

export function trajectoryAvailabilityCounts(units: readonly PairedTrajectoryResolvedUnit[]) {
  const counts = {
    retained: 0,
    not_retained: 0,
    unsupported: 0,
    interrupted: 0,
    malformed: 0,
    storage_failure: 0,
    total: 0,
  }
  for (const unit of units) {
    counts[unit.source_availability] += unit.cases.length
    counts.total += unit.cases.length
  }
  return TrajectoryAvailabilityCountsSchema.parse(counts)
}

/** Portable checking proves consistency with selected paired bytes, not private source authenticity. */
function validateTrajectoryBindings(
  document: AnyTrajectoryDocument,
  paired: AnyPairedClosure,
): void {
  function fail(): never {
    throw new TypeError("PAIRED_TRAJECTORY_BINDING_INVALID")
  }
  const source = paired.execution.source
  const declaration = hasSaltedAssignment(paired)
    ? paired.execution.source.runner_declaration
    : undefined
  const expectedProfile = expectedCaptureProfile(paired)
  if (
    document.profile !== expectedProfile ||
    document.paired_manifest_digest !== paired.manifest.content_digest ||
    document.paired_manifest_sha256 !== sha256(paired.bytes["manifest.json"]) ||
    document.source.cycle_run_id !== source.cycle_run_id ||
    document.source.plan_digest !== source.plan_digest ||
    document.source.execution_identity_digest !== source.execution_identity_digest
  )
    fail()
  if (canonicalJson(document.closed_stages) !== canonicalJson(closedStages(paired))) fail()
  const rows = new Map(paired.rows.map((row) => [rowIdentity(row), row]))
  const seenRows = new Set<string>()
  const seenUnits = new Set<string>()
  for (const resolved of document.units) {
    const { unit, context, cases } = resolved
    if (context !== null && resolved.capture_profile !== expectedProfile) fail()
    const unitKey = calculatePairedTrajectoryUnitDigest(unit)
    if (seenUnits.has(unitKey)) fail()
    seenUnits.add(unitKey)
    const stage = paired.execution.stages.find((value) => value.stage === unit.stage)
    if (
      stage === undefined ||
      stage.execution_status !== "evaluated" ||
      unit.cycle_run_id !== source.cycle_run_id ||
      unit.stage_run_id !== stage.stage_run_id ||
      unit.stage_input_digest !== stage.stage_input_digest ||
      cases.length !== stage.planned_case_count ||
      resolved.roster_count !== cases.length ||
      resolved.roster_digest !==
        calculatePairedTrajectoryRosterDigest(cases.map((value) => value.row_key.case_id))
    )
      fail()
    if (
      context !== null &&
      (context.plan_digest !== source.plan_digest ||
        context.execution_identity_digest !== source.execution_identity_digest ||
        context.evalset_digest !== source.evalset_digest ||
        context.split_policy_digest !== source.split_policy_digest ||
        context.assignment_digest !== source.assignment_digest ||
        context.config_digest !== source.project_config_digest ||
        context.runner_profile !== source.runner.profile ||
        context.runner_base_identity_digest !== source.runner.profile_identity_digest ||
        context.baseline_snapshot_digest !== source.baseline_snapshot_digest ||
        context.candidate_snapshot_digest !== source.candidate_snapshot_digest ||
        context.verifier_profile_identity_digest !== source.verifier.profile_identity_digest ||
        context.declared_repeats !== stage.authenticated_repeat_count ||
        context.roster_count !== resolved.roster_count ||
        context.roster_digest !== resolved.roster_digest ||
        (declaration !== undefined &&
          (context.runner_model !== declaration.model ||
            context.runner_profile !== declaration.profile)))
    )
      fail()
    let spanCount = 0
    const spans = new Set<string>()
    for (const entry of cases) {
      const key = canonicalJson(entry.row_key)
      const row = rows.get(key)
      if (row === undefined || seenRows.has(key)) fail()
      seenRows.add(key)
      if (
        entry.row_key.cycle_run_id !== unit.cycle_run_id ||
        entry.row_key.stage !== unit.stage ||
        entry.row_key.stage_run_id !== unit.stage_run_id ||
        entry.row_key.repeat_run_id !== unit.repeat_run_id ||
        entry.row_key.repeat_index !== unit.repeat_index ||
        entry.row_key.arm !== unit.arm ||
        entry.evidence_digest !== resolved.bundle_digest ||
        entry.evidence_digest !== row.evidence_digest ||
        entry.trace_digest !== row.trace_digest ||
        canonicalJson(entry.verifier) !== canonicalJson(row.verifier)
      )
        fail()
      const retained = resolved.source_availability === "retained"
      if (retained) {
        if (
          entry.verifier_observation === null ||
          entry.verifier_observation.case_id !== entry.row_key.case_id ||
          entry.spans.length === 0
        )
          fail()
      } else if (entry.spans.length !== 0 || entry.verifier_observation !== null) fail()
      for (const span of entry.spans) {
        if (spans.has(span.span_id)) fail()
        spans.add(span.span_id)
        spanCount += 1
        if (spanCount > PAIRED_TRAJECTORY_LIMITS.maxSpansPerUnit) fail()
      }
    }
  }
  if (
    seenRows.size !== rows.size ||
    canonicalJson(document.availability_counts) !==
      canonicalJson(trajectoryAvailabilityCounts(document.units))
  )
    fail()
}

function expectedCaptureProfile(paired: AnyPairedClosure) {
  const profile = paired.execution.source.runner.profile
  return profile === "pi_1_3_0" || profile === "pi_1_8_0"
    ? pairedTrajectoryCaptureProfileForRunner(profile)
    : PAIRED_TRAJECTORY_CAPTURE_PROFILE
}
function closedStages(paired: AnyPairedClosure) {
  return paired.execution.stages
    .filter((stage) => stage.execution_status === "closed")
    .map((stage) => stage.stage)
}
function rowIdentity(
  row: PairedRunExchangeRow | PairedRunExchangeRowV2 | PairedRunExchangeRowV3,
): string {
  return canonicalJson(PairedTrajectoryRowKeySchema.unwrap().strip().parse(row))
}
function fileClaim(path: "trajectory.json" | "schema.json", bytes: Buffer) {
  return { path, sha256: sha256(bytes), bytes: bytes.byteLength }
}
export function trajectoryFileMaxBytes(name: (typeof TRAJECTORY_FILES)[number]): number {
  return name === "schema.json"
    ? TRAJECTORY_SCHEMA_MAX_BYTES
    : name === "manifest.json"
      ? TRAJECTORY_MANIFEST_MAX_BYTES
      : TRAJECTORY_MAX_BYTES
}
function sha256(bytes: Buffer): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`
}
function documentBytes(value: unknown): Buffer {
  return Buffer.from(`${canonicalJson(value)}\n`, "utf8")
}
function byteCount(bytes: Readonly<Record<string, Buffer>>): number {
  return Object.values(bytes).reduce((sum, value) => sum + value.byteLength, 0)
}
