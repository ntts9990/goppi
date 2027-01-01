import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { comparisonPolicyProblem } from "./comparison-question-record.js"
import { MeasurementInputSchema, StableMeasurementClaimSchema } from "./contracts.js"
import {
  assertNotRemovedGoppiDocumentVersion,
  COMPARISON_POLICY_SCHEMA_V2,
  COMPARISON_POLICY_SCHEMA_V3,
} from "./document-version.js"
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
  schema: COMPARISON_POLICY_SCHEMA_V2,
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

const CompletenessPolicySchema = z
  .object({ maximum_case_drop_rate: z.number().gte(0).lt(1) })
  .strict()
  .readonly()

const AaPolicySchema = z
  .object({
    alpha: z.number().gt(0).lt(1),
    max_false_fail_probability: z.number().gt(0).lt(1).optional(),
    minimum_splits: z.number().int().positive(),
    minimum_agreement: z.number().gt(0).lte(1),
  })
  .strict()
  .readonly()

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
    schema: z.literal(COMPARISON_POLICY_SCHEMA_V2),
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

const ComparisonPolicyFields = {
  schema: z.literal(COMPARISON_POLICY_SCHEMA_V3),
  one_means: z.literal("pass"),
  error_per_direction: z.string(),
  improvement_threshold: z.string(),
  missing_outcomes: z.enum(["count_against_candidate", "refuse"]),
}
export const MeasurementPolicyV3Schema = z
  .discriminatedUnion("question", [
    z.strictObject({
      ...ComparisonPolicyFields,
      question: z.literal("improvement"),
      minimum_pairs: z.int().positive(),
      maximum_case_drop_rate: z.string().optional(),
    }),
    z.strictObject({
      ...ComparisonPolicyFields,
      question: z.literal("non_regression"),
      margin: z.string(),
    }),
  ])
  .superRefine(({ schema: _schema, ...fields }, context) => {
    const problem = comparisonPolicyProblem(fields)
    if (problem) context.addIssue({ code: "custom", message: problem.message })
  })
  .readonly()
export type MeasurementPolicyV3 = z.infer<typeof MeasurementPolicyV3Schema>
export const MeasurementPolicySchema = z.union([
  MeasurementPolicyV2Schema,
  MeasurementPolicyV3Schema,
])

export type MeasurementPolicyV2 = z.infer<typeof MeasurementPolicyV2Schema>
export type MeasurementPolicy = z.infer<typeof MeasurementPolicySchema>

export const MeasurementRequestSchema = z
  .object({ input: MeasurementInputSchema, policy: MeasurementPolicyV2Schema })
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
  assertNotRemovedGoppiDocumentVersion(input)
  const policy = MeasurementPolicySchema.parse(input)
  if (policy.schema === COMPARISON_POLICY_SCHEMA_V3) return canonicalJson(policy)
  const aa = { ...policy.aa }
  if (aa.max_false_fail_probability === undefined) delete aa.max_false_fail_probability
  return canonicalJson({
    ...policy,
    aa,
    stable_claims: [...policy.stable_claims].sort(),
  })
}

export function calculateMeasurementPolicyDigest(input: unknown): string {
  assertNotRemovedGoppiDocumentVersion(input)
  const policy = MeasurementPolicySchema.parse(input)
  return calculateLengthPrefixedSha256([
    policy.schema === COMPARISON_POLICY_SCHEMA_V3
      ? "goppi:measurement-policy-digest:v3"
      : "goppi:measurement-policy-digest:v2",
    canonicalMeasurementPolicy(policy),
  ])
}

export function parseMeasurementPolicy(input: unknown): MeasurementPolicy {
  assertNotRemovedGoppiDocumentVersion(input)
  const parsed = MeasurementPolicySchema.safeParse(input)
  if (!parsed.success) {
    throw measurementContractError(parsed.error)
  }
  return parsed.data
}

export function parseMeasurementRequest(input: unknown): MeasurementRequest {
  if (
    typeof input === "object" &&
    input !== null &&
    !Array.isArray(input) &&
    Object.hasOwn(input, "policy")
  ) {
    assertNotRemovedGoppiDocumentVersion((input as Readonly<Record<string, unknown>>)["policy"])
  }
  const parsed = MeasurementRequestSchema.safeParse(input)
  if (!parsed.success) {
    throw measurementContractError(parsed.error)
  }
  return parsed.data
}
