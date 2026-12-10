import { z } from "zod"

import { DigestSchema } from "../../contracts/common.js"
import { LocalAliasSchema } from "../../contracts/local-alias.js"
import {
  checkNativeAaContent,
  sealNativeAa,
  verifyNativeAa,
} from "../local-aa/native-authentication.js"

export const BASELINE_ACTIVITY_LIMITS = Object.freeze({
  maxAdmissionGenerations: 256,
  maxAdmissionEntries: 512,
  maxReconciliationsPerAdmission: 16,
  maxReconciliationsPerAlias: 64,
  maxReconciliationEntries: 64,
  maxArtifactBytes: 1024 * 1024,
})

export const BaselineActivityOperationSchema = z.enum(["check_verifier", "execute_baseline"])
export type BaselineActivityOperation = z.infer<typeof BaselineActivityOperationSchema>

const OwnerSchema = z
  .object({
    pid: z.number().int().positive(),
    hostname: z.string().min(1).max(1024),
    instance_id: z.string().uuid(),
  })
  .strict()
  .readonly()

const ReservationPayloadSchema = z
  .object({
    schema: z.literal("goppi.baseline_activity_reservation.v1"),
    alias: LocalAliasSchema,
    preparation_digest: DigestSchema,
    input_binding_digest: DigestSchema,
    operation: BaselineActivityOperationSchema,
    suite_id: LocalAliasSchema.nullable(),
    intent_digest: DigestSchema.nullable(),
    attempt_ids: z
      .array(z.string().regex(/^[a-f0-9]{64}$/u))
      .max(64)
      .readonly(),
    generation: z
      .number()
      .int()
      .min(0)
      .max(BASELINE_ACTIVITY_LIMITS.maxAdmissionGenerations - 1),
    owner: OwnerSchema,
  })
  .strict()
  .readonly()

export const BaselineActivityReservationSchema = ReservationPayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    checkNativeAaContent(value, "baseline-activity-reservation", context)
    if (
      (value.operation === "check_verifier" && value.suite_id === null) ||
      (value.operation === "check_verifier" && value.intent_digest === null) ||
      (value.operation === "execute_baseline" &&
        (value.suite_id !== null ||
          value.intent_digest !== null ||
          value.attempt_ids.length !== 0)) ||
      (value.operation === "check_verifier" &&
        (value.attempt_ids.length < 2 ||
          new Set(value.attempt_ids).size !== value.attempt_ids.length))
    )
      context.addIssue({ code: "custom", message: "activity reservation binding mismatch" })
  })
export type BaselineActivityReservation = z.infer<typeof BaselineActivityReservationSchema>

const ReleasePayloadSchema = z
  .object({
    schema: z.literal("goppi.baseline_activity_release.v1"),
    alias: LocalAliasSchema,
    preparation_digest: DigestSchema,
    operation: BaselineActivityOperationSchema,
    generation: z
      .number()
      .int()
      .min(0)
      .max(BASELINE_ACTIVITY_LIMITS.maxAdmissionGenerations - 1),
    reservation_digest: DigestSchema,
    owner_instance_id: z.string().uuid(),
    release_basis: z.enum(["owner_completed", "automatic_quiescent", "operator_attested"]),
    closure_digest: DigestSchema,
    attestation_digest: DigestSchema.nullable(),
  })
  .strict()
  .readonly()

export const BaselineActivityReleaseSchema = ReleasePayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) =>
    checkNativeAaContent(value, "baseline-activity-release", context),
  )
export type BaselineActivityRelease = z.infer<typeof BaselineActivityReleaseSchema>

export const BASELINE_ACTIVITY_STATEMENTS = Object.freeze({
  check_verifier:
    "I attest that no verifier-control process for this activity remains active and accept that Goppi could not verify native cleanup.",
  execute_baseline:
    "I attest that no process for this pre-consumption baseline activity remains active and accept that Goppi could not verify the foreign or unknown owner terminated.",
})

