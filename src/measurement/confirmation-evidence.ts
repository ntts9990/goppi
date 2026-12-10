import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../contracts/common.js"

const CalibrationSummarySchema = z
  .object({
    bundle_digest: DigestSchema,
    alpha: z.number().gt(0).lt(1),
    maximum_type_i_error: z.number().gte(0).lte(1),
  })
  .strict()
  .readonly()

const PseudoAaSummarySchema = z
  .object({ bundle_digest: DigestSchema, upper_false_positive_rate: z.number().gte(0).lte(1) })
  .strict()
  .readonly()

const TrueAaCycleReadSchema = z
  .object({
    cycle_digest: DigestSchema,
    independent: z.boolean(),
    read: z.enum(["pass", "fail", "not_measured"]),
  })
  .strict()
  .readonly()

const ConfirmationEvidencePayloadSchema = z
  .object({
    schema: z.literal("goppi.confirmation_evidence.v1"),
    gate_policy_digest: DigestSchema,
    baseline_pilot_digest: DigestSchema,
    calibration: CalibrationSummarySchema,
    pseudo_aa: PseudoAaSummarySchema,
    true_aa_cycle_reads: z
      .array(TrueAaCycleReadSchema)
      .min(2)
      .refine((reads) => new Set(reads.map((read) => read.cycle_digest)).size === reads.length, {
        message: "true A/A cycle digests must be unique",
      })
      .readonly(),
    estimated_discordance: z.number().gt(0).lte(1),
    missingness_policy_status: z.literal("active"),
    source_attestation_digests: z
      .array(DigestSchema)
      .min(1)
      .refine((digests) => new Set(digests).size === digests.length, {
        message: "source attestation digests must be unique",
      })
      .readonly(),
  })
  .strict()
  .readonly()

export type ConfirmationEvidencePayload = z.infer<typeof ConfirmationEvidencePayloadSchema>
export type ConfirmationEvidenceBundle = ConfirmationEvidencePayload &
  Readonly<{ content_digest: string }>

export const ConfirmationEvidenceBundleSchema: z.ZodType<ConfirmationEvidenceBundle> =
  ConfirmationEvidencePayloadSchema.unwrap()
    .extend({ content_digest: DigestSchema })
    .strict()
    .readonly()
    .refine((bundle) => bundle.content_digest === calculateConfirmationEvidenceDigest(bundle), {
      message: "confirmation evidence digest mismatch",
      path: ["content_digest"],
    })
    .refine((bundle) => isCanonicalOrder(bundle), {
      message: "confirmation evidence references must use canonical order",
    })

export function calculateConfirmationEvidenceDigest(
  input: ConfirmationEvidencePayload | ConfirmationEvidenceBundle,
): string {
  const payload = {
    schema: input.schema,
    gate_policy_digest: input.gate_policy_digest,
    baseline_pilot_digest: input.baseline_pilot_digest,
    calibration: input.calibration,
    pseudo_aa: input.pseudo_aa,
    true_aa_cycle_reads: [...input.true_aa_cycle_reads].sort(compareCycleReads),
    estimated_discordance: input.estimated_discordance,
    missingness_policy_status: input.missingness_policy_status,
    source_attestation_digests: [...input.source_attestation_digests].sort(compareText),
  }
  return calculateLengthPrefixedSha256([
    "goppi:confirmation-evidence-digest:v1",
    canonicalJson(payload),
  ])
}

export function createConfirmationEvidenceBundle(
  input: ConfirmationEvidencePayload,
): ConfirmationEvidenceBundle {
  const parsed = ConfirmationEvidencePayloadSchema.parse(input)
  const payload = {
    ...parsed,
    true_aa_cycle_reads: [...parsed.true_aa_cycle_reads].sort(compareCycleReads),
    source_attestation_digests: [...parsed.source_attestation_digests].sort(compareText),
  }
  return ConfirmationEvidenceBundleSchema.parse({
    ...payload,
    content_digest: calculateConfirmationEvidenceDigest(payload),
  })
}

function isCanonicalOrder(input: ConfirmationEvidencePayload): boolean {
  return (
    input.true_aa_cycle_reads.every(
      (read, index) =>
        index === 0 || compareCycleReads(input.true_aa_cycle_reads[index - 1] ?? read, read) <= 0,
    ) &&
    input.source_attestation_digests.every(
      (digest, index) =>
        index === 0 ||
        compareText(input.source_attestation_digests[index - 1] ?? digest, digest) <= 0,
    )
  )
}

function compareCycleReads(
  left: ConfirmationEvidencePayload["true_aa_cycle_reads"][number],
  right: ConfirmationEvidencePayload["true_aa_cycle_reads"][number],
): number {
  return compareText(left.cycle_digest, right.cycle_digest)
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
