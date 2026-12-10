import { z } from "zod"

import { binomialMasses } from "./design-probability.js"

import { exactMcNemar, minimumDiscordanceForMidP } from "./fixed-horizon.js"

const ProbabilitySchema = z.number().min(0).max(1)
const DesignSchema = z
  .strictObject({
    planned_cases: z.number().int().min(1).max(200),
    alpha: z.number().gt(0).lt(0.5),
    discordance_probability: ProbabilitySchema,
    effect: z.number().min(-1).max(1),
  })
  .refine((design) => Math.abs(design.effect) <= design.discordance_probability, {
    message: "Absolute effect must not exceed discordance probability",
  })
  .readonly()

const RequestSchema = z.strictObject({
  schema: z.literal("goppi.directional_design_request.v1"),
  designs: z.array(DesignSchema).min(1).max(32).readonly(),
})

const SCOPE = "policy_v1_directional_mid_p_component_only"
const METHOD = "finite_binomial_mixture_one_sided_mid_p"
const ASSUMPTIONS = [
  "independent_identically_distributed_complete_primary_pairs",
  "fixed_horizon",
  "specified_discordance_and_effect",
] as const
const LIMITATIONS = [
  "not_empirical_aa_calibration",
  "not_full_gate_power",
  "not_policy_v2_target_improvement_power",
  "not_non_inferiority_power",
  "no_missingness_or_repeat_dependence_model",
  "no_independence_or_customer_effect_evidence",
  "mid_p_not_nominal_size_guaranteed",
] as const

const DiagnosticSchema = z
  .strictObject({
    design: DesignSchema,
    minimum_discordance: z.number().int().positive(),
    null_rejection_probability: ProbabilitySchema,
    alternative_rejection_probability: ProbabilitySchema,
    probability_below_minimum_discordance: ProbabilitySchema,
  })
  .readonly()

const ResultSchema = z
  .strictObject({
    schema: z.literal("goppi.directional_design_diagnostics.v1"),
    scope: z.literal(SCOPE),
    method: z.literal(METHOD),
    assumptions: z
      .tuple([z.literal(ASSUMPTIONS[0]), z.literal(ASSUMPTIONS[1]), z.literal(ASSUMPTIONS[2])])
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
type Diagnostic = z.infer<typeof DiagnosticSchema>

export function diagnoseDirectionalDesign(input: unknown): z.infer<typeof ResultSchema> {
  const request = RequestSchema.parse(input)
  return ResultSchema.parse({
    schema: "goppi.directional_design_diagnostics.v1",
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

function diagnose(design: Design): Diagnostic {
  const minimum = minimumDiscordanceForMidP(design.alpha)
  if (minimum > design.planned_cases || design.discordance_probability === 0) {
    return {
      design,
      minimum_discordance: minimum,
      null_rejection_probability: 0,
      alternative_rejection_probability: 0,
      probability_below_minimum_discordance: 1,
    }
  }
  const masses = binomialMasses(design.planned_cases, design.discordance_probability)
  const direction =
    (design.discordance_probability + design.effect) / (2 * design.discordance_probability)
  let nullRejection = 0
  let alternativeRejection = 0
  let belowMinimum = 0
  for (const [discordance, mass] of masses.entries()) {
    if (discordance < minimum) {
      belowMinimum += mass
    } else if (mass > 0) {
      const threshold = rejectionThreshold(discordance, design.alpha)
      nullRejection += mass * upperTail(binomialMasses(discordance, 0.5), threshold)
      alternativeRejection += mass * upperTail(binomialMasses(discordance, direction), threshold)
    }
  }
  return {
    design,
    minimum_discordance: minimum,
    null_rejection_probability: clampProbability(nullRejection),
    alternative_rejection_probability: clampProbability(alternativeRejection),
    probability_below_minimum_discordance: clampProbability(belowMinimum),
  }
}

function rejectionThreshold(discordance: number, alpha: number): number {
  let low = 0
  let high = discordance + 1
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    const midP = exactMcNemar({ fail_pass: middle, pass_fail: discordance - middle }).mid_p_value
    if (midP <= alpha) high = middle
    else low = middle + 1
  }
  return low
}

function upperTail(masses: readonly number[], threshold: number): number {
  return masses.slice(threshold).reduce((sum, value) => sum + value, 0)
}

function clampProbability(value: number): number {
  return Math.min(1, Math.max(0, value))
}
