import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"

import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { DocumentVersionError } from "../../src/measurement/document-version.js"
import {
  calculateMeasurementPolicyDigest,
  canonicalMeasurementPolicy,
  MeasurementPolicySchema,
  MeasurementPolicyV2Schema,
  parseMeasurementPolicy,
} from "../../src/measurement/policy.js"
import { measureStableBinary } from "../../src/measurement/provider.js"
import { createProviderFixture } from "./fixed-horizon-fixtures.js"

const PRIMARY_METRIC = {
  kind: "paired_binary_task_success_rate",
  success_source: "independent_verifier",
  analysis_unit: "case",
  contrast: "candidate_minus_baseline",
} as const

describe("declared measurement policy contracts", () => {
  it("refuses removed measurement policy v1 with VERSION_NOT_READ and guidance", () => {
    const v1 = {
      schema: "goppi.measurement_policy.v1",
      profile: "stable",
      expected_repeats: 1,
      stable_claims: createProviderFixture().request.policy.stable_claims,
      primary_inference_repeat_index: 0,
      confirmation: { mode: "disabled" },
      fixed_horizon: { alpha: 0.05, non_inferiority_margin: 0.1, minimum_pairs: 40 },
      completeness: { maximum_case_drop_rate: 0 },
      aa: { alpha: 0.05, minimum_splits: 20, minimum_agreement: 0.8 },
    }

    expect(MeasurementPolicySchema.safeParse(v1).success).toBe(false)
    expect(() => parseMeasurementPolicy(v1)).toThrow(DocumentVersionError)
    expect(() => parseMeasurementPolicy(v1)).toThrow(/goppi\.measurement_policy\.v1/)
    expect(() => canonicalMeasurementPolicy(v1)).toThrow(DocumentVersionError)
    expect(() => calculateMeasurementPolicyDigest(v1)).toThrow(DocumentVersionError)
    try {
      parseMeasurementPolicy(v1)
    } catch (error) {
      expect(error).toMatchObject({
        code: "VERSION_NOT_READ",
        version: "goppi.measurement_policy.v1",
        remediation: "Read the run with goppi 0.0.6. For a new test, write the new policy.",
      })
    }
  })

  it("accepts only the exact stable v2 shape with disabled confirmation", () => {
    const policy = declaredPolicy()

    expect(MeasurementPolicyV2Schema.safeParse(policy).success).toBe(true)
    expect(MeasurementPolicySchema.safeParse(policy).success).toBe(true)
    expect(
      MeasurementPolicyV2Schema.safeParse({ ...policy, primary_metric: "success_rate" }).success,
    ).toBe(false)
    expect(
      MeasurementPolicyV2Schema.safeParse({ ...policy, primary_metric: undefined }).success,
    ).toBe(false)
    expect(MeasurementPolicyV2Schema.safeParse({ ...policy, undeclared: true }).success).toBe(false)
    expect(
      MeasurementPolicyV2Schema.safeParse({
        ...policy,
        confirmation: { mode: "enabled" },
      }).success,
    ).toBe(false)
  })

  it.each([0, 0.5, 1, 1e-20])("rejects invalid or unrepresentable alpha %s", (alpha) => {
    const policy = declaredPolicy({ alpha })

    expect(MeasurementPolicyV2Schema.safeParse(policy).success).toBe(false)
  })

  it("rejects out-of-range effects, nonpositive pairs, and a nonprimary repeat", () => {
    const policy = declaredPolicy()

    for (const fixed_horizon of [
      { ...policy.fixed_horizon, minimum_meaningful_improvement: 0 },
      { ...policy.fixed_horizon, minimum_meaningful_improvement: 1 },
      { ...policy.fixed_horizon, non_inferiority_margin: 0 },
      { ...policy.fixed_horizon, non_inferiority_margin: 1 },
      { ...policy.fixed_horizon, minimum_pairs: 0 },
    ]) {
      expect(MeasurementPolicyV2Schema.safeParse({ ...policy, fixed_horizon }).success).toBe(false)
    }
    expect(
      MeasurementPolicyV2Schema.safeParse({
        ...policy,
        primary_inference_repeat_index: 1,
      }).success,
    ).toBe(false)
  })

  it("preserves the pinned v2 canonical bytes, digest domain, and declared effect bindings", () => {
    const policy = declaredPolicy()

    expect(canonicalMeasurementPolicy(policy)).toBe(
      '{"aa":{"alpha":0.05,"minimum_agreement":0.8,"minimum_splits":20},"completeness":{"maximum_case_drop_rate":0},"confirmation":{"mode":"disabled"},"expected_repeats":1,"fixed_horizon":{"alpha":0.025,"minimum_meaningful_improvement":0.05,"minimum_pairs":40,"non_inferiority_margin":0.1},"primary_inference_repeat_index":0,"primary_metric":{"analysis_unit":"case","contrast":"candidate_minus_baseline","kind":"paired_binary_task_success_rate","success_source":"independent_verifier"},"profile":"stable","schema":"goppi.measurement_policy.v2","stable_claims":["catastrophe_absence","confirmation_readiness","data_completeness","evaluation_reliability","non_regression","selection_validity","target_improvement"]}',
    )
    expect(calculateMeasurementPolicyDigest(policy)).toBe(
      "sha256:f72ac67d6dab48949a0e02af25fc1a1e114ed626b187fd324b86605c843769fa",
    )
    expect(
      calculateMeasurementPolicyDigest(declaredPolicy({ minimumMeaningfulImprovement: 0.06 })),
    ).not.toBe(calculateMeasurementPolicyDigest(policy))
    expect(calculateMeasurementPolicyDigest(declaredPolicy({ margin: 0.2 }))).not.toBe(
      calculateMeasurementPolicyDigest(policy),
    )
  })
})

