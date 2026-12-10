import { z } from "zod"

import { DigestSchema, HardFailureSchema, MeasurementReadSchema } from "./common.js"
import { TraceReportStageSchema } from "./stage.js"

const RunRefSchema = z
  .object({
    run_id: z.string().min(1),
    trace_digest: DigestSchema,
  })
  .strict()
  .readonly()

const MethodNameSchema = z.string().min(1).readonly()

const IntervalSignalSchema = z
  .object({
    kind: z.literal("interval"),
    method: MethodNameSchema,
    estimand: z.string().min(1),
    estimate: z.number().finite(),
    interval: z
      .object({
        level: z.number().gt(0).lt(1),
        low: z.number().finite(),
        high: z.number().finite(),
      })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly()
  .superRefine((signal, context) => {
    if (signal.interval.low > signal.interval.high) {
      context.addIssue({ code: "custom", message: "interval low must not exceed high" })
    }
    if (signal.estimate < signal.interval.low || signal.estimate > signal.interval.high) {
      context.addIssue({ code: "custom", message: "estimate must lie inside its interval" })
    }
  })

const SequentialSignalSchema = z
  .object({
    kind: z.literal("sequential"),
    method: MethodNameSchema,
    e_value: z.number().nonnegative(),
    null_id: z.string().min(1),
    stop_reason: z.enum(["complete", "boundary_crossed", "budget_exhausted"]),
    observations_used: z.number().int().nonnegative(),
    cost_used: z.number().nonnegative(),
  })
  .strict()
  .readonly()

const ReliabilitySignalSchema = z
  .object({
    kind: z.literal("reliability"),
    method: MethodNameSchema,
    verdict: MeasurementReadSchema,
    score: z.number().gte(0).lte(1),
  })
  .strict()
  .readonly()

const EvidenceSignalSchema = z.discriminatedUnion("kind", [
  IntervalSignalSchema,
  SequentialSignalSchema,
  ReliabilitySignalSchema,
])

const ObservationSummarySchema = z
  .object({
    tasks: z.number().int().positive(),
    runs_per_task: z.number().int().positive(),
    paired: z.number().int().positive(),
    missing: z.number().int().nonnegative(),
  })
  .strict()
  .readonly()
  .superRefine((observations, context) => {
    if (observations.paired + observations.missing > observations.tasks) {
      context.addIssue({
        code: "custom",
        message: "paired and missing observations cannot exceed tasks",
      })
    }
  })

export const EvidenceBundleSchema = z
  .object({
    schema: z.literal("goppi.evidence.v1"),
    evidence_id: z.string().min(1),
    created_at: z.string().datetime(),
    patch_id: z.string().min(1),
    baseline: RunRefSchema,
    candidate: RunRefSchema,
    basis: TraceReportStageSchema,
    candidate_count: z.number().int().positive(),
    observations: ObservationSummarySchema,
    signals: z.array(EvidenceSignalSchema).min(1).readonly(),
    hard_failures: z.array(HardFailureSchema).readonly(),
    limitations: z.array(z.string().min(1)).readonly(),
    content_digest: DigestSchema,
  })
  .strict()
  .readonly()

export type EvidenceBundle = z.infer<typeof EvidenceBundleSchema>
