import { describe, expect, it } from "vitest"

import { tangoScoreInterval } from "../../src/measurement/fixed-horizon.js"
import { MeasurementPolicyV2Schema } from "../../src/measurement/policy.js"
import { diagnoseTangoDesign } from "../../src/measurement/tango-design.js"

const REQUEST_SCHEMA = "goppi.tango_design_request.v1" as const
const Z_95 = 1.6448536269514722

type FixedHorizon = Readonly<{
  alpha: number
  minimum_meaningful_improvement: number
  non_inferiority_margin: number
  minimum_pairs: number
}>

type Design = Readonly<{
  planned_cases: number
  discordance_probability: number
  effect: number
  fixed_horizon: FixedHorizon
}>

describe("Tango design diagnostics", () => {
  it("returns the exact separated-stage contract and false authority", () => {
    const inputDesign = design({
      planned_cases: 40,
      discordance_probability: 0,
      effect: 0,
      fixed_horizon: fixedHorizon({
        minimum_meaningful_improvement: 0.05,
        non_inferiority_margin: 0.1,
        minimum_pairs: 40,
      }),
    })

    const result = diagnoseTangoDesign({ schema: REQUEST_SCHEMA, designs: [inputDesign] })

    expect(result).toEqual({
      schema: "goppi.tango_design_diagnostics.v1",
      scope: "policy_v2_tango_criteria_with_information_floor_only",
      method: "finite_binomial_mixture_existing_tango_score_rule",
      assumptions: [
        "independent_identically_distributed_complete_primary_pairs",
        "fixed_horizon",
        "specified_discordance_and_effect",
        "stages_considered_separately",
      ],
      limitations: [
        "not_empirical_aa_calibration",
        "not_full_gate_power",
        "not_joint_stage_success_probability",
        "no_missingness_or_repeat_dependence_model",
        "no_independence_or_customer_effect_evidence",
        "nominal_score_rule_not_exact_size_guaranteed",
        "boundary_probability_not_composite_null_maximum",
      ],
      authority: {
        confirmation_authorized: false,
        merge_authorized: false,
        revert_authorized: false,
      },
      diagnostics: [
        {
          design: inputDesign,
          information_floor_met: true,
          target_improvement: {
            stage: "held_in",
            threshold: 0.05,
            probability_at_specified_effect: 0,
            null_boundary: {
              status: "outside_discordance_support",
              effect: 0.05,
              probability: null,
            },
          },
          non_inferiority: {
            stage: "held_out",
            threshold: -0.1,
            probability_at_specified_effect: 1,
            null_boundary: {
              status: "outside_discordance_support",
              effect: -0.1,
              probability: null,
            },
          },
        },
      ],
    })
  })

  it.each([
    design({ planned_cases: 5, discordance_probability: 0.6, effect: 0.3 }),
    design({ planned_cases: 5, discordance_probability: 0.6, effect: -0.3 }),
    design({ planned_cases: 6, discordance_probability: 0.7, effect: 0 }),
    design({ planned_cases: 7, discordance_probability: 1, effect: 1 }),
    design({ planned_cases: 7, discordance_probability: 1, effect: 0 }),
    design({ planned_cases: 7, discordance_probability: 1, effect: -1 }),
  ])("matches the independent constrained-nuisance sequence oracle for %#", (inputDesign) => {
    const point = diagnose(inputDesign)
    const expected = enumerateStageProbabilities(inputDesign)

    expect(point.target_improvement.probability_at_specified_effect).toBeCloseTo(
      expected.targetSpecified,
      13,
    )
    expect(point.non_inferiority.probability_at_specified_effect).toBeCloseTo(
      expected.niSpecified,
      13,
    )
    expect(point.target_improvement.null_boundary).toEqual({
      status: "computed",
      effect: inputDesign.fixed_horizon.minimum_meaningful_improvement,
      probability: expect.closeTo(expected.targetBoundary ?? Number.NaN, 13),
    })
    expect(point.non_inferiority.null_boundary).toEqual({
      status: "computed",
      effect: -inputDesign.fixed_horizon.non_inferiority_margin,
      probability: expect.closeTo(expected.niBoundary ?? Number.NaN, 13),
    })
  })

  it("uses the independent zero-discordance lower bound without a McNemar floor", () => {
    const plannedCases = 40
    const lowerBound = -(Z_95 ** 2 / (plannedCases + Z_95 ** 2))
    const point = diagnose(
      design({
        planned_cases: plannedCases,
        discordance_probability: 0,
        effect: 0,
        fixed_horizon: fixedHorizon({
          minimum_meaningful_improvement: 0.01,
          non_inferiority_margin: 0.1,
          minimum_pairs: plannedCases,
        }),
      }),
    )

    expect(lowerBound).toBeCloseTo(-0.0633534486, 9)
    expect(point.target_improvement.probability_at_specified_effect).toBe(0)
    expect(point.non_inferiority.probability_at_specified_effect).toBe(1)
  })

  it("handles deterministic q=1 endpoint effects in the declared direction", () => {
    const positive = diagnose(design({ planned_cases: 20, discordance_probability: 1, effect: 1 }))
    const negative = diagnose(design({ planned_cases: 20, discordance_probability: 1, effect: -1 }))

    expect(positive.target_improvement.probability_at_specified_effect).toBe(1)
    expect(positive.non_inferiority.probability_at_specified_effect).toBe(1)
    expect(negative.target_improvement.probability_at_specified_effect).toBe(0)
    expect(negative.non_inferiority.probability_at_specified_effect).toBe(0)
  })

  it("excludes equality from the target-improvement criterion", () => {
    const plannedCases = 20
    const exactLower = tangoScoreInterval(
      { fail_fail: 0, fail_pass: plannedCases, pass_fail: 0, pass_pass: 0 },
      0.1,
    ).low
    const atEquality = diagnose(
      design({
        planned_cases: plannedCases,
        discordance_probability: 1,
        effect: 1,
        fixed_horizon: fixedHorizon({ minimum_meaningful_improvement: exactLower }),
      }),
    )
    const justBelow = diagnose(
      design({
        planned_cases: plannedCases,
        discordance_probability: 1,
        effect: 1,
        fixed_horizon: fixedHorizon({ minimum_meaningful_improvement: exactLower - 1e-12 }),
      }),
    )

    expect(atEquality.target_improvement.probability_at_specified_effect).toBe(0)
    expect(justBelow.target_improvement.probability_at_specified_effect).toBe(1)
  })

  it("confirms the score is invariant to the concordant-cell allocation", () => {
    const allFailFail = tangoScoreInterval(
      { fail_fail: 6, fail_pass: 3, pass_fail: 1, pass_pass: 0 },
      0.1,
    )
    const allPassPass = tangoScoreInterval(
      { fail_fail: 0, fail_pass: 3, pass_fail: 1, pass_pass: 6 },
      0.1,
    )

    expect(allFailFail).toEqual(allPassPass)
  })

  it("pins the existing n=80 non-inferiority boundary mixture", () => {
    const point = diagnose(
      design({
        planned_cases: 80,
        discordance_probability: 0.2,
        effect: -0.1,
        fixed_horizon: fixedHorizon({
          minimum_meaningful_improvement: 0.05,
          non_inferiority_margin: 0.1,
          minimum_pairs: 80,
        }),
      }),
    )

    expect(point.non_inferiority.probability_at_specified_effect).toBeCloseTo(
      0.04650577123997735,
      14,
    )
    expect(point.non_inferiority.null_boundary).toEqual({
      status: "computed",
      effect: -0.1,
      probability: expect.closeTo(0.04650577123997735, 14),
    })
  })

  it.each([
    [0.08, 0.1, 0.05, "outside_discordance_support", "computed"],
    [0.08, 0.05, 0.1, "computed", "outside_discordance_support"],
    [0.04, 0.05, 0.1, "outside_discordance_support", "outside_discordance_support"],
  ] as const)(
    "reports unsupported boundaries explicitly for q=%s",
    (discordance, improvement, margin, targetStatus, niStatus) => {
      const point = diagnose(
        design({
          discordance_probability: discordance,
          effect: 0,
          fixed_horizon: fixedHorizon({
            minimum_meaningful_improvement: improvement,
            non_inferiority_margin: margin,
          }),
        }),
      )

      expect(point.target_improvement.null_boundary).toMatchObject({
        status: targetStatus,
        effect: improvement,
        ...(targetStatus === "outside_discordance_support" ? { probability: null } : {}),
      })
      expect(point.non_inferiority.null_boundary).toMatchObject({
        status: niStatus,
        effect: -margin,
        ...(niStatus === "outside_discordance_support" ? { probability: null } : {}),
      })
    },
  )

  it("zeros every computed probability below minimum_pairs while retaining boundary status", () => {
    const point = diagnose(
      design({
        planned_cases: 3,
        discordance_probability: 0.2,
        effect: 0.1,
        fixed_horizon: fixedHorizon({
          minimum_meaningful_improvement: 0.1,
          non_inferiority_margin: 0.3,
          minimum_pairs: 4,
        }),
      }),
    )

    expect(point.information_floor_met).toBe(false)
    expect(point.target_improvement).toMatchObject({
      probability_at_specified_effect: 0,
      null_boundary: { status: "computed", effect: 0.1, probability: 0 },
    })
    expect(point.non_inferiority).toEqual({
      stage: "held_out",
      threshold: -0.3,
      probability_at_specified_effect: 0,
      null_boundary: {
        status: "outside_discordance_support",
        effect: -0.3,
        probability: null,
      },
    })
  })

  it("preserves requested order and duplicates", () => {
    const designs = [
      design({ discordance_probability: 0, effect: 0 }),
      design({ discordance_probability: 1, effect: 1 }),
      design({ discordance_probability: 1, effect: 1 }),
    ]

    const result = diagnoseTangoDesign({ schema: REQUEST_SCHEMA, designs })

    expect(result.diagnostics.map(({ design: echoed }) => echoed)).toEqual(designs)
    expect(result.diagnostics[1]).toEqual(result.diagnostics[2])
  })

  it("accepts exactly the fixed-horizon values accepted by policy v2", () => {
    const fixedHorizonSchema = MeasurementPolicyV2Schema.unwrap().shape.fixed_horizon
    const candidates: readonly unknown[] = [
      fixedHorizon(),
      fixedHorizon({ alpha: Number.EPSILON }),
      fixedHorizon({ alpha: 0 }),
      fixedHorizon({ alpha: 0.5 }),
      fixedHorizon({ alpha: 1e-20 }),
      fixedHorizon({ minimum_meaningful_improvement: 0 }),
      fixedHorizon({ minimum_meaningful_improvement: 1 }),
      fixedHorizon({ non_inferiority_margin: 0 }),
      fixedHorizon({ non_inferiority_margin: 1 }),
      fixedHorizon({ minimum_pairs: 0 }),
      fixedHorizon({ minimum_pairs: 1.5 }),
      { ...fixedHorizon(), extra: true },
      { ...fixedHorizon(), alpha: Number.NaN },
      { ...fixedHorizon(), alpha: Number.POSITIVE_INFINITY },
    ]

    for (const candidate of candidates) {
      const policyAccepts = fixedHorizonSchema.safeParse(candidate).success
      const diagnosticAccepts = accepts({
        schema: REQUEST_SCHEMA,
        designs: [design({ fixed_horizon: candidate as FixedHorizon })],
      })
      expect(diagnosticAccepts).toBe(policyAccepts)
    }
  })

  it.each(invalidRequests())("rejects invalid request $label", ({ input }) => {
    expect(() => diagnoseTangoDesign(input)).toThrow()
  })

  it("returns finite bounded values for the maximum grid", () => {
    const designs = Array.from({ length: 32 }, (_, index) => {
      const discordance = index / 31
      return design({
        planned_cases: 200,
        discordance_probability: discordance,
        effect: index % 2 === 0 ? discordance / 2 : -discordance / 2,
        fixed_horizon: fixedHorizon({
          alpha: 0.01 + index * 0.001,
          minimum_meaningful_improvement: 0.05,
          non_inferiority_margin: 0.1,
          minimum_pairs: 200,
        }),
      })
    })

    const result = diagnoseTangoDesign({ schema: REQUEST_SCHEMA, designs })

    expect(result.diagnostics).toHaveLength(32)
    for (const point of result.diagnostics) {
      for (const probability of [
        point.target_improvement.probability_at_specified_effect,
        point.non_inferiority.probability_at_specified_effect,
        point.target_improvement.null_boundary.probability,
        point.non_inferiority.null_boundary.probability,
      ]) {
        if (probability === null) continue
        expect(Number.isFinite(probability)).toBe(true)
        expect(probability).toBeGreaterThanOrEqual(0)
        expect(probability).toBeLessThanOrEqual(1)
      }
    }
  }, 30_000)
})

