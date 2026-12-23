import type { MeasurementPolicy, MeasurementPolicyV2 } from "../../measurement/policy.js"
import {
  WORST_CASE_MAXIMUM_PAIRS,
  worstCasePassProbability,
} from "../../measurement/tango-worst-case.js"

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

/**
 * One limitation for each criterion and pair count where a pass can occur more often than alpha
 * although the true difference does not meet the criterion. The text names the assumption of the
 * probability: a fixed set of cases can pass more often. Below the minimum pairs, no pass occurs.
 */
export function worstCasePassLimitations(
  policy: MeasurementPolicy,
  pairs: Readonly<{ held_in: readonly number[]; held_out: readonly number[] }>,
): readonly string[] {
  if (policy.schema !== "goppi.measurement_policy.v2") return []
  const { alpha, minimum_pairs: minimumPairs } = policy.fixed_horizon
  const improvement = policy.fixed_horizon.minimum_meaningful_improvement
  const margin = policy.fixed_horizon.non_inferiority_margin
  const criteria = [
    {
      name: "improvement",
      threshold: improvement,
      notMet: `the true improvement is not more than ${improvement}`,
      counts: pairs.held_in,
    },
    {
      name: "non-inferiority",
      threshold: -margin,
      notMet: `the true decrease is ${margin} or more`,
      counts: pairs.held_out,
    },
  ]
  return criteria.flatMap(({ name, threshold, notMet, counts }) =>
    [...new Set(counts)]
      .filter((count) => count >= minimumPairs)
      .flatMap((count) => {
        if (count > WORST_CASE_MAXIMUM_PAIRS)
          return [
            `The worst-case pass probability of the ${name} criterion was not calculated for ${count} pairs. The limit is ${WORST_CASE_MAXIMUM_PAIRS} pairs.`,
          ]
        const probability = worstCasePassProbability({ pairs: count, alpha, threshold })
        if (probability <= alpha) return []
        return [
          `With ${count} ${count === 1 ? "pair" : "pairs"} from a random sample of cases, the ${name} criterion can pass in up to ${percentRoundedUp(probability)} of evaluations when ${notMet}. The target is ${percent(alpha)}.`,
        ]
      }),
  )
}

function percent(probability: number): string {
  return `${Number((probability * 100).toPrecision(12))}%`
}

/** Three significant digits, rounded up because the text says "up to". */
function percentRoundedUp(probability: number): string {
  const percentage = probability * 100
  const unit = 10 ** (Math.floor(Math.log10(percentage)) - 2)
  return `${Number((Math.ceil(percentage / unit) * unit).toPrecision(3))}%`
}
