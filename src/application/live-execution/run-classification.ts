import type { HardFailure } from "../../contracts/common.js"
import { pairedDelta, totalPairedBinary } from "../../measurement/fixed-horizon.js"
import type { PairedBinaryCounts } from "../../measurement/paired.js"
import type { MeasurementPolicyV2 } from "../../measurement/policy.js"
import { readImprovementRule } from "../../measurement/provider-claims.js"
import { aggregateCounts } from "../../report/aggregation.js"
import {
  LOCAL_RUN_COMPARISON_RESULT_REASONS,
  type LocalRunClassification,
  type LocalRunComparisonResult,
  type LocalRunComparisonResultReason,
  type LocalRunPairOutcomes,
} from "../local-run-classification.js"
import { isRepeatedLocalRunResult, type LocalRunResult } from "./run-store.js"

export type LocalRunObservedChange =
  | "better"
  | "worse"
  | "unchanged"
  | "incomplete"
  | "not_measured"

type LocalRunClassificationProjection = Readonly<{
  classification: LocalRunClassification
  missing: number
  partial: boolean
  observed_effect: LocalRunObservedEffect
  observed_change: LocalRunObservedChange
}>

export function projectLocalRunClassification(
  result: LocalRunResult,
): LocalRunClassificationProjection {
  const aggregate = aggregateRunCounts(result)
  const missing = isRepeatedLocalRunResult(result)
    ? aggregate.planned_primary_pairs - aggregate.primary_complete_pairs
    : aggregate.missing_units.total
  const partial = hasClosedPartialStage(result)
  const incomplete = missing > 0 || partial
  const observedEffect = latestObservedEffect(result)
  const observedChange = classifyObservedChange(incomplete, observedEffect)
  return {
    classification: classify(result, incomplete, observedChange),
    missing,
    partial,
    observed_effect: observedEffect,
    observed_change: observedChange,
  }
}

/**
 * Gives the comparison result of a run, and its hard failures as a separate fact. A hard failure
 * closes its stage, so such a run has no comparison result. The comparison result does not change
 * the rejection that a hard failure causes.
 */
export function projectLocalRunComparison(
  result: LocalRunResult,
  projection: LocalRunClassificationProjection,
  policy: MeasurementPolicyV2,
): Readonly<{
  comparison_result: LocalRunComparisonResult
  comparison_result_reason: LocalRunComparisonResultReason
  hard_failures: readonly HardFailure[]
}> {
  const reason = compare(result, projection, policy)
  return {
    comparison_result: LOCAL_RUN_COMPARISON_RESULT_REASONS[reason].result,
    comparison_result_reason: reason,
    hard_failures: hardFailures(result),
  }
}

/**
 * One improvement rule decides both directions. `better` needs three facts: held-in passed its
 * screen, held-in met the rule, and the last evaluated stage shows a positive difference. `worse`
 * needs held-in or the last evaluated stage to meet the same rule with the two arms exchanged; a
 * positive difference in the other stage does not cancel it. The rule is read from the paired
 * counts of a stage, before the sealed classification, so a gate policy that seals no improvement
 * claim cannot hide a decline, also not in a paused run. A sealed `rejected` is not `worse`: it
 * also covers an improvement claim that failed without a decline. When the rule was not met because
 * no stage that it reads has the minimum number of pairs, the reason says so.
 */
