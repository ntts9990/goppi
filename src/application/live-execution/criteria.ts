import type {
  GateClaimPolicyPayload,
  GateClaimRequirement,
} from "../../evidence/gate-claim-policy.js"
import type { MeasurementPolicyV2 } from "../../measurement/policy.js"
import {
  largestDecreaseWithoutChange,
  leastPassingPairs,
} from "../../measurement/tango-least-pairs.js"
import { highestWorstCase, WORST_CASE_MAXIMUM_PAIRS } from "../../measurement/tango-worst-case.js"

export function declaredCriteria(policy: MeasurementPolicyV2, policyDigest: string) {
  return {
    primary_metric: policy.primary_metric.kind,
    minimum_meaningful_improvement: policy.fixed_horizon.minimum_meaningful_improvement,
    non_inferiority_margin: policy.fixed_horizon.non_inferiority_margin,
    alpha: policy.fixed_horizon.alpha,
    method: "paired_binary_score_v1" as const,
    measurement_policy_digest: policyDigest,
  }
}

export type DeclaredCriteria = ReturnType<typeof declaredCriteria>

export function formatDeclaredCriteria(criteria: DeclaredCriteria): readonly string[] {
  return [
    `Primary metric: ${criteria.primary_metric} (candidate minus baseline)`,
    `Minimum meaningful improvement: ${criteria.minimum_meaningful_improvement} (absolute rate difference)`,
    `Non-inferiority margin: ${criteria.non_inferiority_margin} (absolute rate difference)`,
    `One-sided alpha: ${criteria.alpha}; method: ${criteria.method} (nominal score interval)`,
    `Policy: ${criteria.measurement_policy_digest}`,
  ]
}

type SealedPlan = Readonly<{
  measurement_policy: MeasurementPolicyV2
  gate_policy: GateClaimPolicyPayload
}>

type SealedCriterion = Readonly<{
  name: string
  /** What a run shows when the criterion passes. */
  shows: string
  stage: string
  cases: number
  least: number
}>

/**
 * What the approved cases of a plan cannot show, in at most two lines. The first line names the
 * criteria that can never pass, or what the held-out cases show when no pair changes. The second
 * line names the highest risk that a criterion passes by chance, over every pair count that a run
 * can end with. Both criteria count, also when the gate policy does not require them.
 */
export function sealedPlanLimitations(
  plan: SealedPlan,
  approved: Readonly<{ held_in: number; held_out: number }>,
): readonly string[] {
  const { measurement_policy: policy } = plan
  const { minimum_pairs: minimum } = policy.fixed_horizon
  const least = leastPassingPairs(policy)
  const improvement: SealedCriterion = {
    name: "improvement",
    shows: "that the candidate is better",
    stage: "held-in",
    cases: approved.held_in,
    least: least.improvement,
  }
  const nonInferiority: SealedCriterion = {
    name: "non-inferiority",
    shows: "on the held-out cases that the candidate is not worse",
    stage: "held-out",
    cases: approved.held_out,
    least: least.non_inferiority,
  }
  const canPass = (criterion: SealedCriterion) =>
    criterion.cases >= Math.max(minimum, criterion.least)
  const never = [improvement, nonInferiority].filter((criterion) => !canPass(criterion))
  // A required improvement that can never pass ends each run before the held-out cases.
  const blocking = canPass(improvement)
    ? undefined
    : plan.gate_policy.required_claims.held_in.find(
        ({ claim_id }) => claim_id === "target_improvement",
      )
  const withoutChange = least.non_inferiority_without_change
  return [
    ...(never.length === 0
      ? noChangeLimitation(policy, approved.held_out, withoutChange)
      : neverPassLimitation(
          minimum,
          never,
          approved.held_out < withoutChange ? withoutChange : 0,
          blocking && answerWithoutImprovement(plan, approved.held_in, blocking),
        )),
    ...chanceLimitation(policy, {
      ended: false,
      pairs: canPass(improvement)
        ? Array.from({ length: approved.held_in - minimum + 1 }, (_, index) => minimum + index)
        : [],
      heldIn: approved.held_in,
      heldOut: blocking === undefined && canPass(nonInferiority) ? approved.held_out : 0,
    }),
  ]
}

type EndedStage = Readonly<{ planned_cases: number; complete_cases: number }>

