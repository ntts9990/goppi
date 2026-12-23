import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { DigestSchema, HardFailureSchema } from "../contracts/common.js"
import { DevelopmentStageSchema } from "../contracts/stage.js"
import { EvidenceBundleV2Schema } from "../evidence/evidence-contract.js"
import { AcceptanceDecisionSchema } from "../gates/decision-contract.js"
import { PatchLifecycleStateSchema } from "../lifecycle/state.js"
import {
  MeasurementReceiptReferenceSchema,
  MeasurementReceiptV1Schema,
  MeasurementReceiptV2Schema,
  StageExecutionAttestationV1Schema,
  StageExecutionAttestationV2Schema,
  StageStopReceiptSchema,
} from "../measurement/receipts.js"

const STAGE_ARTIFACT_DOMAIN = "goppi:cycle-stage-artifact:v1"
const STAGE_ARTIFACT_V2_DOMAIN = "goppi:cycle-stage-artifact:v2"
const STAGE_REFERENCE_DOMAIN = "goppi:cycle-stage-reference:v1"

export const StageExecutionTimeSchema = z
  .object({
    source: z.literal("local_monotonic_clock"),
    boundary: z.literal("execute_stage_call"),
    unit: z.literal("microseconds"),
    started_us: z.number().int().nonnegative().safe(),
    finished_us: z.number().int().nonnegative().safe(),
    elapsed_us: z.number().int().nonnegative().safe(),
  })
  .strict()
  .refine(
    (time) =>
      time.finished_us >= time.started_us && time.elapsed_us === time.finished_us - time.started_us,
    {
      message: "stage execution time boundary mismatch",
    },
  )
  .readonly()

export const CycleAuthoritySchema = z
  .object({
    human_review: z.literal("required"),
    merge_authorized: z.literal(false),
    revert_authorized: z.literal(false),
  })
  .strict()
  .readonly()

const StageArtifactBaseShape = {
  schema: z.literal("goppi.cycle_stage_artifact.v1"),
  run_id: DigestSchema,
  stage: DevelopmentStageSchema,
  stage_input_digest: DigestSchema,
  from_state: PatchLifecycleStateSchema,
  next_state: PatchLifecycleStateSchema,
  execution_time: StageExecutionTimeSchema.optional(),
} as const

const EvaluatedStageArtifactV1ObjectSchema = z
  .object({
    ...StageArtifactBaseShape,
    status: z.literal("evaluated"),
    execution_attestation: StageExecutionAttestationV1Schema,
    measurement_receipt: MeasurementReceiptV1Schema,
    measurement_reference: MeasurementReceiptReferenceSchema,
    evidence: EvidenceBundleV2Schema,
    decision: AcceptanceDecisionSchema,
    authority: CycleAuthoritySchema,
  })
  .strict()

const EvaluatedStageArtifactPayloadSchema = EvaluatedStageArtifactV1ObjectSchema.superRefine(
  validateEvaluatedStageBindings,
).readonly()

const EvaluatedStageArtifactV2ObjectSchema = z
  .object({
    ...StageArtifactBaseShape,
    schema: z.literal("goppi.cycle_stage_artifact.v2"),
    status: z.literal("evaluated"),
    execution_attestation: StageExecutionAttestationV2Schema,
    measurement_receipt: MeasurementReceiptV2Schema,
    measurement_reference: MeasurementReceiptReferenceSchema,
    evidence: EvidenceBundleV2Schema,
    decision: AcceptanceDecisionSchema,
    authority: CycleAuthoritySchema,
  })
  .strict()

const EvaluatedStageArtifactV2PayloadSchema = EvaluatedStageArtifactV2ObjectSchema.superRefine(
  validateEvaluatedStageBindings,
)
  .superRefine((artifact, context) => {
    const attestation = artifact.execution_attestation
    const receipt = artifact.measurement_receipt
    if (
      attestation.schema !== "goppi.stage_execution_attestation.v2" ||
      receipt.schema !== "goppi.measurement_receipt.v2" ||
      attestation.expected_repeats !== receipt.repeats.length ||
      attestation.repeat_set_digest !== receipt.repeat_set_digest ||
      canonicalJson(attestation.repeats) !== canonicalJson(receipt.repeats) ||
      receipt.baseline_evidence_digest !== receipt.repeats[0]?.baseline.evidence_digest ||
      receipt.candidate_evidence_digest !== receipt.repeats[0]?.candidate.evidence_digest
    ) {
      context.addIssue({ code: "custom", message: "repeated stage bindings do not match" })
    }
  })
  .readonly()

export const ClosedStageReasonSchema = z.enum(["partial_stage", "budget_stop", "hard_failure"])

