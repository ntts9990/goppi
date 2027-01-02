import { z } from "zod"

import type { RunResponseModel, RunSelectedModel } from "../contracts/response-model.js"
import { DevelopmentStageSchema } from "../contracts/stage.js"
import { EvaluationClassificationSchema } from "../lifecycle/classification.js"
import { runResponseModelLines, runSelectedModelLines } from "./response-model-text.js"

/**
 * The local execution evidence classification. `incomplete` and `improvement_observed` are
 * projections of a sealed `indeterminate` cycle. The sealed cycle classification does not change.
 */
export const LocalRunClassificationSchema = z.enum([
  ...EvaluationClassificationSchema.options,
  "incomplete",
  "improvement_observed",
])

export const ComparisonResultSchema = z.enum([
  "better",
  "worse",
  "not_worse",
  "unchanged",
  "inconclusive",
  "not_available",
])
export const RunOutcomeSchema = z.enum([
  ...LocalRunClassificationSchema.options,
  ...ComparisonResultSchema.options,
])

export type LocalRunClassification = z.infer<typeof LocalRunClassificationSchema>

/** The process exit code of `goppi gate` for each local execution evidence classification. */
export const LOCAL_RUN_QUALITY_EXIT_CODES = {
  screened: 0,
  confirmed: 0,
  indeterminate: 2,
  incomplete: 2,
  rejected: 3,
  improvement_observed: 4,
} as const satisfies Readonly<Record<LocalRunClassification, 0 | 2 | 3 | 4>>

export const LocalRunQualityExitCodeSchema = z.union([
  z.literal(0),
  z.literal(2),
  z.literal(3),
  z.literal(4),
])

export type LocalRunQualityExitCode = z.infer<typeof LocalRunQualityExitCodeSchema>

/**
 * The comparison result of a local run: one of three results, or `not_available`. It is not the
 * decision, and hard failures are a separate fact. One improvement rule decides both directions.
 * `better`: held-in met the rule and passed its screen, and the last evaluated stage shows a
 * positive difference. `worse`: held-in or the last evaluated stage meets the rule with the two
 * arms exchanged. `unchanged` is every other complete comparison.
 */
export const LocalRunComparisonResultSchema = z.enum([
  "better",
  "unchanged",
  "worse",
  "not_available",
])

export type LocalRunComparisonResult = z.infer<typeof LocalRunComparisonResultSchema>

/** Each reason, its comparison result, and the words that the human output shows. */
export const LOCAL_RUN_COMPARISON_RESULT_REASONS = {
  improvement_rule_met: {
    result: "better",
    text: "better (held-in passed its screen and met the improvement rule, and the last evaluated stage agrees; not confirmed)",
  },
  decline_rule_met: {
    result: "worse",
    text: "worse (the last evaluated stage meets the improvement rule with the two arms exchanged)",
  },
  held_in_decline_rule_met: {
    result: "worse",
    text: "worse (held-in meets the improvement rule with the two arms exchanged)",
  },
  no_observed_difference: {
    result: "unchanged",
    text: "unchanged (no observed difference; this is not proof of no difference)",
  },
  improvement_rule_met_not_screened: {
    result: "unchanged",
    text: "unchanged (held-in met the improvement rule, but it did not pass its screen; this is not proof of no difference)",
  },
  observed_better_rule_not_met: {
    result: "unchanged",
    text: "unchanged (observed better, but the improvement rule was not met; this is not proof of no difference)",
  },
  observed_better_too_few_pairs: {
    result: "unchanged",
    text: "unchanged (observed better, but held-in has fewer complete pairs than the minimum_pairs of the plan, so the improvement rule cannot be met; this is not proof of no difference)",
  },
  observed_better_held_in_not_evaluated: {
    result: "unchanged",
    text: "unchanged (observed better, but held-in was not evaluated, so the improvement rule was not read; this is not proof of no difference)",
  },
  observed_worse_rule_not_met: {
    result: "unchanged",
    text: "unchanged (observed worse, but the improvement rule was not met with the two arms exchanged; this is not proof of no difference)",
  },
  observed_worse_too_few_pairs: {
    result: "unchanged",
    text: "unchanged (observed worse, but each stage that the rule reads has fewer complete pairs than the minimum_pairs of the plan, so the rule cannot be met with the two arms exchanged; this is not proof of no difference)",
  },
  held_in_met_held_out_opposite: {
    result: "unchanged",
    text: "unchanged (held-in met the improvement rule, but held-out was observed worse; this is not proof of no difference)",
  },
  held_in_met_held_out_no_difference: {
    result: "unchanged",
    text: "unchanged (held-in met the improvement rule, but held-out shows no observed difference; this is not proof of no difference)",
  },
  evidence_incomplete: {
    result: "not_available",
    text: "not available (the evidence is incomplete)",
  },
  stage_closed: {
    result: "not_available",
    text: "not available (a stage closed before its evaluation)",
  },
  not_measured: {
    result: "not_available",
    text: "not available (no paired difference was measured)",
  },
  sealed_classification_applies: {
    result: "not_available",
    text: "not available (the sealed classification applies)",
  },
} as const satisfies Readonly<
  Record<string, Readonly<{ result: LocalRunComparisonResult; text: string }>>
>

export type LocalRunComparisonResultReason = keyof typeof LOCAL_RUN_COMPARISON_RESULT_REASONS

export const LocalRunComparisonResultReasonSchema = z.enum(
  Object.keys(LOCAL_RUN_COMPARISON_RESULT_REASONS) as [
    LocalRunComparisonResultReason,
    ...LocalRunComparisonResultReason[],
  ],
)

