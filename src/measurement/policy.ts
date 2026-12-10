import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { MeasurementInputSchema, StableMeasurementClaimSchema } from "./contracts.js"
import { measurementContractError } from "./errors.js"

export const PRIMARY_INFERENCE_REPEAT_INDEX = 0

const REQUIRED_STABLE_CLAIMS = [
  "catastrophe_absence",
  "target_improvement",
  "non_regression",
  "confirmation_readiness",
  "evaluation_reliability",
  "data_completeness",
  "selection_validity",
] as const

/** Fixed contract values for the stable paired-binary policy; authoring choices live outside core. */
export const STABLE_PAIRED_BINARY_POLICY_DECLARATION = {
  schema: "goppi.measurement_policy.v2",
  profile: "stable",
  stable_claims: REQUIRED_STABLE_CLAIMS,
  primary_metric: {
    kind: "paired_binary_task_success_rate",
    success_source: "independent_verifier",
    analysis_unit: "case",
    contrast: "candidate_minus_baseline",
  },
  primary_inference_repeat_index: PRIMARY_INFERENCE_REPEAT_INDEX,
  confirmation: { mode: "disabled" },
} as const

const StableClaimListSchema = z
  .array(StableMeasurementClaimSchema)
  .length(REQUIRED_STABLE_CLAIMS.length)
  .readonly()
  .refine((claims) => new Set(claims).size === REQUIRED_STABLE_CLAIMS.length, {
    message: "stable claims must be unique and complete",
  })

const FixedHorizonPolicyV1Schema = z
  .object({
    alpha: z.number().gt(0).lt(1),
    non_inferiority_margin: z.number().gt(0).lt(1),
    minimum_pairs: z.number().int().positive(),
  })
  .strict()
  .readonly()

const CompletenessPolicySchema = z
  .object({ maximum_case_drop_rate: z.number().gte(0).lt(1) })
  .strict()
  .readonly()

const ConfirmationPolicyV1Schema = z.discriminatedUnion("mode", [
  z
    .object({ mode: z.literal("disabled") })
    .strict()
    .readonly(),
  z
    .object({
      mode: z.literal("enabled"),
      human_approved_non_inferiority_margin: z.number().gte(0.15).lte(0.2),
      gate_policy_digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
      baseline_pilot_digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
      calibration_bundle_digests: z
        .array(z.string().regex(/^sha256:[a-f0-9]{64}$/))
        .min(1)
        .readonly()
        .refine((digests) => new Set(digests).size === digests.length, {
          message: "calibration bundle digests must be unique",
        }),
      missingness: z
        .object({
          active: z.literal(true),
          maximum_arm_missing_rate_difference: z.number().gte(0).lte(1),
        })
        .strict()
        .readonly(),
    })
    .strict()
    .readonly(),
])

const AaPolicySchema = z
  .object({
    alpha: z.number().gt(0).lt(1),
    max_false_fail_probability: z.number().gt(0).lt(1).optional(),
    minimum_splits: z.number().int().positive(),
    minimum_agreement: z.number().gt(0).lte(1),
  })
  .strict()
  .readonly()

const PolicyV1BaseShape = {
  schema: z.literal("goppi.measurement_policy.v1"),
  expected_repeats: z.number().int().positive(),
  stable_claims: StableClaimListSchema,
  fixed_horizon: FixedHorizonPolicyV1Schema,
  completeness: CompletenessPolicySchema,
  primary_inference_repeat_index: z.literal(PRIMARY_INFERENCE_REPEAT_INDEX),
  confirmation: ConfirmationPolicyV1Schema,
  aa: AaPolicySchema,
} as const

const StablePolicyV1Schema = z
  .object({ ...PolicyV1BaseShape, profile: z.literal("stable") })
  .strict()
  .readonly()
  .superRefine(assertConfirmationMarginMatches)

const ExperimentalPolicyV1Schema = z
  .object({
    ...PolicyV1BaseShape,
    profile: z.literal("experimental"),
    sequential: z
      .object({
        enabled: z.literal(true),
        alpha: z.number().gt(0).lt(1),
        null_id: z.string().trim().min(1),
        max_observations: z.number().int().positive(),
        max_cost_usd: z.number().positive(),
        timeout_ms: z.number().int().positive(),
      })
      .strict()
      .readonly(),
    family: z
      .object({
        enabled: z.literal(true),
        alpha: z.number().gt(0).lt(1),
        maximum_hypotheses: z.number().int().positive(),
        global_filtration_required: z.literal(true),
      })
      .strict()
      .readonly(),
  })
  .strict()
  .readonly()
  .superRefine(assertConfirmationMarginMatches)

export const MeasurementPolicyV1Schema = z.discriminatedUnion("profile", [
  StablePolicyV1Schema,
  ExperimentalPolicyV1Schema,
])

const RepresentableV2AlphaSchema = z
  .number()
  .gt(0)
  .lt(0.5)
  .refine((alpha) => 1 - alpha < 1 && 1 - 2 * alpha > 0 && 1 - 2 * alpha < 1, {
    message: "alpha must have representable one-sided and two-sided tails",
  })

