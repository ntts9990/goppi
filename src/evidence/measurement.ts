import { z } from "zod"

import { DigestSchema, MeasurementReadSchema } from "../contracts/common.js"
import { DevelopmentStageSchema } from "../contracts/stage.js"
import { ClaimIdSchema } from "./gate-claim-policy.js"

const MeasurementIdentitySchema = z.object({
  claim_id: ClaimIdSchema,
  read: MeasurementReadSchema,
  method: z.string().trim().min(1),
})

const IntervalSignalSchema = MeasurementIdentitySchema.extend({
  kind: z.literal("interval"),
  estimand: z.string().trim().min(1),
  estimate: z.number().finite(),
  interval: z
    .object({
      level: z.number().gt(0).lt(1),
      low: z.number().finite(),
      high: z.number().finite(),
    })
    .strict()
    .readonly(),
  two_sided_level: z.number().gt(0).lt(1).optional(),
  one_sided_confidence: z.number().gt(0).lt(1).optional(),
  direction: z.enum(["lower", "upper", "two_sided"]).optional(),
})
  .strict()
  .readonly()
  .refine((signal) => signal.interval.low <= signal.interval.high, {
    message: "interval low must not exceed high",
  })
  .refine(
    (signal) => signal.estimate >= signal.interval.low && signal.estimate <= signal.interval.high,
    { message: "estimate must lie inside its interval" },
  )
  .refine(
    (signal) => {
      const values = [signal.two_sided_level, signal.one_sided_confidence, signal.direction]
      return (
        values.every((value) => value === undefined) || values.every((value) => value !== undefined)
      )
    },
    { message: "interval confidence metadata must be supplied together" },
  )
  .refine(
    (signal) =>
      signal.two_sided_level === undefined || signal.interval.level === signal.two_sided_level,
    { message: "interval level must equal two-sided level" },
  )
  .refine(
    (signal) =>
      signal.direction !== "lower" ||
      signal.one_sided_confidence === undefined ||
      Math.abs(signal.one_sided_confidence - (1 - (1 - signal.interval.level) / 2)) <= 1e-12,
    { message: "lower-bound confidence must match the two-sided interval level" },
  )

const SequentialSignalSchema = MeasurementIdentitySchema.extend({
  kind: z.literal("sequential"),
  e_value: z.number().nonnegative(),
  null_id: z.string().trim().min(1),
  stop_reason: z.enum(["complete", "boundary_crossed", "budget_exhausted"]),
  observations_used: z.number().int().nonnegative(),
  cost_used: z.number().nonnegative(),
})
  .strict()
  .readonly()

const ReliabilitySignalSchema = MeasurementIdentitySchema.extend({
  kind: z.literal("reliability"),
  score: z.number().gte(0).lte(1),
})
  .strict()
  .readonly()

export const AdvisoryEvidenceSignalSchema = z
  .object({
    kind: z.literal("advisory"),
    source_kind: z.literal("adversarial_review"),
    claim_id: ClaimIdSchema,
    read: z.enum(["warn", "not_measured"]),
    method: z.string().trim().min(1),
    stage: DevelopmentStageSchema,
    sidecar_digest: DigestSchema,
    source_evidence_digest: DigestSchema,
  })
  .strict()
  .readonly()

export const EvidenceSignalSchema = z.discriminatedUnion("kind", [
  IntervalSignalSchema,
  SequentialSignalSchema,
  ReliabilitySignalSchema,
  AdvisoryEvidenceSignalSchema,
])

export type EvidenceSignal = z.infer<typeof EvidenceSignalSchema>
