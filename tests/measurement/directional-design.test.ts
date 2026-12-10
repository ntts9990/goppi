import { describe, expect, it } from "vitest"

import { diagnoseDirectionalDesign } from "../../src/measurement/directional-design.js"

const REQUEST_SCHEMA = "goppi.directional_design_request.v1" as const

type Design = Readonly<{
  planned_cases: number
  alpha: number
  discordance_probability: number
  effect: number
}>

describe("directional design diagnostics", () => {
  it("returns the exact component-only contract and preserves requested order", () => {
    const designs = [
      design({ planned_cases: 8, discordance_probability: 0.7, effect: 0.3 }),
      design({ planned_cases: 4, alpha: 0.03125, discordance_probability: 1, effect: 1 }),
    ]

    const result = diagnoseDirectionalDesign({ schema: REQUEST_SCHEMA, designs })

    expect(result).toEqual({
      schema: "goppi.directional_design_diagnostics.v1",
      scope: "policy_v1_directional_mid_p_component_only",
      method: "finite_binomial_mixture_one_sided_mid_p",
      assumptions: [
        "independent_identically_distributed_complete_primary_pairs",
        "fixed_horizon",
        "specified_discordance_and_effect",
      ],
      limitations: [
        "not_empirical_aa_calibration",
        "not_full_gate_power",
        "not_policy_v2_target_improvement_power",
        "not_non_inferiority_power",
        "no_missingness_or_repeat_dependence_model",
        "no_independence_or_customer_effect_evidence",
        "mid_p_not_nominal_size_guaranteed",
      ],
      authority: {
        confirmation_authorized: false,
        merge_authorized: false,
        revert_authorized: false,
      },
      diagnostics: [
        {
          design: designs[0],
          minimum_discordance: 4,
          null_rejection_probability: expect.any(Number),
          alternative_rejection_probability: expect.any(Number),
          probability_below_minimum_discordance: expect.any(Number),
        },
        {
          design: designs[1],
          minimum_discordance: 4,
          null_rejection_probability: 0.0625,
          alternative_rejection_probability: 1,
          probability_below_minimum_discordance: 0,
        },
      ],
    })
  })

  it.each([
    design({ planned_cases: 4, alpha: 0.03125, discordance_probability: 1, effect: 1 }),
    design({ planned_cases: 4, alpha: 0.03125, discordance_probability: 1, effect: 0 }),
    design({ planned_cases: 4, alpha: 0.03125, discordance_probability: 1, effect: -1 }),
    design({ planned_cases: 5, discordance_probability: 0.6, effect: 0.25 }),
    design({ planned_cases: 6, discordance_probability: 0.6, effect: 0 }),
    design({ planned_cases: 6, discordance_probability: 0.6, effect: -0.25 }),
    design({ planned_cases: 5, discordance_probability: 0, effect: 0 }),
  ])("matches an independent three-category sequence oracle for %#", (inputDesign) => {
    const point = diagnose(inputDesign)
    const expectedNull = enumerateSequences({ ...inputDesign, effect: 0 })
    const expectedAlternative = enumerateSequences(inputDesign)

    expect(point.minimum_discordance).toBe(expectedAlternative.minimumDiscordance)
    expect(point.null_rejection_probability).toBeCloseTo(expectedNull.rejectionProbability, 14)
    expect(point.alternative_rejection_probability).toBeCloseTo(
      expectedAlternative.rejectionProbability,
      14,
    )
    expect(point.probability_below_minimum_discordance).toBeCloseTo(
      expectedAlternative.belowMinimumProbability,
      14,
    )
  })

  it("includes equality at the one-sided mid-p threshold", () => {
    const point = diagnose(
      design({
        planned_cases: 4,
        alpha: 0.03125,
        discordance_probability: 1,
        effect: 1,
      }),
    )

    expect(independentMidP(4, 4)).toBe(0.03125)
    expect(point.minimum_discordance).toBe(4)
    expect(point.alternative_rejection_probability).toBe(1)
  })

  it("handles endpoint effects and keeps insufficient mass distinct from non-rejection", () => {
    const q = 0.4
    const positive = diagnose(design({ planned_cases: 4, discordance_probability: q, effect: q }))
    const nullPoint = diagnose(design({ planned_cases: 4, discordance_probability: q, effect: 0 }))
    const negative = diagnose(design({ planned_cases: 4, discordance_probability: q, effect: -q }))
    const zero = diagnose(design({ planned_cases: 4, discordance_probability: 0, effect: 0 }))

    expect(positive.alternative_rejection_probability).toBeCloseTo(q ** 4, 15)
    expect(nullPoint.null_rejection_probability).toBeCloseTo((q / 2) ** 4, 15)
    expect(negative.alternative_rejection_probability).toBe(0)
    expect(positive.probability_below_minimum_discordance).toBeCloseTo(1 - q ** 4, 15)
    expect(
      positive.alternative_rejection_probability + positive.probability_below_minimum_discordance,
    ).toBeCloseTo(1, 15)
    expect(negative.alternative_rejection_probability).toBeLessThan(
      1 - negative.probability_below_minimum_discordance,
    )
    expect(zero).toMatchObject({
      null_rejection_probability: 0,
      alternative_rejection_probability: 0,
      probability_below_minimum_discordance: 1,
    })
  })

  it("keeps the declared fail-pass direction and duplicate ordering", () => {
    const inputs = [
      design({ planned_cases: 8, discordance_probability: 0.75, effect: -0.3 }),
      design({ planned_cases: 8, discordance_probability: 0.75, effect: 0 }),
      design({ planned_cases: 8, discordance_probability: 0.75, effect: 0.3 }),
      design({ planned_cases: 8, discordance_probability: 0.75, effect: 0.3 }),
    ]

    const result = diagnoseDirectionalDesign({ schema: REQUEST_SCHEMA, designs: inputs })
    const probabilities = result.diagnostics.map(
      ({ alternative_rejection_probability }) => alternative_rejection_probability,
    )

    expect(result.diagnostics.map(({ design: echoed }) => echoed)).toEqual(inputs)
    expect(probabilities[0]).toBeLessThan(probabilities[1] ?? 0)
    expect(probabilities[1]).toBeLessThan(probabilities[2] ?? 0)
    expect(probabilities[2]).toBe(probabilities[3])
  })

  it("derives a floor above n as all-insufficient with zero rejection", () => {
    const point = diagnose(
      design({ planned_cases: 4, alpha: 0.01, discordance_probability: 1, effect: 1 }),
    )

    expect(point.minimum_discordance).toBe(6)
    expect(point).toMatchObject({
      null_rejection_probability: 0,
      alternative_rejection_probability: 0,
      probability_below_minimum_discordance: 1,
    })
  })

  it("matches an independent discordance-mixture null oracle at 20 planned cases", () => {
    const inputDesign = design({
      planned_cases: 20,
      alpha: 0.05,
      discordance_probability: 0.3,
      effect: 0,
    })
    const point = diagnose(inputDesign)

    expect(point.minimum_discordance).toBe(4)
    expect(point.null_rejection_probability).toBeCloseTo(mixtureNullRejection(inputDesign), 14)
    expect(point.null_rejection_probability).toBeCloseTo(0.0347, 4)
  })

  it("returns finite bounded probabilities for the maximum grid", () => {
    const designs = Array.from({ length: 32 }, (_, index) =>
      design({
        planned_cases: 200,
        alpha: 0.01 + index * 0.001,
        discordance_probability: index / 31,
        effect: index % 2 === 0 ? index / 62 : -index / 62,
      }),
    )

    const result = diagnoseDirectionalDesign({ schema: REQUEST_SCHEMA, designs })

    expect(result.diagnostics).toHaveLength(32)
    for (const point of result.diagnostics) {
      for (const probability of [
        point.null_rejection_probability,
        point.alternative_rejection_probability,
        point.probability_below_minimum_discordance,
      ]) {
        expect(Number.isFinite(probability)).toBe(true)
        expect(probability).toBeGreaterThanOrEqual(0)
        expect(probability).toBeLessThanOrEqual(1)
      }
      expect(
        point.alternative_rejection_probability + point.probability_below_minimum_discordance,
      ).toBeLessThanOrEqual(1 + 1e-12)
    }
  }, 30_000)

  it.each(invalidRequests())("rejects invalid request $label", ({ input }) => {
    expect(() => diagnoseDirectionalDesign(input)).toThrow()
  })
})