export const BaselineActivityReconciliationSpecSchema = z
  .object({
    schema: z.literal("goppi.baseline_activity_reconciliation.v1"),
    attestation_id: LocalAliasSchema,
    run_alias: LocalAliasSchema,
    operation: BaselineActivityOperationSchema,
    suite_id: LocalAliasSchema.nullable(),
    preparation_digest: DigestSchema,
    intent_digest: DigestSchema.nullable(),
    admission_reservation_digest: DigestSchema,
    admission_generation: z
      .number()
      .int()
      .min(0)
      .max(BASELINE_ACTIVITY_LIMITS.maxAdmissionGenerations - 1),
    activity_state_digest: DigestSchema,
    reconciliation_target_digest: DigestSchema,
    operator_id: z
      .string()
      .trim()
      .min(1)
      .max(256)
      .refine((value) => !value.includes("<") && !value.includes(">") && !value.startsWith("TODO")),
    attested_at: z.string().datetime(),
    decision: z.literal("attested_quiescent"),
    statement: z.string(),
  })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    if (
      value.statement !== BASELINE_ACTIVITY_STATEMENTS[value.operation] ||
      (value.operation === "check_verifier" &&
        (value.suite_id === null || value.intent_digest === null)) ||
      (value.operation === "execute_baseline" &&
        (value.suite_id !== null || value.intent_digest !== null))
    )
      context.addIssue({ code: "custom", message: "activity attestation mismatch" })
  })
export type BaselineActivityReconciliationSpec = z.infer<
  typeof BaselineActivityReconciliationSpecSchema
>

const AttestationPayloadSchema = BaselineActivityReconciliationSpecSchema.unwrap()
  .extend({
    schema: z.literal("goppi.baseline_activity_attestation.v1"),
    attestation_generation: z
      .number()
      .int()
      .min(0)
      .max(BASELINE_ACTIVITY_LIMITS.maxReconciliationsPerAdmission - 1),
  })
  .strict()
  .readonly()

export const BaselineActivityAttestationSchema = AttestationPayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    checkNativeAaContent(value, "baseline-activity-attestation", context)
    refineAttestation(value, context)
  })
export type BaselineActivityAttestation = z.infer<typeof BaselineActivityAttestationSchema>

const ReconciliationResultPayloadSchema = z
  .object({
    schema: z.literal("goppi.baseline_activity_reconciliation_result.v1"),
    action: z.literal("baseline_reconcile_activity"),
    alias: LocalAliasSchema,
    operation: BaselineActivityOperationSchema,
    suite_id: LocalAliasSchema.nullable(),
    preparation_digest: DigestSchema,
    admission_generation: z
      .number()
      .int()
      .min(0)
      .max(BASELINE_ACTIVITY_LIMITS.maxAdmissionGenerations - 1),
    attestation_generation: z
      .number()
      .int()
      .min(0)
      .max(BASELINE_ACTIVITY_LIMITS.maxReconciliationsPerAdmission - 1),
    admission_reservation_digest: DigestSchema,
    attestation_digest: DigestSchema,
    activity_state_digest: DigestSchema,
    reconciliation_target_digest: DigestSchema,
    reconciliation_status: z.enum([
      "preconsumption_operator_attested",
      "verifier_preintent_operator_attested",
    ]),
    grant_consumed: z.literal(false),
    baseline_dispatch_started: z.literal(false),
    native_state_mutated: z.literal(false),
    authority_granted: z.literal(false),
  })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    if (
      (value.operation === "execute_baseline" &&
        (value.suite_id !== null ||
          value.reconciliation_status !== "preconsumption_operator_attested")) ||
      (value.operation === "check_verifier" &&
        (value.suite_id === null ||
          value.reconciliation_status !== "verifier_preintent_operator_attested"))
    )
      context.addIssue({ code: "custom", message: "activity reconciliation result mismatch" })
  })

export const BaselineActivityReconciliationResultSchema = ReconciliationResultPayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) =>
    checkNativeAaContent(value, "baseline-activity-reconciliation-result", context),
  )
export type BaselineActivityReconciliationResult = z.infer<
  typeof BaselineActivityReconciliationResultSchema
>

const ReconciliationDataCommon = {
  schema: z.literal("goppi.baseline_activity_reconciliation_output.v1"),
  action: z.literal("baseline_reconcile_activity"),
  alias: LocalAliasSchema,
  activity_state_digest: DigestSchema,
  reconciliation_target_digest: DigestSchema,
  preparation_digest: DigestSchema,
  admission_reservation_digest: DigestSchema,
  attestation_digest: DigestSchema,
  grant_consumed: z.literal(false),
  baseline_dispatch_started: z.literal(false),
  quiescence_basis: z.literal("operator_attestation"),
  quiescence_observed: z.literal(false),
  native_state_mutated: z.literal(false),
  authority_granted: z.literal(false),
  next_command: z.string().min(1),
} as const
export const BaselineActivityReconciliationDataSchema = z
  .discriminatedUnion("reconciliation_status", [
    z
      .object({
        ...ReconciliationDataCommon,
        operation: z.literal("check_verifier"),
        suite_id: LocalAliasSchema,
        reconciliation_status: z.literal("verifier_controls_incomplete_operator_attested"),
        controls_match: z.literal(null),
        summary_digest: DigestSchema,
      })
      .strict(),
    z
      .object({
        ...ReconciliationDataCommon,
        operation: z.literal("check_verifier"),
        suite_id: LocalAliasSchema,
        reconciliation_status: z.literal("verifier_preintent_operator_attested"),
        reconciliation_result_digest: DigestSchema,
      })
      .strict(),
    z
      .object({
        ...ReconciliationDataCommon,
        operation: z.literal("execute_baseline"),
        suite_id: z.literal(null),
        reconciliation_status: z.literal("preconsumption_operator_attested"),
        reconciliation_result_digest: DigestSchema,
      })
      .strict(),
  ])
  .readonly()