function diagnose(inputDesign: Design) {
  const result = diagnoseTangoDesign({ schema: REQUEST_SCHEMA, designs: [inputDesign] })
  const point = result.diagnostics[0]
  if (point === undefined) throw new Error("missing Tango diagnostic")
  return point
}

function accepts(input: unknown): boolean {
  try {
    diagnoseTangoDesign(input)
    return true
  } catch {
    return false
  }
}

function fixedHorizon(overrides: Partial<FixedHorizon> = {}): FixedHorizon {
  return {
    alpha: 0.05,
    minimum_meaningful_improvement: 0.05,
    non_inferiority_margin: 0.1,
    minimum_pairs: 1,
    ...overrides,
  }
}

function design(overrides: Partial<Design> = {}): Design {
  return {
    planned_cases: 7,
    discordance_probability: 0.6,
    effect: 0.2,
    fixed_horizon: fixedHorizon(),
    ...overrides,
  }
}

function invalidRequests(): readonly Readonly<{ label: string; input: unknown }>[] {
  const valid = design()
  const request = (candidate: unknown): unknown => ({
    schema: REQUEST_SCHEMA,
    designs: [candidate],
  })
  return [
    { label: "non-object root", input: null },
    { label: "wrong schema", input: { schema: "goppi.tango_design_request.v2", designs: [valid] } },
    { label: "missing designs", input: { schema: REQUEST_SCHEMA } },
    {
      label: "unknown root field",
      input: { schema: REQUEST_SCHEMA, designs: [valid], extra: true },
    },
    { label: "empty designs", input: { schema: REQUEST_SCHEMA, designs: [] } },
    {
      label: "33 designs",
      input: { schema: REQUEST_SCHEMA, designs: Array.from({ length: 33 }, () => valid) },
    },
    { label: "missing design field", input: request({ ...valid, effect: undefined }) },
    { label: "unknown design field", input: request({ ...valid, extra: true }) },
    ...[0, -1, 1.5, 201, Number.NaN, Number.POSITIVE_INFINITY].map((plannedCases) => ({
      label: `planned cases ${String(plannedCases)}`,
      input: request({ ...valid, planned_cases: plannedCases }),
    })),
    ...[-0.1, 1.1, Number.NaN, Number.POSITIVE_INFINITY].map((probability) => ({
      label: `discordance ${String(probability)}`,
      input: request({ ...valid, discordance_probability: probability }),
    })),
    ...[-0.600_001, 0.600_001, Number.NaN, Number.POSITIVE_INFINITY].map((effect) => ({
      label: `effect ${String(effect)}`,
      input: request({ ...valid, effect }),
    })),
  ]
}