describe("v2 provider canonical byte invariance", () => {
  it.each([
    ["held_in", "4271cd4a709f175aad18f464af27febe4645faadab3ba2f36fc39d527b74fb9e"],
    ["held_out", "c233eebba7e045f14ebc72de7b71ea23b78be7fa9d2d7544b9746a16622d3333"],
  ] as const)("preserves the canonical %s result bytes for policy v2", (stage, expectedDigest) => {
    const result = measureStableBinary(
      declaredFixture(
        Array.from({ length: 80 }, () => [true, true] as const),
        { stage },
      ),
    )

    expect(createHash("sha256").update(canonicalJson(result)).digest("hex")).toBe(expectedDigest)
  })
})

describe("declared held-in measurement", () => {
  const goldenPairs = [
    ...Array.from({ length: 18 }, () => [false, false] as const),
    ...Array.from({ length: 12 }, () => [false, true] as const),
    ...Array.from({ length: 2 }, () => [true, false] as const),
    ...Array.from({ length: 18 }, () => [true, true] as const),
  ]

  it("applies the independently pinned nominal Tango lower bound", () => {
    const result = declaredResult(goldenPairs, { minimumMeaningfulImprovement: 0.05 })
    const claim = targetClaim(result)
    const signal = result.signals.find((item) => item.claim_id === "target_improvement")

    expect(claim?.read).toBe("pass")
    expect(claim?.evidence).toMatchObject({
      kind: "interval",
      estimate: 0.2,
      level: 0.95,
      low: expect.closeTo(0.061112406186344, 12),
      high: expect.closeTo(0.344708748282149, 12),
    })
    expect(signal).toMatchObject({
      kind: "interval",
      method: "paired_binary_score_v1",
      estimand: "candidate_minus_baseline_binary_success_rate",
      two_sided_level: 0.95,
      one_sided_confidence: 0.975,
      direction: "lower",
    })
  })

  it("uses strict lower-bound comparison and does not add a discordance screen", () => {
    const independentLow = 0.061112406186344
    const actualLow = intervalEvidence(
      declaredResult(goldenPairs, { minimumMeaningfulImprovement: independentLow }),
    ).low

    expect(
      targetClaim(declaredResult(goldenPairs, { minimumMeaningfulImprovement: actualLow }))?.read,
    ).toBe("fail")
    expect(
      targetClaim(declaredResult(goldenPairs, { minimumMeaningfulImprovement: actualLow - 1e-12 }))
        ?.read,
    ).toBe("pass")
  })

  it("requires the declared primary sample size even when the point estimate is positive", () => {
    const result = declaredResult(goldenPairs, {
      minimumMeaningfulImprovement: 0.01,
      minimumPairs: 51,
    })

    expect(targetClaim(result)?.read).toBe("not_measured")
  })

  it("keeps held-in independent of the non-inferiority threshold", () => {
    const strictNi = declaredResult(goldenPairs, { margin: 0.01 })
    const looseNi = declaredResult(goldenPairs, { margin: 0.9 })

    expect(targetClaim(strictNi)).toEqual(targetClaim(looseNi))
  })

  it("uses only repeat zero for the interval decision", () => {
    const base = declaredFixture(goldenPairs, { expectedRepeats: 2 })
    const laterPairs = goldenPairs.map(([baseline], index) => [baseline, index % 2 === 0] as const)
    const withLater = addRepeat(base, laterPairs)
    const alternative = addRepeat(
      base,
      laterPairs.map(([baseline, candidate]) => [baseline, !candidate]),
    )

    const first = measureStableBinary(withLater)
    const second = measureStableBinary(alternative)

    expect(targetClaim(second)).toEqual(targetClaim(first))
    expect(second.accounting.all_complete_pairs).toBe(first.accounting.all_complete_pairs)
  })

  it("keeps held-out non-inferiority independent of the meaningful threshold", () => {
    const lowThreshold = declaredResult(goldenPairs, {
      stage: "held_out",
      minimumMeaningfulImprovement: 0.01,
    })
    const highThreshold = declaredResult(goldenPairs, {
      stage: "held_out",
      minimumMeaningfulImprovement: 0.9,
    })

    expect(nonRegressionClaim(highThreshold)).toEqual(nonRegressionClaim(lowThreshold))
    expect(nonRegressionClaim(highThreshold)?.read).toBe("pass")
  })
})

