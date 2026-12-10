import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { DigestSchema, HardFailureSchema } from "../contracts/common.js"
import { DevelopmentStageSchema } from "../contracts/stage.js"
import { ObservationSummaryV2Schema } from "../evidence/evidence-contract.js"
import { EvidenceSignalSchema } from "../evidence/measurement.js"
import {
  ConfirmationReadinessReceiptSchema,
  MeasurementAccountingSchema,
  MissingnessSensitivityReceiptSchema,
} from "./receipt-details.js"
import {
  calculateRepeatSetDigest,
  ExecutionVariantAttestationSchema,
  StageRepeatRegistrySchema,
  verifyStageRepeatRegistryIdentity,
} from "./repeat-evidence.js"

const MEASUREMENT_RECEIPT_DOMAIN = "goppi:measurement-receipt:v1"
const MEASUREMENT_RECEIPT_V2_DOMAIN = "goppi:measurement-receipt:v2"
const STOP_RECEIPT_DOMAIN = "goppi:stage-stop-receipt:v1"
const MEASUREMENT_REFERENCE_DOMAIN = "goppi:measurement-receipt-reference:v1"
const EXECUTION_ATTESTATION_DOMAIN = "goppi:stage-execution-attestation:v1"
const EXECUTION_ATTESTATION_V2_DOMAIN = "goppi:stage-execution-attestation:v2"

const MeasurementReceiptPayloadSchema = z
  .object({
    schema: z.literal("goppi.measurement_receipt.v1"),
    run_id: DigestSchema,
    stage: DevelopmentStageSchema,
    stage_input_digest: DigestSchema,
    baseline_evidence_digest: DigestSchema,
    candidate_evidence_digest: DigestSchema,
    project_config_digest: DigestSchema,
    measurement_policy_digest: DigestSchema,
    measurement_request_digest: DigestSchema,
    measurement_output_digest: DigestSchema,
    observations: ObservationSummaryV2Schema,
    accounting: MeasurementAccountingSchema,
    missingness_sensitivity: MissingnessSensitivityReceiptSchema,
    confirmation_readiness: ConfirmationReadinessReceiptSchema,
    signals: z.array(EvidenceSignalSchema).readonly(),
    limitations: z.array(z.string().trim().min(1)).readonly(),
  })
  .strict()
  .readonly()

export type MeasurementReceiptV1Payload = z.infer<typeof MeasurementReceiptPayloadSchema>
export type MeasurementReceiptV1 = MeasurementReceiptV1Payload &
  Readonly<{ readonly content_digest: string }>

export const MeasurementReceiptV1Schema = MeasurementReceiptPayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema })
  .strict()
  .readonly()
  .refine(
    (receipt) => receipt.content_digest === measurementReceiptV1Digest(receipt),
    "measurement receipt digest mismatch",
  )

const MeasurementReceiptV2ObjectSchema = MeasurementReceiptPayloadSchema.unwrap()
  .extend({
    schema: z.literal("goppi.measurement_receipt.v2"),
    repeats: StageRepeatRegistrySchema,
    repeat_set_digest: DigestSchema,
  })
  .strict()

const MeasurementReceiptV2PayloadSchema = MeasurementReceiptV2ObjectSchema.refine(
  (receipt) => receipt.repeat_set_digest === calculateRepeatSetDigest(receipt.repeats),
  "measurement receipt repeat set digest mismatch",
)
  .superRefine(validateMeasurementReceiptV2Bindings)
  .readonly()

export type MeasurementReceiptV2Payload = z.infer<typeof MeasurementReceiptV2PayloadSchema>
export type MeasurementReceiptV2 = MeasurementReceiptV2Payload &
  Readonly<{ readonly content_digest: string }>

export const MeasurementReceiptV2Schema = MeasurementReceiptV2ObjectSchema.extend({
  content_digest: DigestSchema,
})
  .strict()
  .superRefine(validateMeasurementReceiptV2Bindings)
  .refine(
    (receipt) => receipt.content_digest === measurementReceiptV2Digest(receipt),
    "measurement receipt digest mismatch",
  )
  .readonly()