const ClosedStageArtifactPayloadSchema = z
  .object({
    ...StageArtifactBaseShape,
    status: z.literal("closed"),
    classification: z.enum(["indeterminate", "rejected"]),
    stop_receipt: StageStopReceiptSchema,
    reason_codes: z.array(ClosedStageReasonSchema).length(1).readonly(),
    hard_failures: z.array(HardFailureSchema).readonly(),
    limitations: z.array(z.string().trim().min(1)).min(1).readonly(),
    decision: CycleAuthoritySchema,
  })
  .strict()
  .readonly()
  .superRefine((artifact, context) => {
    const rejected = artifact.classification === "rejected"
    const expectedReason =
      artifact.stop_receipt.reason === "partial"
        ? "partial_stage"
        : artifact.stop_receipt.reason === "budget"
          ? "budget_stop"
          : "hard_failure"
    if (rejected !== (artifact.next_state === "rejected")) {
      context.addIssue({ code: "custom", message: "closed stage lifecycle does not match" })
    }
    if (rejected !== artifact.hard_failures.length > 0) {
      context.addIssue({ code: "custom", message: "closed stage hard failures do not match" })
    }
    if (
      artifact.stop_receipt.run_id !== artifact.run_id ||
      artifact.stop_receipt.stage !== artifact.stage ||
      artifact.stop_receipt.stage_input_digest !== artifact.stage_input_digest ||
      artifact.reason_codes[0] !== expectedReason ||
      canonicalJson(artifact.hard_failures) !==
        canonicalJson(artifact.stop_receipt.hard_failures) ||
      canonicalJson(artifact.limitations) !== canonicalJson(artifact.stop_receipt.limitations)
    ) {
      context.addIssue({ code: "custom", message: "closed stage stop receipt does not match" })
    }
  })

export const StageArtifactV1PayloadSchema = z.discriminatedUnion("status", [
  EvaluatedStageArtifactPayloadSchema,
  ClosedStageArtifactPayloadSchema,
])

export const StageArtifactV2PayloadSchema = EvaluatedStageArtifactV2PayloadSchema

export const StageArtifactPayloadSchema = z.union([
  StageArtifactV1PayloadSchema,
  StageArtifactV2PayloadSchema,
])

export type StageArtifactPayload = z.infer<typeof StageArtifactPayloadSchema>
export type StageArtifactV1Payload = z.infer<typeof StageArtifactV1PayloadSchema>
export type StageArtifactV2Payload = z.infer<typeof StageArtifactV2PayloadSchema>

export const StageArtifactV1Schema = z
  .union([
    EvaluatedStageArtifactV1ObjectSchema.extend({ content_digest: DigestSchema }).strict(),
    ClosedStageArtifactPayloadSchema.unwrap().extend({ content_digest: DigestSchema }).strict(),
  ])
  .readonly()
  .superRefine((artifact, context) => {
    if (artifact.content_digest !== calculateStageArtifactDigest(artifact)) {
      context.addIssue({ code: "custom", message: "stage artifact digest mismatch" })
    }
  })

export const StageArtifactV2Schema = EvaluatedStageArtifactV2ObjectSchema.extend({
  content_digest: DigestSchema,
})
  .strict()
  .superRefine(validateEvaluatedStageBindings)
  .superRefine(validateRepeatedStageBindings)
  .superRefine((artifact, context) => {
    if (artifact.content_digest !== calculateStageArtifactDigest(artifact)) {
      context.addIssue({ code: "custom", message: "stage artifact digest mismatch" })
    }
  })
  .readonly()

export const StageArtifactSchema = z
  .union([StageArtifactV1Schema, StageArtifactV2Schema])
  .readonly()

export type StageArtifact = z.infer<typeof StageArtifactSchema>
export type StageArtifactV1 = z.infer<typeof StageArtifactV1Schema>
export type StageArtifactV2 = z.infer<typeof StageArtifactV2Schema>

export const StageArtifactReferencePayloadSchema = z
  .object({
    schema: z.literal("goppi.cycle_stage_reference.v1"),
    run_id: DigestSchema,
    stage: DevelopmentStageSchema,
    stage_input_digest: DigestSchema,
    artifact_digest: DigestSchema,
  })
  .strict()
  .readonly()

export const StageArtifactReferenceSchema = StageArtifactReferencePayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema })
  .strict()
  .readonly()
  .superRefine((reference, context) => {
    if (reference.content_digest !== calculateStageReferenceDigest(reference)) {
      context.addIssue({ code: "custom", message: "stage reference digest mismatch" })
    }
  })

export type StageArtifactReference = z.infer<typeof StageArtifactReferenceSchema>