const PrimaryMetricV2Schema = z
  .object({
    kind: z.literal("paired_binary_task_success_rate"),
    success_source: z.literal("independent_verifier"),
    analysis_unit: z.literal("case"),
    contrast: z.literal("candidate_minus_baseline"),
  })
  .strict()
  .readonly()

const FixedHorizonPolicyV2Schema = z
  .object({
    alpha: RepresentableV2AlphaSchema,
    minimum_meaningful_improvement: z.number().gt(0).lt(1),
    non_inferiority_margin: z.number().gt(0).lt(1),
    minimum_pairs: z.number().int().positive(),
  })
  .strict()
  .readonly()

export const MeasurementPolicyV2Schema = z
  .object({
    schema: z.literal("goppi.measurement_policy.v2"),
    profile: z.literal("stable"),
    expected_repeats: z.number().int().positive(),
    stable_claims: StableClaimListSchema,
    primary_metric: PrimaryMetricV2Schema,
    fixed_horizon: FixedHorizonPolicyV2Schema,
    completeness: CompletenessPolicySchema,
    primary_inference_repeat_index: z.literal(PRIMARY_INFERENCE_REPEAT_INDEX),
    confirmation: z
      .object({ mode: z.literal("disabled") })
      .strict()
      .readonly(),
    aa: AaPolicySchema,
  })
  .strict()
  .readonly()

export const MeasurementPolicySchema = z.union([
  MeasurementPolicyV1Schema,
  MeasurementPolicyV2Schema,
])

export type MeasurementPolicyV1 = z.infer<typeof MeasurementPolicyV1Schema>
export type MeasurementPolicyV2 = z.infer<typeof MeasurementPolicyV2Schema>
export type MeasurementPolicy = z.infer<typeof MeasurementPolicySchema>

export const MeasurementRequestSchema = z
  .object({ input: MeasurementInputSchema, policy: MeasurementPolicySchema })
  .strict()
  .readonly()
  .superRefine((request, context) => {
    if (request.input.profile !== request.policy.profile) {
      context.addIssue({ code: "custom", message: "profile_policy_mismatch" })
    }
    if (request.input.expected_repeats !== request.policy.expected_repeats) {
      context.addIssue({ code: "custom", message: "profile_policy_mismatch" })
    }
  })

export type MeasurementRequest = z.infer<typeof MeasurementRequestSchema>

export function canonicalMeasurementPolicy(input: unknown): string {
  const policy = MeasurementPolicySchema.parse(input)
  const aa = { ...policy.aa }
  if (aa.max_false_fail_probability === undefined) delete aa.max_false_fail_probability
  const confirmation =
    policy.confirmation.mode === "disabled"
      ? policy.confirmation
      : {
          ...policy.confirmation,
          calibration_bundle_digests: [...policy.confirmation.calibration_bundle_digests].sort(),
        }
  return canonicalJson({
    ...policy,
    aa,
    stable_claims: [...policy.stable_claims].sort(),
    confirmation,
  })
}

export function calculateMeasurementPolicyDigest(input: unknown): string {
  const policy = MeasurementPolicySchema.parse(input)
  return calculateLengthPrefixedSha256([
    policy.schema === "goppi.measurement_policy.v2"
      ? "goppi:measurement-policy-digest:v2"
      : "goppi:measurement-policy-digest:v1",
    canonicalMeasurementPolicy(policy),
  ])
}

export function parseMeasurementPolicy(input: unknown): MeasurementPolicy {
  const parsed = MeasurementPolicySchema.safeParse(input)
  if (!parsed.success) {
    const budgetFields = new Set(["max_observations", "max_cost_usd", "timeout_ms"])
    const v1Parsed = MeasurementPolicyV1Schema.safeParse(input)
    const missingBudget =
      !v1Parsed.success &&
      v1Parsed.error.issues.some(
        (issue) => issue.code === "invalid_type" && budgetFields.has(String(issue.path.at(-1))),
      )
    throw measurementContractError(
      parsed.error,
      missingBudget ? "sequential_budget_required" : undefined,
    )
  }
  return parsed.data
}

export function parseMeasurementRequest(input: unknown): MeasurementRequest {
  const parsed = MeasurementRequestSchema.safeParse(input)
  if (!parsed.success) {
    throw measurementContractError(parsed.error)
  }
  return parsed.data
}

function assertConfirmationMarginMatches(
  policy: {
    readonly fixed_horizon: { readonly non_inferiority_margin: number }
    readonly confirmation:
      | Readonly<{ readonly mode: "disabled" }>
      | Readonly<{
          readonly mode: "enabled"
          readonly human_approved_non_inferiority_margin: number
        }>
  },
  context: z.RefinementCtx,
): void {
  if (
    policy.confirmation.mode === "enabled" &&
    policy.confirmation.human_approved_non_inferiority_margin !==
      policy.fixed_horizon.non_inferiority_margin
  ) {
    context.addIssue({ code: "custom", message: "confirmation margin must match fixed horizon" })
  }
}