function compare(
  result: LocalRunResult,
  projection: LocalRunClassificationProjection,
  policy: MeasurementPolicyV2,
): LocalRunComparisonResultReason {
  if (projection.observed_change === "incomplete") return "evidence_incomplete"
  if (result.cycle.stage_artifacts.some((artifact) => artifact.status === "closed"))
    return "stage_closed"
  const last = lastMeasuredStage(result)
  if (last === undefined) return "not_measured"
  const counts = completeCaseCounts(last)
  if (meetsImprovementRule(exchangeArms(counts), policy)) return "decline_rule_met"
  const heldIn = evaluatedHeldInStage(result)
  const heldInCounts = heldIn === undefined ? undefined : completeCaseCounts(heldIn)
  if (heldInCounts !== undefined && meetsImprovementRule(exchangeArms(heldInCounts), policy))
    return "held_in_decline_rule_met"
  if (projection.classification === "screened" || projection.classification === "confirmed")
    return "sealed_classification_applies"
  const heldInMet = heldInCounts !== undefined && meetsImprovementRule(heldInCounts, policy)
  if (heldInMet && !passedScreen(heldIn)) return "improvement_rule_met_not_screened"
  const estimate = pairedDelta(counts)
  if (estimate > 0) {
    if (heldInMet) return "improvement_rule_met"
    if (heldInCounts === undefined) return "observed_better_held_in_not_evaluated"
    return hasTooFewPairs(heldInCounts, policy)
      ? "observed_better_too_few_pairs"
      : "observed_better_rule_not_met"
  }
  if (estimate < 0) {
    if (heldInMet) return "held_in_met_held_out_opposite"
    // One stage with enough pairs could have met the rule, so each stage must have too few.
    return [counts, heldInCounts ?? counts].every((stage) => hasTooFewPairs(stage, policy))
      ? "observed_worse_too_few_pairs"
      : "observed_worse_rule_not_met"
  }
  return heldInMet ? "held_in_met_held_out_no_difference" : "no_observed_difference"
}

function passedScreen(stage: EvaluatedStage | undefined): boolean {
  return stage?.decision.classification === "screened"
}

/**
 * The sealed held-in read of the improvement rule. A gate policy can leave it out of the screen;
 * then the sealed evidence has no such claim and this is false.
 */
function sealedHeldInClaimMet(heldIn: EvaluatedStage | undefined): boolean {
  return (
    heldIn?.measurement_receipt.signals.some(
      (signal) => signal.claim_id === "target_improvement" && signal.read === "pass",
    ) ?? false
  )
}

function meetsImprovementRule(counts: PairedBinaryCounts, policy: MeasurementPolicyV2): boolean {
  return (
    readImprovementRule({ counts, observed_pairs: totalPairedBinary(counts) }, policy) === "pass"
  )
}

/**
 * Whether the minimum number of pairs alone keeps a stage from the improvement rule. A stage without
 * a pair of pass or fail scores has another cause, such as scores of another type.
 */
function hasTooFewPairs(counts: PairedBinaryCounts, policy: MeasurementPolicyV2): boolean {
  const pairs = totalPairedBinary(counts)
  return pairs > 0 && pairs < policy.fixed_horizon.minimum_pairs
}

function exchangeArms(counts: PairedBinaryCounts): PairedBinaryCounts {
  return { ...counts, pass_fail: counts.fail_pass, fail_pass: counts.pass_fail }
}

function hardFailures(result: LocalRunResult): readonly HardFailure[] {
  const found = result.cycle.stage_artifacts.flatMap((artifact) =>
    artifact.status === "evaluated" ? artifact.evidence.hard_failures : artifact.hard_failures,
  )
  return [...new Set(found)].sort()
}

/**
 * `improvement_observed` needs three facts: the held-in stage passed its screen, its sealed claim
 * met the improvement rule, and the last evaluated stage also shows a positive paired difference.
 * A positive difference alone stays `indeterminate`, because an unscreened difference can be
 * noise. The comparison result of such a run is always `better`.
 */
function classify(
  result: LocalRunResult,
  incomplete: boolean,
  observedChange: LocalRunObservedChange,
): LocalRunClassification {
  if (result.cycle.classification !== "indeterminate") return result.cycle.classification
  if (incomplete) return "incomplete"
  const heldIn = evaluatedHeldInStage(result)
  return observedChange === "better" && passedScreen(heldIn) && sealedHeldInClaimMet(heldIn)
    ? "improvement_observed"
    : "indeterminate"
}

