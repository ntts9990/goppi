import { z } from "zod"

import { canonicalJson } from "../../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../../content-addressing/length-prefixed-sha256.js"
import { SALTED_COMMITMENT_PROFILE } from "../../../content-addressing/salted-commitment.js"
import { Base64Salt32Schema, DigestSchema } from "../../../contracts/common.js"
import {
  ExternalImportAliasSchema,
  ExternalRunSpecSchema,
} from "../../../contracts/external-run.js"
import { GateClaimPolicySchema } from "../../../evidence/gate-claim-policy.js"
import { CommonPairedPolicySchema } from "../../../measurement/common-paired.js"
import { StageEvidenceSchema } from "./staged.js"

export const EXTERNAL_STAGED_SCOPE = "external_declared_staged_run" as const
export const EXTERNAL_STAGED_FILES = ["stages.json", "schema.json", "manifest.json"] as const
export const EXTERNAL_STAGED_SALT_FILE = "assignment-salt.json" as const
export const EXTERNAL_STAGED_MAX_BYTES = 16 * 1024 * 1024

const stage = z.enum(["same_batch", "held_in", "held_out"])
const origin = z.enum([
  "external_judgment_transcribed",
  "goppi_verifier_recomputed",
  "not_evaluated",
])
const result = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("observed"),
      value_kind: z.literal("binary"),
      value: z.union([z.literal(0), z.literal(1)]),
    })
    .strict(),
  z.object({ status: z.literal("missing"), reason: z.enum(["unknown", "verifier"]) }).strict(),
])
export const ExternalStagedRowSchema = z
  .object({
    schema: z.literal("goppi.external_staged_exchange.row.v1"),
    stage,
    slot_key: z.string().min(1),
    case_id: z.string().min(1),
    arm: z.enum(["baseline", "candidate"]),
    repeat_index: z.number().int().min(0).max(9),
    primary_inference: z.boolean(),
    planned: z.literal(true),
    reserved: z.boolean(),
    reservation_count: z.number().int().nonnegative().max(4),
    max_infra_retries: z.number().int().min(0).max(3),
    terminal_state: z.enum([
      "not_started",
      "abandoned",
      "abandoned_retry_limit",
      "graded_observed",
      "graded_missing",
    ]),
    attachment_digest: DigestSchema.nullable(),
    attachment_sequence: z.number().int().positive().nullable(),
    grade_digest: DigestSchema.nullable(),
    grade_sequence: z.number().int().positive().nullable(),
    grade_status: z.enum(["observed", "missing"]).nullable(),
    grade_value: z.union([z.literal(0), z.literal(1)]).nullable(),
    grade_reason: z.literal("verifier").nullable(),
    invariant_value: z.string().nullable(),
    outcome_origin: origin,
    result,
    trajectory_availability: z.literal("unsupported"),
  })
  .strict()

export const ExternalStagedGateSchema = z
  .object({
    stage,
    evidence_digest: DigestSchema,
    classification: z.enum(["screened", "indeterminate", "rejected"]),
    reason_codes: z.array(z.string().min(1)).min(1).max(10),
    next_stage: stage.nullable(),
    not_run_reason: z.enum(["earlier_stage_indeterminate", "earlier_stage_rejected"]).nullable(),
    execution_observed_by_goppi: z.literal(false),
    confirmed: z.literal(false),
  })
  .strict()

export const ExternalStagedStageSchema = z
  .object({
    stage,
    split: z.enum(["explore", "confirm"]),
    execution_status: z.enum(["evaluated", "not_run"]),
    case_ids: z.array(z.string().min(1)).min(1).max(40),
    repeats: z.number().int().min(1).max(10),
    stage_plan_digest: DigestSchema,
    verifier_profile: z.enum(["operator_json_stdio_v1", "goppi_exact_match_v1"]),
    max_infra_retries: z.number().int().min(0).max(3),
    invariant_expected: z.string(),
    invariant_mismatch: z.enum(["record", "exclude"]),
    statistics_policy: CommonPairedPolicySchema,
    minimum_meaningful_improvement: z.number().finite().gt(0).lt(1),
    planned_slots: z.number().int().positive().max(80),
    rows: z.array(ExternalStagedRowSchema).max(80),
    evidence: StageEvidenceSchema.nullable(),
    gate: ExternalStagedGateSchema.nullable(),
    not_run_reason: z.enum(["earlier_stage_indeterminate", "earlier_stage_rejected"]).nullable(),
  })
  .strict()