function diagnose(inputDesign: Design) {
  const result = diagnoseDirectionalDesign({ schema: REQUEST_SCHEMA, designs: [inputDesign] })
  const point = result.diagnostics[0]
  if (point === undefined) throw new Error("missing diagnostic")
  return point
}

function design(overrides: Partial<Design> = {}): Design {
  return {
    planned_cases: 4,
    alpha: 0.05,
    discordance_probability: 0.4,
    effect: 0.1,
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
    {
      label: "wrong schema",
      input: { schema: "goppi.directional_design_request.v2", designs: [valid] },
    },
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
    { label: "supplied minimum discordance", input: request({ ...valid, minimum_discordance: 4 }) },
    ...[0, -1, 1.5, 201, Number.NaN, Number.POSITIVE_INFINITY].map((plannedCases) => ({
      label: `planned cases ${String(plannedCases)}`,
      input: request({ ...valid, planned_cases: plannedCases }),
    })),
    ...[0, 0.5, -0.1, Number.NaN, Number.POSITIVE_INFINITY].map((alpha) => ({
      label: `alpha ${String(alpha)}`,
      input: request({ ...valid, alpha }),
    })),
    ...[-0.1, 1.1, Number.NaN, Number.POSITIVE_INFINITY].map((probability) => ({
      label: `discordance ${String(probability)}`,
      input: request({ ...valid, discordance_probability: probability }),
    })),
    ...[-0.400_001, 0.400_001, Number.NaN, Number.POSITIVE_INFINITY].map((effect) => ({
      label: `effect ${String(effect)}`,
      input: request({ ...valid, effect }),
    })),
  ]
}