export const MeasurementReceiptSchema = z.discriminatedUnion("schema", [
  MeasurementReceiptV1Schema,
  MeasurementReceiptV2Schema,
])

export type MeasurementReceipt = z.infer<typeof MeasurementReceiptSchema>

const StageStopReceiptPayloadSchema = z
  .object({
    schema: z.literal("goppi.stage_stop_receipt.v1"),
    run_id: DigestSchema,
    stage: DevelopmentStageSchema,
    stage_input_digest: DigestSchema,
    reason: z.enum(["partial", "budget", "hard_failure"]),
    hard_failures: z.array(HardFailureSchema).readonly(),
    limitations: z.array(z.string().trim().min(1)).min(1).readonly(),
  })
  .strict()
  .readonly()
  .superRefine((receipt, context) => {
    if (receipt.reason === "budget" && !receipt.hard_failures.includes("budget_exceeded")) {
      context.addIssue({ code: "custom", message: "budget stop requires budget_exceeded" })
    }
    if (receipt.reason === "hard_failure" && receipt.hard_failures.length === 0) {
      context.addIssue({ code: "custom", message: "hard failure stop requires a failure" })
    }
    if (receipt.reason === "partial" && receipt.hard_failures.length > 0) {
      context.addIssue({ code: "custom", message: "partial stop cannot contain hard failures" })
    }
  })

type StageStopReceiptPayload = z.infer<typeof StageStopReceiptPayloadSchema>
export type StageStopReceipt = StageStopReceiptPayload &
  Readonly<{ readonly content_digest: string }>

const MeasurementReceiptReferencePayloadSchema = z
  .object({
    schema: z.literal("goppi.measurement_receipt_reference.v1"),
    run_id: DigestSchema,
    stage: DevelopmentStageSchema,
    stage_input_digest: DigestSchema,
    receipt_digest: DigestSchema,
    storage_key_digest: DigestSchema,
  })
  .strict()
  .readonly()

export const MeasurementReceiptReferenceSchema = MeasurementReceiptReferencePayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema })
  .strict()
  .readonly()
  .refine(
    (reference) =>
      reference.content_digest ===
      digestPayload(
        MEASUREMENT_REFERENCE_DOMAIN,
        reference,
        MeasurementReceiptReferencePayloadSchema,
      ),
    "measurement receipt reference digest mismatch",
  )

export type MeasurementReceiptReference = z.infer<typeof MeasurementReceiptReferenceSchema>

const StageExecutionAttestationPayloadSchema = z
  .object({
    schema: z.literal("goppi.stage_execution_attestation.v1"),
    run_id: DigestSchema,
    stage: DevelopmentStageSchema,
    stage_input_digest: DigestSchema,
    project_config_digest: DigestSchema,
    case_ids: z.array(z.string().trim().min(1)).min(1).readonly(),
    baseline: ExecutionVariantAttestationSchema,
    candidate: ExecutionVariantAttestationSchema,
  })
  .strict()
  .readonly()

export const StageExecutionAttestationV1Schema = StageExecutionAttestationPayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema })
  .strict()
  .readonly()
  .refine(
    (attestation) =>
      attestation.content_digest ===
      digestPayload(
        EXECUTION_ATTESTATION_DOMAIN,
        attestation,
        StageExecutionAttestationPayloadSchema,
      ),
    "stage execution attestation digest mismatch",
  )

const StageExecutionAttestationV2ObjectSchema = StageExecutionAttestationPayloadSchema.unwrap()
  .omit({ baseline: true, candidate: true })
  .extend({
    schema: z.literal("goppi.stage_execution_attestation.v2"),
    expected_repeats: z.number().int().min(2).max(100),
    repeats: StageRepeatRegistrySchema,
    repeat_set_digest: DigestSchema,
  })
  .strict()

