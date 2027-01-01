import { z } from "zod"

/** Stages that may participate in a development acceptance decision. */
export const DevelopmentStageSchema = z.enum(["same_batch", "held_in", "held_out"])

export type DevelopmentStage = z.infer<typeof DevelopmentStageSchema>

export const stageStopCode = {
  partial: "partial_stage",
  budget: "budget_stop",
  hard_failure: "hard_failure",
} as const

/** A report-only stage that must remain outside development acceptance. */
export const SealedReportStageSchema = z.literal("sealed_test")

export type SealedReportStage = z.infer<typeof SealedReportStageSchema>

/** All stages that an emitted trace or historical report may carry. */
export const TraceReportStageSchema = z.union([DevelopmentStageSchema, SealedReportStageSchema])

export type TraceReportStage = z.infer<typeof TraceReportStageSchema>