/** The risk that a criterion passes by chance with the pairs of an ended run, in one line. */
export function worstCasePassLimitations(
  policy: MeasurementPolicyV2,
  stages: Readonly<{ held_in?: EndedStage | undefined; held_out?: EndedStage | undefined }>,
): readonly string[] {
  const [heldIn, heldOut] = [stages.held_in, stages.held_out].map((stage) =>
    stage !== undefined && stage.complete_cases >= policy.fixed_horizon.minimum_pairs
      ? stage
      : undefined,
  )
  return chanceLimitation(policy, {
    ended: true,
    pairs: heldIn === undefined ? [] : [heldIn.complete_cases],
    heldIn: heldIn?.planned_cases ?? 0,
    heldOut: heldOut?.planned_cases ?? 0,
  })
}

/** Perfect results pass these claims in each stage. A run ends in a stage that needs others. */
const PASSABLE_CLAIMS = ["catastrophe_absence", "data_completeness", "selection_validity"]

/**
 * The answer of a run with perfect results when a required improvement can never pass. It is
 * undefined when more cases give the same answer, because the gate needs another claim that never
 * passes.
 */
function answerWithoutImprovement(
  { measurement_policy: policy, gate_policy: gate }: SealedPlan,
  heldIn: number,
  improvement: GateClaimRequirement,
): "rejected" | "indeterminate" | undefined {
  const { same_batch, held_in } = gate.required_claims
  const canPass = (claims: readonly GateClaimRequirement[]) =>
    claims.every(({ claim_id }) => PASSABLE_CLAIMS.includes(claim_id))
  // With enough pairs, policy v2 reads improvement as failed. In all other cases, it is not measured.
  const failed = heldIn >= policy.fixed_horizon.minimum_pairs && canPass(same_batch)
  if (failed && improvement.effect === "disqualifying") return "rejected"
  const others = held_in.filter((claim) => claim !== improvement)
  return canPass([...same_batch, ...others]) ? "indeterminate" : undefined
}

function neverPassLimitation(
  minimum: number,
  criteria: readonly SealedCriterion[],
  neededWithoutChange: number,
  answer: string | undefined,
): readonly string[] {
  const sentences = criteria.map(({ name, stage, cases, least }) => {
    const reason =
      least > minimum ? ruleNeeds(least, "complete pairs") : `minimum_pairs is ${minimum}`
    return `The ${name} criterion can never pass: ${reason}, but only ${quantity(cases, `${stage} case`)} ${cases === 1 ? "is" : "are"} approved.`
  })
  if (neededWithoutChange > minimum)
    sentences.push(
      `With equal results, ${ruleNeeds(neededWithoutChange, "held-out cases for non-inferiority")}.`,
    )
  const lowest = Math.min(...criteria.map(({ cases }) => cases))
  const alternative = criteria.every(({ cases, least }) => cases >= least)
    ? ` A new plan with minimum_pairs ${lowest} or lower can also pass, but its evidence is weaker.`
    : ""
  return [
    `${sentences.join(" ")} Even with perfect results, a run of this plan cannot show ${criteria[0]?.shows}${answer === undefined ? "" : `, so the run answers ${answer}`}. Approve more cases and seal a new plan.${alternative}`,
  ]
}

/** What goppi can say when each pair has the same result in both arms. */
function noChangeLimitation(
  policy: MeasurementPolicyV2,
  cases: number,
  needed: number,
): readonly string[] {
  if (cases >= needed) return []
  const { alpha, non_inferiority_margin: margin } = policy.fixed_horizon
  const limit = roundedUp(largestDecreaseWithoutChange(cases, alpha))
  return [
    `If no held-out pair changes and no outcome is missing, goppi can say at most: not worse by more than ${points(limit)}. This plan allows a drop of ${points(percentage(margin))} (non_inferiority_margin), so ${quantity(cases, "held-out case")} with equal results cannot pass the non-inferiority criterion. For this margin, ${ruleNeeds(needed, "such cases")}. With better results, ${quantity(cases, "case")} can be enough.`,
  ]
}

/**
 * One line for the criteria that can pass more often than alpha although the true difference does
 * not meet them. The text names the assumption: a fixed set of cases can pass more often.
 *
 * `pairs` are the possible counts of complete held-in pairs. For non-inferiority, the planned
 * held-out cases count, because a missing outcome counts against the candidate: a run passes only
 * when it also passes with every outcome. Zero cases mean that no run can pass there.
 */
