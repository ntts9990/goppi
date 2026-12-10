import { DevelopmentStageSchema } from "../../contracts/stage.js"
import { GATE_CLAIM_POLICY_SCHEMA } from "../../evidence/gate-claim-policy.js"
import { STABLE_PAIRED_BINARY_POLICY_DECLARATION } from "../../measurement/policy.js"

/** Authoring-only shape. Null choices are intentionally invalid under the core policy schemas. */
export function createPairedPlanPolicyWorksheet(expectedRepeats: number) {
  const declaration = STABLE_PAIRED_BINARY_POLICY_DECLARATION
  return {
    measurement_policy: {
      ...declaration,
      stable_claims: [...declaration.stable_claims],
      primary_metric: { ...declaration.primary_metric },
      confirmation: { ...declaration.confirmation },
      expected_repeats: expectedRepeats,
      fixed_horizon: {
        alpha: null,
        minimum_meaningful_improvement: null,
        non_inferiority_margin: null,
        minimum_pairs: null,
      },
      completeness: { maximum_case_drop_rate: null },
      aa: {
        alpha: null,
        max_false_fail_probability: null,
        minimum_splits: null,
        minimum_agreement: null,
      },
    },
    gate_policy: {
      schema: GATE_CLAIM_POLICY_SCHEMA,
      required_claims: Object.fromEntries(
        DevelopmentStageSchema.options.map((stage) => [stage, null]),
      ),
    },
  }
}