/**
 * The lines that show a comparison result. A hard failure is a separate fact: its line stands
 * next to the comparison result, so that a failed required condition never reads as `unchanged`.
 * The hard failure line does not need a comparison result. A `better` comparison result with
 * another classification gets one more line, because the comparison result is not the decision. So
 * does a `worse` comparison result with a classification whose exit code is 0. Model names that
 * can explain the comparison result stand directly below it.
 */
export function localRunComparisonLines(
  view: Readonly<{
    classification: LocalRunClassification
    comparison_result_reason?: LocalRunComparisonResultReason | undefined
    hard_failures?: readonly string[] | undefined
    response_model?: RunResponseModel | undefined
  }>,
  options: Readonly<{ nameEqualSets?: boolean }> = {},
): readonly string[] {
  const reason = view.comparison_result_reason
  const hardFailures = view.hard_failures ?? []
  return [
    ...(reason === undefined
      ? []
      : [`Comparison result: ${LOCAL_RUN_COMPARISON_RESULT_REASONS[reason].text}`]),
    ...runResponseModelLines(view.response_model, options),
    ...(hardFailures.length === 0
      ? []
      : [
          `Required conditions: failed (hard failures: ${hardFailures.join(", ")}); the comparison result does not change this rejection`,
        ]),
    ...(reason === "improvement_rule_met" && view.classification !== "improvement_observed"
      ? [
          `Decision: the classification is ${view.classification}, not improvement_observed. The comparison result is not the decision.`,
        ]
      : []),
    ...(reason !== undefined &&
    LOCAL_RUN_COMPARISON_RESULT_REASONS[reason].result === "worse" &&
    LOCAL_RUN_QUALITY_EXIT_CODES[view.classification] === 0
      ? [
          `Decision: the classification is ${view.classification}, with quality exit 0. The comparison result is not the decision.`,
        ]
      : []),
  ]
}

/**
 * The lines about the models that the harness selected. Callers place them after any plan-limit
 * stop lines so the stop notice and its factual explanation remain directly below the comparison
 * result.
 */
export function localRunSelectedModelLines(
  view: Readonly<{
    comparison_result_reason?: LocalRunComparisonResultReason | undefined
    response_model?: RunResponseModel | undefined
    selected_model?: RunSelectedModel | undefined
    /** Both views have it. Without it, a line about the selected models stays. */
    observed_change?: Parameters<typeof showsObservedComparison>[0] | undefined
  }>,
): readonly string[] {
  const reason = view.comparison_result_reason
  const hasResult =
    reason !== undefined && LOCAL_RUN_COMPARISON_RESULT_REASONS[reason].result !== "not_available"
  const compared =
    view.observed_change === undefined || showsObservedComparison(view.observed_change)
  return runSelectedModelLines(view.selected_model, {
    effect: hasResult ? "comparison result" : compared ? "observed change" : undefined,
    responseModel: view.response_model,
  })
}

/**
 * Whether a view says how the two arms compare. The comparison result does not tell this: it is
 * `not_available` for a `screened` or `confirmed` run and after a closed stage, and the view can still
 * show an observed change there. So a caution about the comparison follows the observed change.
 */
export function showsObservedComparison(
  observedChange: "better" | "worse" | "unchanged" | "incomplete" | "not_measured",
): boolean {
  return observedChange !== "incomplete" && observedChange !== "not_measured"
}

const PairCountSchema = z.number().int().nonnegative()

/**
 * The four outcomes of the complete primary pairs of one evaluated stage. A pair with a missing
 * arm is in none of the four. A stage without a complete pair has no entry, so no count is an
 * invented zero.
 */
const LocalRunStagePairOutcomesSchema = z
  .object({
    stage: DevelopmentStageSchema,
    planned_pairs: PairCountSchema,
    complete_pairs: PairCountSchema.min(1),
    both_failed: PairCountSchema,
    both_passed: PairCountSchema,
    fail_to_pass: PairCountSchema,
    pass_to_fail: PairCountSchema,
  })
  .strict()
  .readonly()
  .refine(
    (entry) =>
      entry.complete_pairs <= entry.planned_pairs &&
      entry.both_failed + entry.both_passed + entry.fail_to_pass + entry.pass_to_fail ===
        entry.complete_pairs,
    "the four pair outcomes must add up to the complete pairs of the stage",
  )

export const LocalRunPairOutcomesSchema = z.array(LocalRunStagePairOutcomesSchema).min(1).readonly()

export type LocalRunPairOutcomes = z.infer<typeof LocalRunPairOutcomesSchema>

/** The lines that show what the complete pairs of each stage did, baseline first. */
export function localRunPairOutcomeLines(
  outcomes: LocalRunPairOutcomes | undefined,
  context: Readonly<{
    observed_change: Parameters<typeof showsObservedComparison>[0]
    repeated: boolean
  }>,
): readonly string[] {
  if (outcomes === undefined) return []
  const readsLastStage = showsObservedComparison(context.observed_change)
  return [
    `Pair outcomes by stage (baseline to candidate; one pair per task${context.repeated ? ", repeat 0 only" : ""}):`,
    ...outcomes.map(
      (entry, index) =>
        `${entry.stage}: ${entry.complete_pairs} of ${entry.planned_pairs} pairs complete. Both failed: ${entry.both_failed}. Both passed: ${entry.both_passed}. Fail to pass: ${entry.fail_to_pass}. Pass to fail: ${entry.pass_to_fail}.${readsLastStage && index === outcomes.length - 1 ? " Observed change reads this stage." : ""}`,
    ),
  ]
}