function enumerateStageProbabilities(input: Design): Readonly<{
  targetSpecified: number
  niSpecified: number
  targetBoundary: number | null
  niBoundary: number | null
}> {
  const target = input.fixed_horizon.minimum_meaningful_improvement
  const ni = -input.fixed_horizon.non_inferiority_margin
  return {
    targetSpecified: enumerateSequences(input, input.effect, target),
    niSpecified: enumerateSequences(input, input.effect, ni),
    targetBoundary:
      Math.abs(target) <= input.discordance_probability
        ? enumerateSequences(input, target, target)
        : null,
    niBoundary:
      Math.abs(ni) <= input.discordance_probability ? enumerateSequences(input, ni, ni) : null,
  }
}

function enumerateSequences(input: Design, effect: number, threshold: number): number {
  const categoryProbabilities = [
    1 - input.discordance_probability,
    (input.discordance_probability + effect) / 2,
    (input.discordance_probability - effect) / 2,
  ] as const
  let crossingProbability = 0

  const visit = (remaining: number, failPass: number, passFail: number, mass: number): void => {
    if (remaining > 0) {
      for (let category = 0; category < categoryProbabilities.length; category += 1) {
        const probability = categoryProbabilities[category]
        if (probability === undefined || probability === 0) continue
        visit(
          remaining - 1,
          failPass + (category === 1 ? 1 : 0),
          passFail + (category === 2 ? 1 : 0),
          mass * probability,
        )
      }
      return
    }
    if (directScore(input.planned_cases, failPass, passFail, threshold) > Z_95) {
      crossingProbability += mass
    }
  }

  visit(input.planned_cases, 0, 0, 1)
  return crossingProbability
}

