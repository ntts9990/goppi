const DIGEST_B = `sha256:${"b".repeat(64)}`
const CONDITION = `sha256:${"c".repeat(64)}`

export const DIGEST_A = `sha256:${"a".repeat(64)}`

type ObservationFixture = {
  readonly caseId: string
  readonly repeatIndex: number
  readonly variant: "baseline" | "candidate"
  readonly configDigest: string
  readonly value: boolean
}

export function createStableInput() {
  return {
    schema: "goppi.measurement_input.v1",
    profile: "stable",
    expected_repeats: 2,
    variants: { baseline: { config_digest: DIGEST_A }, candidate: { config_digest: DIGEST_B } },
    observations: [
      observation({
        caseId: "case-b",
        repeatIndex: 1,
        variant: "candidate",
        configDigest: DIGEST_B,
        value: true,
      }),
      observation({
        caseId: "case-a",
        repeatIndex: 0,
        variant: "baseline",
        configDigest: DIGEST_A,
        value: false,
      }),
      observation({
        caseId: "case-b",
        repeatIndex: 0,
        variant: "candidate",
        configDigest: DIGEST_B,
        value: false,
      }),
      observation({
        caseId: "case-a",
        repeatIndex: 1,
        variant: "baseline",
        configDigest: DIGEST_A,
        value: true,
      }),
      observation({
        caseId: "case-a",
        repeatIndex: 0,
        variant: "candidate",
        configDigest: DIGEST_B,
        value: true,
      }),
      observation({
        caseId: "case-b",
        repeatIndex: 1,
        variant: "baseline",
        configDigest: DIGEST_A,
        value: true,
      }),
      observation({
        caseId: "case-a",
        repeatIndex: 1,
        variant: "candidate",
        configDigest: DIGEST_B,
        value: true,
      }),
      observation({
        caseId: "case-b",
        repeatIndex: 0,
        variant: "baseline",
        configDigest: DIGEST_A,
        value: false,
      }),
    ],
  }
}

export function createExperimentalPolicy() {
  return {
    schema: "goppi.measurement_policy.v1" as const,
    profile: "experimental" as const,
    expected_repeats: 2,
    stable_claims: [
      "selection_validity",
      "data_completeness",
      "evaluation_reliability",
      "non_regression",
      "confirmation_readiness",
      "target_improvement",
      "catastrophe_absence",
    ] as const,
    primary_inference_repeat_index: 0 as const,
    confirmation: { mode: "disabled" as const },
    fixed_horizon: { alpha: 0.05, non_inferiority_margin: 0.05, minimum_pairs: 40 },
    completeness: { maximum_case_drop_rate: 0 },
    aa: { alpha: 0.05, minimum_splits: 20, minimum_agreement: 0.8 },
    sequential: {
      enabled: true as const,
      alpha: 0.05,
      null_id: "bounded-mean-null",
      max_observations: 200,
      max_cost_usd: 10,
      timeout_ms: 60_000,
    },
    family: {
      enabled: true as const,
      alpha: 0.05,
      maximum_hypotheses: 8,
      global_filtration_required: true as const,
    },
  }
}

function observation(fixture: ObservationFixture) {
  return {
    case_id: fixture.caseId,
    repeat_index: fixture.repeatIndex,
    variant: fixture.variant,
    config_digest: fixture.configDigest,
    condition_digest: CONDITION,
    outcome: { kind: "binary", value: fixture.value },
  }
}