export function sealStageArtifact(input: unknown): StageArtifact {
  const payload = StageArtifactPayloadSchema.parse(input)
  const schema =
    payload.schema === "goppi.cycle_stage_artifact.v2"
      ? StageArtifactV2Schema
      : StageArtifactV1Schema
  return schema.parse({
    ...payload,
    content_digest: calculateStageArtifactDigest(payload),
  })
}

export function sealStageArtifactReference(input: unknown): StageArtifactReference {
  const payload = StageArtifactReferencePayloadSchema.parse(input)
  return StageArtifactReferenceSchema.parse({
    ...payload,
    content_digest: calculateStageReferenceDigest(payload),
  })
}

function calculateStageArtifactDigest(input: StageArtifactPayload | StageArtifact): string {
  const payload = "content_digest" in input ? withoutArtifactDigest(input) : input
  return calculateLengthPrefixedSha256([
    payload.schema === "goppi.cycle_stage_artifact.v2"
      ? STAGE_ARTIFACT_V2_DOMAIN
      : STAGE_ARTIFACT_DOMAIN,
    canonicalJson(payload),
  ])
}

function calculateStageReferenceDigest(
  input: z.infer<typeof StageArtifactReferencePayloadSchema> | StageArtifactReference,
): string {
  const payload = "content_digest" in input ? withoutReferenceDigest(input) : input
  return calculateLengthPrefixedSha256([STAGE_REFERENCE_DOMAIN, canonicalJson(payload)])
}

function withoutArtifactDigest(artifact: StageArtifact): StageArtifactPayload {
  const { content_digest: _digest, ...payload } = artifact
  return StageArtifactPayloadSchema.parse(payload)
}

function withoutReferenceDigest(reference: StageArtifactReference) {
  const { content_digest: _digest, ...payload } = reference
  return StageArtifactReferencePayloadSchema.parse(payload)
}

function validateEvaluatedStageBindings(
  artifact:
    | z.infer<typeof EvaluatedStageArtifactV1ObjectSchema>
    | z.infer<typeof EvaluatedStageArtifactV2ObjectSchema>,
  context: z.RefinementCtx,
): void {
  if (
    artifact.evidence.basis !== artifact.stage ||
    artifact.decision.stage !== artifact.stage ||
    artifact.decision.evidence_digest !== artifact.evidence.content_digest ||
    artifact.decision.from_state !== artifact.from_state ||
    artifact.decision.next_state !== artifact.next_state ||
    artifact.execution_attestation.run_id !== artifact.run_id ||
    artifact.execution_attestation.stage !== artifact.stage ||
    artifact.execution_attestation.stage_input_digest !== artifact.stage_input_digest ||
    artifact.measurement_receipt.run_id !== artifact.run_id ||
    artifact.measurement_receipt.stage !== artifact.stage ||
    artifact.measurement_receipt.stage_input_digest !== artifact.stage_input_digest ||
    artifact.measurement_reference.run_id !== artifact.run_id ||
    artifact.measurement_reference.stage !== artifact.stage ||
    artifact.measurement_reference.stage_input_digest !== artifact.stage_input_digest ||
    artifact.measurement_reference.receipt_digest !== artifact.measurement_receipt.content_digest ||
    artifact.measurement_receipt.baseline_evidence_digest !==
      artifact.evidence.baseline.verifier_evidence_digest ||
    artifact.measurement_receipt.candidate_evidence_digest !==
      artifact.evidence.candidate.verifier_evidence_digest ||
    canonicalJson(artifact.measurement_receipt.observations) !==
      canonicalJson(artifact.evidence.observations) ||
    canonicalJson(artifact.measurement_receipt.signals) !==
      canonicalJson(artifact.evidence.signals) ||
    canonicalJson(artifact.measurement_receipt.limitations) !==
      canonicalJson(artifact.evidence.limitations)
  ) {
    context.addIssue({ code: "custom", message: "evaluated stage bindings do not match" })
  }
}

function validateRepeatedStageBindings(
  artifact: z.infer<typeof EvaluatedStageArtifactV2ObjectSchema>,
  context: z.RefinementCtx,
): void {
  const attestation = artifact.execution_attestation
  const receipt = artifact.measurement_receipt
  if (
    attestation.expected_repeats !== receipt.repeats.length ||
    attestation.repeat_set_digest !== receipt.repeat_set_digest ||
    canonicalJson(attestation.repeats) !== canonicalJson(receipt.repeats) ||
    receipt.baseline_evidence_digest !== receipt.repeats[0]?.baseline.evidence_digest ||
    receipt.candidate_evidence_digest !== receipt.repeats[0]?.candidate.evidence_digest
  ) {
    context.addIssue({ code: "custom", message: "repeated stage bindings do not match" })
  }
}
