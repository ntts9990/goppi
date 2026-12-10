import type { MeasurementPolicyV2 } from "../../measurement/policy.js"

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