type EvaluatedStage = Extract<
  LocalRunResult["cycle"]["stage_artifacts"][number],
  { status: "evaluated" }
>

type LocalRunObservedEffect = ReturnType<typeof latestObservedEffect>

function latestObservedEffect(result: LocalRunResult) {
  const stage = lastMeasuredStage(result)
  if (stage === undefined) return { status: "not_measured" as const }
  return {
    status: "observed" as const,
    stage: stage.stage,
    complete_pairs: stage.measurement_receipt.missingness_sensitivity.complete_cases,
    estimate: pairedDelta(completeCaseCounts(stage)),
  }
}

/**
 * Counts the pair outcomes of each measured stage from its sealed receipt, in execution order. The
 * last entry is the stage that `observed_effect` reads. Undefined when no stage was measured.
 */
export function projectLocalRunPairOutcomes(
  result: LocalRunResult,
): LocalRunPairOutcomes | undefined {
  const outcomes = result.cycle.stage_artifacts.flatMap((artifact) => {
    if (artifact.status !== "evaluated") return []
    const { planned_cases, complete_cases } = artifact.measurement_receipt.missingness_sensitivity
    if (complete_cases === 0) return []
    const counts = completeCaseCounts(artifact)
    return [
      {
        stage: artifact.stage,
        planned_pairs: planned_cases,
        complete_pairs: complete_cases,
        both_failed: counts.fail_fail,
        both_passed: counts.pass_pass,
        fail_to_pass: counts.fail_pass,
        pass_to_fail: counts.pass_fail,
      },
    ]
  })
  return outcomes.length === 0 ? undefined : outcomes
}

function lastMeasuredStage(result: LocalRunResult): EvaluatedStage | undefined {
  const stage = result.cycle.stage_artifacts.findLast(
    (artifact) =>
      artifact.status === "evaluated" &&
      artifact.measurement_receipt.missingness_sensitivity.complete_cases > 0,
  )
  return stage?.status === "evaluated" ? stage : undefined
}

function completeCaseCounts(stage: EvaluatedStage): PairedBinaryCounts {
  return stage.measurement_receipt.missingness_sensitivity.counts.complete_case
}

function classifyObservedChange(
  incomplete: boolean,
  effect: LocalRunObservedEffect,
): LocalRunObservedChange {
  if (incomplete) return "incomplete"
  if (effect.status === "not_measured") return "not_measured"
  const estimate = effect.estimate
  if (estimate > 0) return "better"
  if (estimate < 0) return "worse"
  return "unchanged"
}

function evaluatedHeldInStage(result: LocalRunResult): EvaluatedStage | undefined {
  const stage = result.cycle.stage_artifacts.find(
    (artifact) => artifact.stage === "held_in" && artifact.status === "evaluated",
  )
  return stage?.status === "evaluated" ? stage : undefined
}

/**
 * Whether a finished run compared nothing: no finished stage has a complete pair, so the report
 * shows none. The reason of a stop does not matter, and a budget stop is no exception. A hard
 * failure is a result.
 */
export function comparedNothing(result: LocalRunResult): boolean {
  return result.cycle.stage_artifacts.every((artifact) =>
    artifact.status === "evaluated"
      ? artifact.measurement_receipt.accounting.primary_complete_pairs === 0
      : artifact.stop_receipt.reason !== "hard_failure",
  )
}

function aggregateRunCounts(result: LocalRunResult) {
  const evaluated: Parameters<typeof aggregateCounts>[0][number][] = []
  for (const artifact of result.cycle.stage_artifacts)
    if (artifact.status === "evaluated") evaluated.push(artifact)
  return aggregateCounts(evaluated)
}

function hasClosedPartialStage(result: LocalRunResult): boolean {
  return result.cycle.stage_artifacts.some(
    (artifact) => artifact.status === "closed" && artifact.stop_receipt.reason === "partial",
  )
}