export type BaselineActivityReconciliationData = z.infer<
  typeof BaselineActivityReconciliationDataSchema
>

export const BaselineActivityInspectionDataSchema = z
  .object({
    schema: z.literal("goppi.baseline_activity_inspection.v1"),
    action: z.literal("baseline_inspect_activity"),
    alias: LocalAliasSchema,
    operation: BaselineActivityOperationSchema.nullable(),
    suite_id: LocalAliasSchema.nullable(),
    state: z.enum([
      "available",
      "completed",
      "operational_failure",
      "incomplete_terminal",
      "incomplete_operator_attested",
      "activity_unknown",
      "closure_pending",
    ]),
    activity_state_digest: DigestSchema,
    reconciliation_target_digest: DigestSchema.nullable(),
    owner_status: z
      .enum(["none", "same_host_live", "same_host_not_live", "foreign_or_unknown"])
      .nullable(),
    attempt_counts: z
      .object({
        expected: z.number().int().nonnegative(),
        absent: z.number().int().nonnegative(),
        reserved: z.number().int().nonnegative(),
        receipted: z.number().int().nonnegative(),
        cleanup_complete: z.number().int().nonnegative(),
        cleanup_pending: z.number().int().nonnegative(),
      })
      .strict(),
    next_command: z.string().min(1),
    pending_attestation_template: z.json().nullable(),
  })
  .strict()
  .readonly()
export type BaselineActivityInspectionData = z.infer<typeof BaselineActivityInspectionDataSchema>

export const sealBaselineActivityReservation = (input: unknown, key: Uint8Array) =>
  sealNativeAa(
    BaselineActivityReservationSchema,
    "baseline-activity-reservation",
    ReservationPayloadSchema.parse(input),
    key,
  )
export const verifyBaselineActivityReservation = (input: unknown, key: Uint8Array) =>
  verifyNativeAa(BaselineActivityReservationSchema, "baseline-activity-reservation", input, key)
export const sealBaselineActivityRelease = (input: unknown, key: Uint8Array) =>
  sealNativeAa(
    BaselineActivityReleaseSchema,
    "baseline-activity-release",
    ReleasePayloadSchema.parse(input),
    key,
  )
export const verifyBaselineActivityRelease = (input: unknown, key: Uint8Array) =>
  verifyNativeAa(BaselineActivityReleaseSchema, "baseline-activity-release", input, key)
export const sealBaselineActivityAttestation = (input: unknown, key: Uint8Array) =>
  sealNativeAa(
    BaselineActivityAttestationSchema,
    "baseline-activity-attestation",
    AttestationPayloadSchema.parse(input),
    key,
  )
export const verifyBaselineActivityAttestation = (input: unknown, key: Uint8Array) =>
  verifyNativeAa(BaselineActivityAttestationSchema, "baseline-activity-attestation", input, key)
export const sealBaselineActivityReconciliationResult = (input: unknown, key: Uint8Array) =>
  sealNativeAa(
    BaselineActivityReconciliationResultSchema,
    "baseline-activity-reconciliation-result",
    ReconciliationResultPayloadSchema.parse(input),
    key,
  )
export const verifyBaselineActivityReconciliationResult = (input: unknown, key: Uint8Array) =>
  verifyNativeAa(
    BaselineActivityReconciliationResultSchema,
    "baseline-activity-reconciliation-result",
    input,
    key,
  )

function refineAttestation(
  value: {
    operation: BaselineActivityOperation
    suite_id: string | null
    intent_digest: string | null
    statement: string
  },
  context: z.RefinementCtx,
) {
  if (
    value.statement !== BASELINE_ACTIVITY_STATEMENTS[value.operation] ||
    (value.operation === "check_verifier" && value.suite_id === null) ||
    (value.operation === "execute_baseline" &&
      (value.suite_id !== null || value.intent_digest !== null))
  )
    context.addIssue({ code: "custom", message: "activity attestation mismatch" })
}
