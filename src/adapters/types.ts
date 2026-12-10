import { z } from "zod"

import { DigestSchema, HarnessManifestSchema } from "../contracts/common.js"
import { DevelopmentStageSchema, TraceReportStageSchema } from "../contracts/stage.js"

export const PiCaptureEnvelopeSchema = z
  .object({
    observed_at_unix_nano: z.string().regex(/^\d+$/),
    event: z.object({ type: z.string().min(1) }).passthrough(),
  })
  .strict()
  .readonly()

export type PiCaptureEnvelope = z.infer<typeof PiCaptureEnvelopeSchema>

const PiTraceContextObjectSchema = z
  .object({
    case_id: z.string().min(1),
    variant_id: z.string().min(1),
    split: TraceReportStageSchema,
    run_id: z.string().min(1),
    config_digest: DigestSchema,
    agent_digest: DigestSchema,
    harness_manifest: HarnessManifestSchema,
  })
  .strict()

export const PiTraceContextSchema = PiTraceContextObjectSchema.readonly()

export const DevelopmentPiTraceContextSchema = PiTraceContextObjectSchema.extend({
  split: DevelopmentStageSchema,
}).readonly()

export type PiTraceContext = z.infer<typeof PiTraceContextSchema>

export const PiUsageSchema = z
  .object({
    input: z.number().int().nonnegative(),
    output: z.number().int().nonnegative(),
    cacheRead: z.number().int().nonnegative(),
    cacheWrite: z.number().int().nonnegative(),
    cacheWrite1h: z.number().int().nonnegative().optional(),
    reasoning: z.number().int().nonnegative().optional(),
    totalTokens: z.number().int().nonnegative(),
    cost: z
      .object({
        input: z.number().finite().nonnegative(),
        output: z.number().finite().nonnegative(),
        cacheRead: z.number().finite().nonnegative(),
        cacheWrite: z.number().finite().nonnegative(),
        total: z.number().finite().nonnegative(),
        // Pi 1.5.0 `Usage.cost`: true when `total` is the provider's billed cost; false or absent
        // otherwise (Pi's catalog estimate, or a report not priced yet). The schema is shared and
        // public, so older Pi profiles accept the key too.
        totalFromProvider: z.boolean().optional(),
      })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly()

export type PiUsage = z.infer<typeof PiUsageSchema>