function chanceLimitation(
  policy: MeasurementPolicyV2,
  run: Readonly<{ ended: boolean; pairs: readonly number[]; heldIn: number; heldOut: number }>,
): readonly string[] {
  const { alpha, minimum_meaningful_improvement, non_inferiority_margin } = policy.fixed_horizon
  const tooMany = (count: number) => count > WORST_CASE_MAXIMUM_PAIRS
  const partly = run.pairs.some(tooMany)
  // A new minimum helps only if both stages can reach it and each count was calculated.
  const highestMinimum = run.ended || partly ? 0 : Math.min(run.heldIn, run.heldOut)
  const criteria = [
    {
      name: "improvement",
      threshold: minimum_meaningful_improvement,
      counts: run.pairs,
      describe: (pairs: number, probability: number) =>
        [
          improvementPairs(pairs, run, partly),
          `If the true improvement is ${points(percentage(minimum_meaningful_improvement))} or less, this criterion passes by chance in up to ${roundedUp(probability)}% of runs with ${quantity(pairs, "pair")}.`,
          // Outcomes that are missing only in later repeats do not change the answer.
          ...(run.ended || pairs === run.heldIn
            ? []
            : [
                `If a held-in outcome is missing${policy.expected_repeats > 1 ? " in the first repeat" : ""}, a run that is not paused answers incomplete or rejected, also when this criterion passes.`,
              ]),
          ...(pairs < highestMinimum
            ? [
                `In a new plan, a minimum_pairs above ${pairs} and up to ${highestMinimum} lowers this risk, but not necessarily to ${percentage(alpha)}% or less.`,
              ]
            : []),
        ].join(" "),
    },
    {
      name: "non-inferiority",
      threshold: -non_inferiority_margin,
      counts: run.heldOut === 0 ? [] : [run.heldOut],
      describe: (cases: number, probability: number) =>
        `If the true decrease is ${points(percentage(non_inferiority_margin))} or more, non-inferiority passes by chance in up to ${roundedUp(probability)}% of runs with ${quantity(cases, "held-out case")}.`,
    },
  ]
  const risks = criteria.flatMap(({ threshold, counts, describe }) => {
    const highest = highestWorstCase(
      counts.filter((count) => !tooMany(count)),
      { alpha, threshold },
    )
    return highest === undefined || highest.probability <= alpha
      ? []
      : [describe(highest.pairs, highest.probability)]
  })
  const [value, it] =
    risks.length === 1 ? ["This value assumes", "it"] : ["These values assume", "they"]
  const notCalculated = criteria.filter(({ counts }) => counts.some(tooMany))
  const sentences = [
    ...(risks.length === 0
      ? []
      : [
          `A criterion can pass by chance more often than the ${percentage(alpha)}% that this plan allows (alpha).`,
          ...risks,
          `${value} that the cases are a random sample. With a fixed set of cases, ${it} can be higher.`,
        ]),
    ...(notCalculated.length === 0
      ? []
      : [
          `Above ${WORST_CASE_MAXIMUM_PAIRS} pairs, goppi does not calculate how often ${notCalculated.map(({ name }) => name).join(" and ")} can pass by chance.`,
        ]),
  ]
  return sentences.length === 0 ? [] : [sentences.join(" ")]
}

/** Which complete held-in pairs the risk of improvement belongs to. */
function improvementPairs(
  pairs: number,
  run: Readonly<{ ended: boolean; pairs: readonly number[]; heldIn: number }>,
  partly: boolean,
): string {
  const from = `with ${quantity(pairs, "complete pair")} from its ${quantity(run.heldIn, "held-in case")}.`
  if (run.ended) return `For improvement, this run ended ${from}`
  // With one possible count, "the risk is highest" would sound like a warning against complete pairs.
  if (run.pairs.length === 1) return `Improvement can pass only if the run ends ${from}`
  return `For improvement${partly ? ` with at most ${WORST_CASE_MAXIMUM_PAIRS} pairs` : ""}, the risk is highest if the run ends ${from}`
}

/** Infinity is the result for a margin so close to 0 that no number of cases is enough. */
function ruleNeeds(least: number, noun: string): string {
  return Number.isFinite(least)
    ? `goppi's rule needs at least ${least} ${noun}`
    : `no number of ${noun} is enough for goppi's rule`
}

function quantity(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`
}

function points(value: number): string {
  return quantity(value, "percentage point")
}

function percentage(rate: number): number {
  return Number((rate * 100).toPrecision(12))
}

/** A percentage with three significant digits, rounded up because the text says "up to". */
function roundedUp(rate: number): number {
  const value = rate * 100
  const unit = 10 ** (Math.floor(Math.log10(value)) - 2)
  return Number((Math.ceil(value / unit) * unit).toPrecision(3))
}