const StageExecutionAttestationV2PayloadSchema =
  StageExecutionAttestationV2ObjectSchema.superRefine(
    validateStageExecutionAttestationV2Bindings,
  ).readonly()

export const StageExecutionAttestationV2Schema = StageExecutionAttestationV2ObjectSchema.extend({
  content_digest: DigestSchema,
})
  .strict()
  .superRefine(validateStageExecutionAttestationV2Bindings)
  .refine(
    (attestation) =>
      attestation.content_digest ===
      digestPayload(
        EXECUTION_ATTESTATION_V2_DOMAIN,
        attestation,
        StageExecutionAttestationV2PayloadSchema,
      ),
    "stage execution attestation digest mismatch",
  )
  .readonly()

export const StageExecutionAttestationSchema = z.discriminatedUnion("schema", [
  StageExecutionAttestationV1Schema,
  StageExecutionAttestationV2Schema,
])

export type StageExecutionAttestation = z.infer<typeof StageExecutionAttestationSchema>
export type StageExecutionAttestationV1 = z.infer<typeof StageExecutionAttestationV1Schema>
export type StageExecutionAttestationV2 = z.infer<typeof StageExecutionAttestationV2Schema>

export const StageStopReceiptSchema = StageStopReceiptPayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema })
  .strict()
  .readonly()
  .refine(
    (receipt) => receipt.content_digest === stopReceiptDigest(receipt),
    "stage stop receipt digest mismatch",
  )

export function sealMeasurementReceipt(input: unknown): MeasurementReceipt {
  const schema = receiptSchemaName(input)
  if (schema === "goppi.measurement_receipt.v2") {
    const payload = MeasurementReceiptV2PayloadSchema.parse(input)
    return MeasurementReceiptV2Schema.parse({
      ...payload,
      content_digest: measurementReceiptV2Digest(payload),
    })
  }
  const payload = MeasurementReceiptPayloadSchema.parse(input)
  return MeasurementReceiptV1Schema.parse({
    ...payload,
    content_digest: measurementReceiptV1Digest(payload),
  })
}

export function sealStageStopReceipt(input: unknown): StageStopReceipt {
  const payload = StageStopReceiptPayloadSchema.parse(input)
  return StageStopReceiptSchema.parse({ ...payload, content_digest: stopReceiptDigest(payload) })
}

export function sealMeasurementReceiptReference(input: unknown): MeasurementReceiptReference {
  const payload = MeasurementReceiptReferencePayloadSchema.parse(input)
  return MeasurementReceiptReferenceSchema.parse({
    ...payload,
    content_digest: digestPayload(
      MEASUREMENT_REFERENCE_DOMAIN,
      payload,
      MeasurementReceiptReferencePayloadSchema,
    ),
  })
}

export function sealStageExecutionAttestation(input: unknown): StageExecutionAttestation {
  const schema = receiptSchemaName(input)
  if (schema === "goppi.stage_execution_attestation.v2") {
    const payload = StageExecutionAttestationV2PayloadSchema.parse(input)
    return StageExecutionAttestationV2Schema.parse({
      ...payload,
      content_digest: digestPayload(
        EXECUTION_ATTESTATION_V2_DOMAIN,
        payload,
        StageExecutionAttestationV2PayloadSchema,
      ),
    })
  }
  const payload = StageExecutionAttestationPayloadSchema.parse(input)
  return StageExecutionAttestationV1Schema.parse({
    ...payload,
    content_digest: digestPayload(
      EXECUTION_ATTESTATION_DOMAIN,
      payload,
      StageExecutionAttestationPayloadSchema,
    ),
  })
}

function measurementReceiptV1Digest(
  input: MeasurementReceiptV1Payload | MeasurementReceiptV1,
): string {
  const payload = "content_digest" in input ? withoutMeasurementDigest(input) : input
  return calculateLengthPrefixedSha256([MEASUREMENT_RECEIPT_DOMAIN, canonicalJson(payload)])
}

