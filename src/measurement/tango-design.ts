import { z } from "zod"

import { binomialMasses } from "./design-probability.js"
import { tangoScoreInterval } from "./fixed-horizon.js"
import { MeasurementPolicyV2Schema } from "./policy.js"
import { WORST_CASE_MAXIMUM_PAIRS, worstCasePassProbability } from "./tango-worst-case.js"

const ProbabilitySchema = z.number().min(0).max(1)
const DesignSchema = z
  .strictObject({
    planned_cases: z.number().int().min(1).max(WORST_CASE_MAXIMUM_PAIRS),
    discordance_probability: ProbabilitySchema,
    effect: z.number().min(-1).max(1),
    fixed_horizon: MeasurementPolicyV2Schema.unwrap().shape.fixed_horizon,
  })
  .refine((design) => Math.abs(design.effect) <= design.discordance_probability, {
    message: "Absolute effect must not exceed discordance probability",
  })
  .readonly()

const RequestSchema = z.strictObject({
  schema: z.literal("goppi.tango_design_request.v1"),
  designs: z.array(DesignSchema).min(1).max(32).readonly(),
})

const BoundarySchema = z
  .discriminatedUnion("status", [
    z.strictObject({
      status: z.literal("computed"),
      effect: z.number().gt(-1).lt(1),
      probability: ProbabilitySchema,
    }),
    z.strictObject({
      status: z.literal("outside_discordance_support"),
      effect: z.number().gt(-1).lt(1),
      probability: z.null(),
    }),
  ])
  .readonly()

const CriterionSchema = z.strictObject({
  threshold: z.number().gt(-1).lt(1),
  probability_at_specified_effect: ProbabilitySchema,
  null_boundary: BoundarySchema,
  worst_case_pass_probability: ProbabilitySchema,
})

const DiagnosticSchema = z
  .strictObject({
    design: DesignSchema,
    information_floor_met: z.boolean(),
    target_improvement: CriterionSchema.extend({ stage: z.literal("held_in") }).readonly(),
    non_inferiority: CriterionSchema.extend({ stage: z.literal("held_out") }).readonly(),
  })
  .readonly()

const SCOPE = "policy_v2_tango_criteria_with_information_floor_only"
const METHOD = "finite_binomial_mixture_existing_tango_score_rule"
const ASSUMPTIONS = [
  "independent_identically_distributed_complete_primary_pairs",
  "fixed_horizon",
  "specified_discordance_and_effect",
  "stages_considered_separately",
] as const
const LIMITATIONS = [
  "not_empirical_aa_calibration",
  "not_full_gate_power",
  "not_joint_stage_success_probability",
  "no_missingness_or_repeat_dependence_model",
  "no_independence_or_customer_effect_evidence",
  "nominal_score_rule_not_exact_size_guaranteed",
  "boundary_probability_not_composite_null_maximum",
] as const

const ResultSchema = z
  .strictObject({
    schema: z.literal("goppi.tango_design_diagnostics.v2"),
    scope: z.literal(SCOPE),
    method: z.literal(METHOD),
    assumptions: z
      .tuple([
        z.literal(ASSUMPTIONS[0]),
        z.literal(ASSUMPTIONS[1]),
        z.literal(ASSUMPTIONS[2]),
        z.literal(ASSUMPTIONS[3]),
      ])
      .readonly(),
    limitations: z
      .tuple([
        z.literal(LIMITATIONS[0]),
        z.literal(LIMITATIONS[1]),
        z.literal(LIMITATIONS[2]),
        z.literal(LIMITATIONS[3]),
        z.literal(LIMITATIONS[4]),
        z.literal(LIMITATIONS[5]),
        z.literal(LIMITATIONS[6]),
      ])
      .readonly(),
    authority: z
      .strictObject({
        confirmation_authorized: z.literal(false),
        merge_authorized: z.literal(false),
        revert_authorized: z.literal(false),
      })
      .readonly(),
    diagnostics: z.array(DiagnosticSchema).min(1).max(32).readonly(),
  })
  .readonly()