function enumerateSequences(input: Design): Readonly<{
  minimumDiscordance: number
  rejectionProbability: number
  belowMinimumProbability: number
}> {
  const minimumDiscordance = independentMinimumDiscordance(input.alpha)
  const categoryProbabilities = [
    1 - input.discordance_probability,
    (input.discordance_probability + input.effect) / 2,
    (input.discordance_probability - input.effect) / 2,
  ] as const
  let rejectionProbability = 0
  let belowMinimumProbability = 0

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

    const discordance = failPass + passFail
    if (discordance < minimumDiscordance) belowMinimumProbability += mass
    else if (independentMidP(discordance, failPass) <= input.alpha) rejectionProbability += mass
  }

  visit(input.planned_cases, 0, 0, 1)
  return { minimumDiscordance, rejectionProbability, belowMinimumProbability }
}

/** The null rejection probability as a binomial mixture over the discordant pair count. */
function mixtureNullRejection(input: Design): number {
  const probability = input.discordance_probability
  let rejectionProbability = 0
  for (
    let discordance = independentMinimumDiscordance(input.alpha);
    discordance <= input.planned_cases;
    discordance += 1
  ) {
    let conditional = 0
    for (let failPass = 0; failPass <= discordance; failPass += 1) {
      if (independentMidP(discordance, failPass) <= input.alpha)
        conditional += choose(discordance, failPass) / 2 ** discordance
    }
    rejectionProbability +=
      choose(input.planned_cases, discordance) *
      probability ** discordance *
      (1 - probability) ** (input.planned_cases - discordance) *
      conditional
  }
  return rejectionProbability
}

function independentMinimumDiscordance(alpha: number): number {
  let discordance = 1
  while (independentMidP(discordance, discordance) > alpha) discordance += 1
  return discordance
}

function independentMidP(discordance: number, failPass: number): number {
  let upperCount = 0
  for (let successes = failPass + 1; successes <= discordance; successes += 1) {
    upperCount += choose(discordance, successes)
  }
  return (upperCount + choose(discordance, failPass) / 2) / 2 ** discordance
}

function choose(total: number, selected: number): number {
  if (selected < 0 || selected > total) return 0
  const mirrored = Math.min(selected, total - selected)
  let result = 1
  for (let index = 1; index <= mirrored; index += 1) {
    result = (result * (total - mirrored + index)) / index
  }
  return result
}