function measurementReceiptV2Digest(
  input: MeasurementReceiptV2Payload | MeasurementReceiptV2,
): string {
  const payload = "content_digest" in input ? withoutMeasurementV2Digest(input) : input
  return calculateLengthPrefixedSha256([MEASUREMENT_RECEIPT_V2_DOMAIN, canonicalJson(payload)])
}

function stopReceiptDigest(input: StageStopReceiptPayload | StageStopReceipt): string {
  const payload = "content_digest" in input ? withoutStopDigest(input) : input
  return calculateLengthPrefixedSha256([STOP_RECEIPT_DOMAIN, canonicalJson(payload)])
}

function withoutMeasurementDigest(input: MeasurementReceiptV1): MeasurementReceiptV1Payload {
  const { content_digest: _digest, ...payload } = input
  return payload
}

function withoutMeasurementV2Digest(input: MeasurementReceiptV2): MeasurementReceiptV2Payload {
  const { content_digest: _digest, ...payload } = input
  return payload
}

function withoutStopDigest(input: StageStopReceipt): StageStopReceiptPayload {
  const { content_digest: _digest, ...payload } = input
  return StageStopReceiptPayloadSchema.parse(payload)
}

function digestPayload<T>(
  domain: string,
  input: T | (T & Readonly<{ readonly content_digest: string }>),
  schema: { readonly parse: (value: unknown) => T },
): string {
  const record = z.record(z.string(), z.unknown()).parse(input)
  const { content_digest: _digest, ...withoutDigest } = record
  const payload = schema.parse(withoutDigest)
  return calculateLengthPrefixedSha256([domain, canonicalJson(payload)])
}

function receiptSchemaName(input: unknown): unknown {
  return z.object({ schema: z.unknown() }).passthrough().safeParse(input).data?.schema
}

function validateMeasurementReceiptV2Bindings(
  receipt: z.infer<typeof MeasurementReceiptV2ObjectSchema>,
  context: z.RefinementCtx,
): void {
  if (receipt.repeat_set_digest !== calculateRepeatSetDigest(receipt.repeats)) {
    context.addIssue({ code: "custom", message: "measurement receipt repeat set digest mismatch" })
  }
  if (
    !verifyStageRepeatRegistryIdentity(receipt.repeats, {
      runId: receipt.run_id,
      stage: receipt.stage,
      stageInputDigest: receipt.stage_input_digest,
    })
  ) {
    context.addIssue({ code: "custom", message: "measurement receipt repeat identity mismatch" })
  }
  if (
    receipt.baseline_evidence_digest !== receipt.repeats[0]?.baseline.evidence_digest ||
    receipt.candidate_evidence_digest !== receipt.repeats[0]?.candidate.evidence_digest
  ) {
    context.addIssue({ code: "custom", message: "measurement receipt primary evidence mismatch" })
  }
  if (receipt.observations.runs_per_task !== receipt.repeats.length) {
    context.addIssue({ code: "custom", message: "measurement receipt repeat accounting mismatch" })
  }
}

function validateStageExecutionAttestationV2Bindings(
  attestation: z.infer<typeof StageExecutionAttestationV2ObjectSchema>,
  context: z.RefinementCtx,
): void {
  if (attestation.expected_repeats !== attestation.repeats.length) {
    context.addIssue({ code: "custom", message: "attestation repeat count mismatch" })
  }
  if (attestation.repeat_set_digest !== calculateRepeatSetDigest(attestation.repeats)) {
    context.addIssue({ code: "custom", message: "attestation repeat set digest mismatch" })
  }
  if (
    !verifyStageRepeatRegistryIdentity(attestation.repeats, {
      runId: attestation.run_id,
      stage: attestation.stage,
      stageInputDigest: attestation.stage_input_digest,
    })
  ) {
    context.addIssue({ code: "custom", message: "attestation repeat identity mismatch" })
  }
}