type Design = z.infer<typeof DesignSchema>
type Boundary = z.infer<typeof BoundarySchema>

export function diagnoseTangoDesign(input: unknown): z.infer<typeof ResultSchema> {
  const request = RequestSchema.parse(input)
  return ResultSchema.parse({
    schema: "goppi.tango_design_diagnostics.v2",
    scope: SCOPE,
    method: METHOD,
    assumptions: ASSUMPTIONS,
    limitations: LIMITATIONS,
    authority: {
      confirmation_authorized: false,
      merge_authorized: false,
      revert_authorized: false,
    },
    diagnostics: request.designs.map(diagnose),
  })
}

function diagnose(design: Design): z.infer<typeof DiagnosticSchema> {
  const informationReady = design.planned_cases >= design.fixed_horizon.minimum_pairs
  const targetThreshold = design.fixed_horizon.minimum_meaningful_improvement
  const niThreshold = -design.fixed_horizon.non_inferiority_margin
  const rates = informationReady
    ? calculateProbabilities(design)
    : { target: 0, ni: 0, targetBoundary: 0, niBoundary: 0 }
  const worstCase = (threshold: number) =>
    informationReady
      ? worstCasePassProbability({
          pairs: design.planned_cases,
          alpha: design.fixed_horizon.alpha,
          threshold,
        })
      : 0
  return {
    design,
    information_floor_met: informationReady,
    target_improvement: {
      stage: "held_in",
      threshold: targetThreshold,
      probability_at_specified_effect: clampProbability(rates.target),
      null_boundary: boundary(
        targetThreshold,
        design.discordance_probability,
        rates.targetBoundary,
      ),
      worst_case_pass_probability: worstCase(targetThreshold),
    },
    non_inferiority: {
      stage: "held_out",
      threshold: niThreshold,
      probability_at_specified_effect: clampProbability(rates.ni),
      null_boundary: boundary(niThreshold, design.discordance_probability, rates.niBoundary),
      worst_case_pass_probability: worstCase(niThreshold),
    },
  }
}

function calculateProbabilities(design: Design) {
  const q = design.discordance_probability
  const targetThreshold = design.fixed_horizon.minimum_meaningful_improvement
  const niThreshold = -design.fixed_horizon.non_inferiority_margin
  const rates = { target: 0, ni: 0, targetBoundary: 0, niBoundary: 0 }
  const discordanceMasses = binomialMasses(design.planned_cases, q)
  for (const [discordance, mass] of discordanceMasses.entries()) {
    if (mass === 0) continue
    const specified = conditionalMasses(discordance, q, design.effect)
    const targetBoundary =
      targetThreshold <= q ? conditionalMasses(discordance, q, targetThreshold) : []
    const niBoundary = -niThreshold <= q ? conditionalMasses(discordance, q, niThreshold) : []
    for (const [favorable, specifiedMass] of specified.entries()) {
      // Concordant allocation does not affect this rule: it uses total n and discordant cells.
      const low = tangoScoreInterval(
        {
          fail_fail: design.planned_cases - discordance,
          fail_pass: favorable,
          pass_fail: discordance - favorable,
          pass_pass: 0,
        },
        2 * design.fixed_horizon.alpha,
      ).low
      if (low > targetThreshold) {
        rates.target += mass * specifiedMass
        rates.targetBoundary += mass * (targetBoundary[favorable] ?? 0)
      }
      if (low > niThreshold) {
        rates.ni += mass * specifiedMass
        rates.niBoundary += mass * (niBoundary[favorable] ?? 0)
      }
    }
  }
  return rates
}

function conditionalMasses(discordance: number, q: number, effect: number): readonly number[] {
  return binomialMasses(discordance, q === 0 ? 0.5 : (q + effect) / (2 * q))
}

function boundary(effect: number, q: number, probability: number): Boundary {
  return Math.abs(effect) <= q
    ? { status: "computed", effect, probability: clampProbability(probability) }
    : { status: "outside_discordance_support", effect, probability: null }
}

function clampProbability(value: number): number {
  return Math.min(1, Math.max(0, value))
}
