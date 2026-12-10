import { z } from "zod"

import { DigestSchema, HardFailureSchema } from "../contracts/common.js"
import { DevelopmentStageSchema } from "../contracts/stage.js"
import { calculateEvidenceBundleV2Digest } from "./evidence-digest.js"
import { EvidenceSignalSchema } from "./measurement.js"

export const ObservationSummaryV2Schema = z
  .object({
    tasks: z.number().int().positive(),
    runs_per_task: z.number().int().positive(),
    paired: z.number().int().nonnegative(),
    missing: z.number().int().nonnegative(),
  })
  .strict()
  .readonly()
  .refine((observations) => observations.paired + observations.missing <= observations.tasks, {
    message: "paired and missing observations cannot exceed tasks",
  })

const VerifierEvidenceReferenceSchema = z
  .object({
    variant_id: z.string().trim().min(1),
    verifier_evidence_digest: DigestSchema,
  })
  .strict()
  .readonly()

const EvidenceProvenanceSchema = z
  .object({
    evalset_digest: DigestSchema,
    split_policy_digest: DigestSchema,
    assignment_digest: DigestSchema,
    config_hash: DigestSchema,
  })
  .strict()
  .readonly()

export const EvidenceBundleV2PayloadSchema = z
  .object({
    schema: z.literal("goppi.evidence.v2"),
    patch_id: z.string().trim().min(1),
    patch_manifest_digest: DigestSchema,
    claim_policy_digest: DigestSchema,
    baseline: VerifierEvidenceReferenceSchema,
    candidate: VerifierEvidenceReferenceSchema,
    basis: DevelopmentStageSchema,
    provenance: EvidenceProvenanceSchema,
    observations: ObservationSummaryV2Schema,
    signals: z.array(EvidenceSignalSchema).readonly(),
    hard_failures: z.array(HardFailureSchema).readonly(),
    limitations: z.array(z.string().trim().min(1)).readonly(),
  })
  .strict()
  .readonly()

export type EvidenceBundleV2Payload = z.infer<typeof EvidenceBundleV2PayloadSchema>

export const EvidenceBundleV2Schema = EvidenceBundleV2PayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema })
  .strict()
  .readonly()
  .refine((evidence) => evidence.content_digest === calculateEvidenceBundleV2Digest(evidence), {
    message: "evidence content digest does not match contents",
    path: ["content_digest"],
  })

export type EvidenceBundleV2 = z.infer<typeof EvidenceBundleV2Schema>
