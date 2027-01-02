import type { HardFailure } from "../../src/contracts/common.js"
import type { DevelopmentStage } from "../../src/contracts/stage.js"

const BASELINE_DIGEST = `sha256:${"a".repeat(64)}`
const CANDIDATE_DIGEST = `sha256:${"b".repeat(64)}`
const CONDITION_DIGEST = `sha256:${"c".repeat(64)}`

type ProviderFixtureOptions = Readonly<{
  stage?: DevelopmentStage
  pairs?: readonly (readonly [baseline: boolean, candidate: boolean])[]
  expectedCaseIds?: readonly string[]
  minimumPairs?: number
  margin?: number
  hardFailures?: readonly HardFailure[]
  candidatePredeclared?: boolean
}>

export function createProviderFixture(options: ProviderFixtureOptions = {}) {
  const pairs = options.pairs ?? Array.from({ length: 80 }, () => [true, true] as const)
  const caseIds = pairs.map((_, index) => `case-${String(index).padStart(3, "0")}`)
  return {
    stage: options.stage ?? "held_out",
    expected_case_ids: options.expectedCaseIds ?? caseIds,
    hard_failures: options.hardFailures ?? [],
    candidate_predeclared: options.candidatePredeclared ?? true,
    request: {
      input: {
        schema: "goppi.measurement_input.v1" as const,
        profile: "stable" as const,
        expected_repeats: 1,
        variants: {
          baseline: { config_digest: BASELINE_DIGEST },
          candidate: { config_digest: CANDIDATE_DIGEST },
        },
        observations: pairs.flatMap(([baseline, candidate], index) => [
          observation(caseIds[index] ?? "fixture-missing", "baseline", BASELINE_DIGEST, baseline),
          observation(
            caseIds[index] ?? "fixture-missing",
            "candidate",
            CANDIDATE_DIGEST,
            candidate,
          ),
        ]),
      },
      policy: {
        schema: "goppi.measurement_policy.v2" as const,
        profile: "stable" as const,
        expected_repeats: 1,
        stable_claims: [
          "catastrophe_absence",
          "target_improvement",
          "non_regression",
          "confirmation_readiness",
          "evaluation_reliability",
          "data_completeness",
          "selection_validity",
        ] as const,
        primary_metric: {
          kind: "paired_binary_task_success_rate" as const,
          success_source: "independent_verifier" as const,
          analysis_unit: "case" as const,
          contrast: "candidate_minus_baseline" as const,
        },
        primary_inference_repeat_index: 0 as const,
        confirmation: { mode: "disabled" as const },
        fixed_horizon: {
          alpha: 0.05,
          minimum_meaningful_improvement: 0.05,
          non_inferiority_margin: options.margin ?? 0.1,
          minimum_pairs: options.minimumPairs ?? 40,
        },
        completeness: { maximum_case_drop_rate: 0 },
        aa: { alpha: 0.05, minimum_splits: 20, minimum_agreement: 0.8 },
      },
    },
  }
}

function observation(
  caseId: string,
  variant: "baseline" | "candidate",
  configDigest: string,
  value: boolean,
) {
  return {
    case_id: caseId,
    repeat_index: 0,
    variant,
    config_digest: configDigest,
    condition_digest: CONDITION_DIGEST,
    outcome: { kind: "binary" as const, value },
  }
}