function directScore(total: number, failPass: number, passFail: number, threshold: number): number {
  const nuisance = constrainedNuisance(total, failPass, passFail, threshold)
  const variance = total * (2 * nuisance + threshold - threshold ** 2)
  const numerator = failPass - passFail - total * threshold
  if (variance <= 0) return numerator >= 0 ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY
  return numerator / Math.sqrt(variance)
}

function constrainedNuisance(
  total: number,
  failPass: number,
  passFail: number,
  threshold: number,
): number {
  let lower = Math.max(0, -threshold)
  let upper = (1 - threshold) / 2
  const concordant = total - failPass - passFail
  if (likelihoodDerivative(lower, failPass, passFail, concordant, threshold) <= 0) return lower
  if (likelihoodDerivative(upper, failPass, passFail, concordant, threshold) >= 0) return upper
  for (let iteration = 0; iteration < 100; iteration += 1) {
    const middle = (lower + upper) / 2
    if (likelihoodDerivative(middle, failPass, passFail, concordant, threshold) > 0) lower = middle
    else upper = middle
  }
  return (lower + upper) / 2
}

function likelihoodDerivative(
  nuisance: number,
  failPass: number,
  passFail: number,
  concordant: number,
  threshold: number,
): number {
  return (
    positiveRatio(failPass, nuisance + threshold) +
    positiveRatio(passFail, nuisance) -
    positiveRatio(2 * concordant, 1 - 2 * nuisance - threshold)
  )
}

function positiveRatio(count: number, denominator: number): number {
  if (count === 0) return 0
  if (denominator <= 0) return Number.POSITIVE_INFINITY
  return count / denominator
}