type DeclaredOptions = Readonly<{
  alpha?: number
  minimumMeaningfulImprovement?: number
  minimumPairs?: number
  margin?: number
  expectedRepeats?: number
  stage?: "held_in" | "held_out"
}>

function declaredPolicy(options: DeclaredOptions = {}) {
  const v1 = createProviderFixture().request.policy
  return {
    ...v1,
    schema: "goppi.measurement_policy.v2" as const,
    expected_repeats: options.expectedRepeats ?? 1,
    primary_metric: PRIMARY_METRIC,
    fixed_horizon: {
      alpha: options.alpha ?? 0.025,
      minimum_meaningful_improvement: options.minimumMeaningfulImprovement ?? 0.05,
      non_inferiority_margin: options.margin ?? 0.1,
      minimum_pairs: options.minimumPairs ?? 40,
    },
  }
}

function declaredFixture(
  pairs: readonly (readonly [boolean, boolean])[],
  options: DeclaredOptions = {},
) {
  const fixture = createProviderFixture({
    stage: options.stage ?? "held_in",
    pairs,
    ...(options.minimumPairs === undefined ? {} : { minimumPairs: options.minimumPairs }),
    ...(options.margin === undefined ? {} : { margin: options.margin }),
  })
  return {
    ...fixture,
    request: {
      ...fixture.request,
      input: {
        ...fixture.request.input,
        expected_repeats: options.expectedRepeats ?? 1,
      },
      policy: declaredPolicy(options),
    },
  }
}

function declaredResult(
  pairs: readonly (readonly [boolean, boolean])[],
  options: DeclaredOptions = {},
) {
  return measureStableBinary(declaredFixture(pairs, options))
}

function addRepeat(
  fixture: ReturnType<typeof declaredFixture>,
  pairs: readonly (readonly [boolean, boolean])[],
) {
  const primary = fixture.request.input.observations
  const later = primary.map((observation, index) => ({
    ...observation,
    repeat_index: 1,
    outcome: {
      kind: "binary" as const,
      value: pairs[Math.floor(index / 2)]?.[observation.variant === "baseline" ? 0 : 1] ?? false,
    },
  }))
  return {
    ...fixture,
    request: {
      ...fixture.request,
      input: { ...fixture.request.input, observations: [...primary, ...later] },
    },
  }
}

function targetClaim(result: ReturnType<typeof measureStableBinary>) {
  return result.measurement.claims.find((claim) => claim.claim_id === "target_improvement")
}

function nonRegressionClaim(result: ReturnType<typeof measureStableBinary>) {
  return result.measurement.claims.find((claim) => claim.claim_id === "non_regression")
}

function intervalEvidence(result: ReturnType<typeof measureStableBinary>) {
  const evidence = targetClaim(result)?.evidence
  if (evidence?.kind !== "interval") throw new TypeError("expected interval evidence")
  return evidence
}
