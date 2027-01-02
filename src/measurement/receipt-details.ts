import { z } from "zod"

import { CONFIRMATION_READINESS_REASONS } from "./confirmation-readiness.js"
import { pairedDelta, totalPairedBinary } from "./fixed-horizon.js"

const NonnegativeCountSchema = z.number().int().nonnegative()

const PairedBinaryCountsSchema = z
  .object({
    fail_fail: NonnegativeCountSchema,
    fail_pass: NonnegativeCountSchema,
    pass_fail: NonnegativeCountSchema,
    pass_pass: NonnegativeCountSchema,
  })
  .strict()
  .readonly()

const MissingUnitCountsSchema = z
  .object({
    total: NonnegativeCountSchema,
    baseline: NonnegativeCountSchema,
    candidate: NonnegativeCountSchema,
    by_reason: z
      .object({
        infra: NonnegativeCountSchema,
        verifier_infra: NonnegativeCountSchema,
        exhausted_retries: NonnegativeCountSchema,
        not_started: NonnegativeCountSchema,
        unplanned_image: z.int().positive().optional(),
        abstained: z.int().positive().optional(),
      })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly()
  .superRefine((counts, context) => {
    const armTotal = counts.baseline + counts.candidate
    const reasonTotal = Object.values(counts.by_reason).reduce<number>(
      (sum, count) => sum + (count ?? 0),
      0,
    )
    if (counts.total !== armTotal || counts.total !== reasonTotal) {
      context.addIssue({ code: "custom", message: "missing unit counts do not balance" })
    }
  })

const EndpointFailureCountsSchema = z
  .object({
    total: NonnegativeCountSchema,
    baseline: NonnegativeCountSchema,
    candidate: NonnegativeCountSchema,
    by_reason: z
      .object({
        agent_timeout: NonnegativeCountSchema,
        agent_budget: NonnegativeCountSchema,
        // Omitted while zero, so a receipt sealed before the reason existed still parses and
        // keeps its digest; present means at least one unit, so each count has one encoding.
        agent_build: z.int().positive().optional(),
        agent_answer: z.number().int().positive().optional(),
      })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly()
  .superRefine((counts, context) => {
    const armTotal = counts.baseline + counts.candidate
    const reasonTotal =
      counts.by_reason.agent_timeout +
      counts.by_reason.agent_budget +
      (counts.by_reason.agent_build ?? 0) +
      (counts.by_reason.agent_answer ?? 0)
    if (counts.total !== armTotal || counts.total !== reasonTotal) {
      context.addIssue({ code: "custom", message: "endpoint failure counts do not balance" })
    }
  })

export const MeasurementAccountingSchema = z
  .object({
    unique_cases: NonnegativeCountSchema,
    planned_primary_pairs: NonnegativeCountSchema,
    primary_complete_pairs: NonnegativeCountSchema,
    all_complete_pairs: NonnegativeCountSchema,
    variant_attempts: NonnegativeCountSchema.nullable(),
    missing_units: MissingUnitCountsSchema,
    endpoint_failures: EndpointFailureCountsSchema,
  })
  .strict()
  .readonly()
  .superRefine((accounting, context) => {
    if (
      accounting.planned_primary_pairs !== accounting.unique_cases ||
      accounting.primary_complete_pairs > accounting.planned_primary_pairs ||
      accounting.all_complete_pairs < accounting.primary_complete_pairs
    ) {
      context.addIssue({ code: "custom", message: "measurement accounting is incoherent" })
    }
  })

const ScoreIntervalSchema = z
  .object({
    estimate: z.number().finite().gte(-1).lte(1),
    level: z.number().gt(0).lt(1),
    low: z.number().finite().gte(-1).lte(1),
    high: z.number().finite().gte(-1).lte(1),
  })
  .strict()
  .readonly()
  .refine((interval) => interval.low <= interval.estimate && interval.estimate <= interval.high, {
    message: "score interval does not contain its estimate",
  })

export const MissingnessSensitivityReceiptSchema = z
  .object({
    planned_cases: NonnegativeCountSchema,
    complete_cases: NonnegativeCountSchema,
    counts: z
      .object({
        complete_case: PairedBinaryCountsSchema,
        candidate_worst_baseline_best: PairedBinaryCountsSchema,
        candidate_best_baseline_worst: PairedBinaryCountsSchema,
      })
      .strict()
      .readonly(),
    missingness: z
      .object({
        baseline_missing: NonnegativeCountSchema,
        candidate_missing: NonnegativeCountSchema,
        baseline_missing_rate: z.number().gte(0).lte(1),
        candidate_missing_rate: z.number().gte(0).lte(1),
        arm_missing_rate_difference: z.number().gte(-1).lte(1),
        absolute_arm_missing_rate_difference: z.number().gte(0).lte(1),
      })
      .strict()
      .readonly(),
    worst_case_interval: ScoreIntervalSchema.nullable(),
    confirmation_eligible: z.boolean(),
    reasons: z
      .array(
        z.enum([
          "arm_missing_rate_difference_exceeds_limit",
          "worst_case_non_inferiority_not_established",
        ]),
      )
      .readonly(),
  })
  .strict()
  .readonly()
  .superRefine((result, context) => {
    const complete = result.counts.complete_case
    const worst = result.counts.candidate_worst_baseline_best
    const best = result.counts.candidate_best_baseline_worst
    const missing = result.missingness
    const incompleteCases = result.planned_cases - result.complete_cases
    if (result.complete_cases > result.planned_cases) {
      coherenceIssue(context, "complete cases exceed planned cases")
    }
    if (totalPairedBinary(complete) !== result.complete_cases) {
      coherenceIssue(context, "complete-case count total must equal complete cases")
    }
    if (totalPairedBinary(worst) !== result.planned_cases) {
      coherenceIssue(context, "candidate-worst count total must equal planned cases")
    }
    if (totalPairedBinary(best) !== result.planned_cases) {
      coherenceIssue(context, "candidate-best count total must equal planned cases")
    }
    if (
      missing.baseline_missing > result.planned_cases ||
      missing.candidate_missing > result.planned_cases
    ) {
      coherenceIssue(context, "arm missing counts cannot exceed planned cases")
    }
    if (
      Math.max(missing.baseline_missing, missing.candidate_missing) > incompleteCases ||
      incompleteCases > missing.baseline_missing + missing.candidate_missing
    ) {
      coherenceIssue(context, "arm missing counts must cover incomplete planned cases")
    }
    const baselineRate =
      result.planned_cases === 0 ? 0 : missing.baseline_missing / result.planned_cases
    const candidateRate =
      result.planned_cases === 0 ? 0 : missing.candidate_missing / result.planned_cases
    if (missing.baseline_missing_rate !== baselineRate) {
      coherenceIssue(context, "baseline missing rate must match its count")
    }
    if (missing.candidate_missing_rate !== candidateRate) {
      coherenceIssue(context, "candidate missing rate must match its count")
    }
    const armDifference = candidateRate - baselineRate
    if (missing.arm_missing_rate_difference !== armDifference) {
      coherenceIssue(context, "arm missing-rate difference must match arm rates")
    }
    if (missing.absolute_arm_missing_rate_difference !== Math.abs(armDifference)) {
      coherenceIssue(
        context,
        "absolute arm missing-rate difference must match the signed difference",
      )
    }
    if (!containsCounts(worst, complete) || !containsCounts(best, complete)) {
      coherenceIssue(context, "extreme-imputation tables must contain every complete-case cell")
    }
    if (worst.fail_pass !== complete.fail_pass) {
      coherenceIssue(context, "candidate-worst fail-pass count must equal the complete-case count")
    }
    if (best.pass_fail !== complete.pass_fail) {
      coherenceIssue(context, "candidate-best pass-fail count must equal the complete-case count")
    }
    if (baselineSuccesses(worst) - baselineSuccesses(best) !== missing.baseline_missing) {
      coherenceIssue(context, "baseline success extremes must match baseline missing count")
    }
    if (candidateSuccesses(best) - candidateSuccesses(worst) !== missing.candidate_missing) {
      coherenceIssue(context, "candidate success extremes must match candidate missing count")
    }
    if (result.worst_case_interval === null) {
      if (result.confirmation_eligible || result.reasons.length !== 0)
        coherenceIssue(context, "Unmeasured interval cannot support a gate decision")
    } else if (result.worst_case_interval.estimate !== pairedDelta(worst)) {
      coherenceIssue(context, "worst-case interval estimate must match candidate-worst counts")
    }
  })

type PairedBinaryCounts = z.infer<typeof PairedBinaryCountsSchema>

function containsCounts(container: PairedBinaryCounts, contained: PairedBinaryCounts): boolean {
  return (
    container.fail_fail >= contained.fail_fail &&
    container.fail_pass >= contained.fail_pass &&
    container.pass_fail >= contained.pass_fail &&
    container.pass_pass >= contained.pass_pass
  )
}

function baselineSuccesses(counts: PairedBinaryCounts): number {
  return counts.pass_fail + counts.pass_pass
}

function candidateSuccesses(counts: PairedBinaryCounts): number {
  return counts.fail_pass + counts.pass_pass
}

function coherenceIssue(context: z.RefinementCtx, message: string): void {
  context.addIssue({ code: "custom", message })
}

export const ConfirmationReadinessReceiptSchema = z
  .object({
    read: z.enum(["pass", "not_measured"]),
    reasons: z.array(z.enum(CONFIRMATION_READINESS_REASONS)).readonly(),
    power_guaranteed: z.literal(false),
  })
  .strict()
  .readonly()