export const ExternalStagedDocumentSchema = z
  .object({
    schema: z.literal("goppi.external_staged_exchange.document.v1"),
    format_scope: z.literal(EXTERNAL_STAGED_SCOPE),
    status: z.literal("terminal"),
    import_id: ExternalImportAliasSchema,
    declaration_digest: DigestSchema,
    runner: ExternalRunSpecSchema.shape.runner,
    gate_claim_policy: GateClaimPolicySchema,
    assignment_binding: z
      .object({
        commitment_profile: z.literal(SALTED_COMMITMENT_PROFILE),
        assignment_commitment: DigestSchema,
      })
      .strict(),
    stages: z.array(ExternalStagedStageSchema).length(3),
    counts: z
      .object({
        planned_slots: z.number().int().positive().max(240),
        row_count: z.number().int().nonnegative().max(240),
        unsupported_units: z.number().int().nonnegative().max(240),
      })
      .strict(),
    claims: z
      .object({
        execution_observed_by_goppi: z.literal(false),
        declaration_precedes_attachment: z.literal(true),
        declaration_precedes_external_execution: z.literal("unverified"),
        reviewer_identity_authenticated: z.literal(false),
        independent_provenance_established: z.literal(false),
        confirmed: z.literal(false),
        human_review: z.literal("required"),
        merge_authorized: z.literal(false),
      })
      .strict(),
  })
  .strict()

export const ExternalStagedManifestSchema = z
  .object({
    schema: z.literal("goppi.external_staged_exchange.manifest.v1"),
    format_scope: z.literal(EXTERNAL_STAGED_SCOPE),
    import_id: ExternalImportAliasSchema,
    declaration_digest: DigestSchema,
    assignment_commitment: DigestSchema,
    files: z.tuple([
      z
        .object({
          path: z.literal("stages.json"),
          sha256: DigestSchema,
          bytes: z.number().int().positive(),
        })
        .strict(),
      z
        .object({
          path: z.literal("schema.json"),
          sha256: DigestSchema,
          bytes: z.number().int().positive(),
        })
        .strict(),
    ]),
    content_digest: DigestSchema,
  })
  .strict()

export const ExternalStagedSaltSchema = z
  .object({
    schema: z.literal("goppi.external_staged_assignment_salt.v1"),
    declaration_digest: DigestSchema,
    assignment_commitment: DigestSchema,
    salt: Base64Salt32Schema,
  })
  .strict()

export const ExternalStagedVerificationSchema = z
  .object({
    schema: z.literal("goppi.external_staged_verification.v1"),
    verified: z.literal(true),
    format_scope: z.literal(EXTERNAL_STAGED_SCOPE),
    import_id: ExternalImportAliasSchema,
    row_count: z.number().int().nonnegative(),
    unsupported_units: z.number().int().nonnegative(),
    assignment_commitment: DigestSchema,
    assignment_salt_verified: z.literal(false),
    stages: z
      .array(
        z
          .object({
            stage,
            execution_status: z.enum(["evaluated", "not_run"]),
            classification: z.enum(["screened", "indeterminate", "rejected"]).nullable(),
            not_run_reason: z
              .enum(["earlier_stage_indeterminate", "earlier_stage_rejected"])
              .nullable(),
          })
          .strict(),
      )
      .length(3),
    file_sha256: z
      .object({
        "stages.json": DigestSchema,
        "schema.json": DigestSchema,
        "manifest.json": DigestSchema,
      })
      .strict(),
    claims: ExternalStagedDocumentSchema.shape.claims,
    integrity_scope: z.literal("self_consistent_content_closure"),
    source_local_authentication_independently_verified: z.literal(false),
  })
  .strict()

export function externalStagedSchemaBytes(): Buffer {
  return Buffer.from(
    `${canonicalJson({ schema: "goppi.external_staged_exchange.schema.v1", format_scope: EXTERNAL_STAGED_SCOPE, document: z.toJSONSchema(ExternalStagedDocumentSchema), manifest: z.toJSONSchema(ExternalStagedManifestSchema) })}\n`,
  )
}
export function externalStagedManifestDigest(
  payload: Omit<z.infer<typeof ExternalStagedManifestSchema>, "content_digest">,
) {
  return calculateLengthPrefixedSha256([
    "goppi:external-staged-manifest:v1",
    canonicalJson(payload),
  ])
}

export class ExternalStagedExchangeError extends Error {
  readonly name = "ExternalStagedExchangeError"
  readonly code = "EXTERNAL_STAGED_EXCHANGE_INVALID"
  readonly remediation =
    "A file of the staged exchange is missing, added, or changed, or does not agree with the others. Do not use its results. Copy the complete exchange directory again without a change. If Goppi refuses it again, run goppi external staged-export in the source project with new output directories."
  constructor(options?: ErrorOptions) {
    super("EXTERNAL_STAGED_EXCHANGE_INVALID", options)
  }
}
