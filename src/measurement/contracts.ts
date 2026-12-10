import { z } from "zod"

import { DigestSchema, MeasurementReadSchema } from "../contracts/common.js"
import { ConditionAuditSchema } from "./condition-audit.js"
import { measurementContractError } from "./errors.js"
import { RunObservationSchema, resolveObservationDisposition } from "./observation-contracts.js"

export {
  type PlannedUnitDispositionV1,
  PlannedUnitDispositionV1Schema,
  type ResolvedObservationDisposition,
  type RunObservation,
  RunObservationSchema,
  resolveObservationDisposition,
} from "./observation-contracts.js"

export const StableMeasurementClaimSchema = z.enum([
  "catastrophe_absence",
  "target_improvement",
  "non_regression",
  "confirmation_readiness",
  "evaluation_reliability",
  "data_completeness",
  "selection_validity",
])

export type StableMeasurementClaim = z.infer<typeof StableMeasurementClaimSchema>

const STABLE_CLAIM_GATE_EFFECTS = {
  catastrophe_absence: "disqualifying",
  target_improvement: "validity",
  non_regression: "validity",
  confirmation_readiness: "validity",
  evaluation_reliability: "validity",
  data_completeness: "validity",
  selection_validity: "validity",
} as const satisfies Record<StableMeasurementClaim, "disqualifying" | "validity">

const VariantConfigSchema = z.object({ config_digest: DigestSchema }).strict().readonly()

export const MeasurementInputSchema = z
  .object({
    schema: z.literal("goppi.measurement_input.v1"),
    profile: z.enum(["stable", "experimental"]),
    expected_repeats: z.number().int().positive(),
    variants: z
      .object({ baseline: VariantConfigSchema, candidate: VariantConfigSchema })
      .strict()
      .readonly()
      .refine((variants) => variants.baseline.config_digest !== variants.candidate.config_digest, {
        message: "unmatched_variant",
      }),
    observations: z.array(RunObservationSchema).min(2).readonly(),
  })
  .strict()
  .readonly()
  .superRefine((input, context) => {
    const uniqueKeys = new Set<string>()
    for (const observation of input.observations) {
      const key = `${observation.variant}\u0000${observation.case_id}\u0000${observation.repeat_index}`
      if (uniqueKeys.has(key)) {
        context.addIssue({ code: "custom", message: "duplicate_pair_key" })
      }
      uniqueKeys.add(key)
    }

    for (const observation of input.observations) {
      if (observation.config_digest !== input.variants[observation.variant].config_digest) {
        context.addIssue({ code: "custom", message: "unmatched_variant" })
      }
      if (observation.repeat_index >= input.expected_repeats) {
        context.addIssue({ code: "custom", message: "missing_repeat" })
      }
    }

    const caseIds = new Set(input.observations.map((observation) => observation.case_id))
    for (const caseId of caseIds) {
      for (let repeatIndex = 0; repeatIndex < input.expected_repeats; repeatIndex += 1) {
        const pair = input.observations.filter(
          (observation) =>
            observation.case_id === caseId && observation.repeat_index === repeatIndex,
        )
        if (pair.length !== 2) continue
        const baseline = pair.find((observation) => observation.variant === "baseline")
        const candidate = pair.find((observation) => observation.variant === "candidate")
        if (baseline === undefined || candidate === undefined) {
          context.addIssue({ code: "custom", message: "missing_repeat" })
          continue
        }
        if (baseline.condition_digest !== candidate.condition_digest) {
          context.addIssue({ code: "custom", message: "mismatched_condition" })
        }
      }
    }

    if (
      input.profile === "stable" &&
      input.observations.some((observation) => {
        const disposition = resolveObservationDisposition(observation)
        return disposition.kind === "observed" && disposition.outcome.kind === "scalar"
      })
    ) {
      context.addIssue({ code: "custom", message: "stable_scalar_outcome" })
    }
  })

export type MeasurementInput = z.infer<typeof MeasurementInputSchema>

const IntervalEvidenceSchema = z
  .object({
    kind: z.literal("interval"),
    estimate: z.number().finite(),
    level: z.number().gt(0).lt(1),
    low: z.number().finite(),
    high: z.number().finite(),
  })
  .strict()
  .readonly()
  .refine((evidence) => evidence.low <= evidence.estimate && evidence.estimate <= evidence.high, {
    message: "estimate must lie inside interval",
  })

const EValueEvidenceSchema = z
  .object({
    kind: z.literal("e_value"),
    e_value: z.number().finite().positive(),
    null_id: z.string().trim().min(1),
  })
  .strict()
  .readonly()

const ReliabilityEvidenceSchema = z
  .object({ kind: z.literal("reliability"), score: z.number().gte(0).lte(1) })
  .strict()
  .readonly()

const CountEvidenceSchema = z
  .object({
    kind: z.literal("counts"),
    expected: z.number().int().nonnegative(),
    observed: z.number().int().nonnegative(),
  })
  .strict()
  .readonly()
  .refine((evidence) => evidence.observed <= evidence.expected, {
    message: "observed count must not exceed expected count",
  })

const ClaimReadSchema = z
  .object({
    claim_id: StableMeasurementClaimSchema,
    read: MeasurementReadSchema,
    gate_effect: z.enum(["disqualifying", "validity", "advisory"]),
    evidence: z.discriminatedUnion("kind", [
      IntervalEvidenceSchema,
      EValueEvidenceSchema,
      ReliabilityEvidenceSchema,
      CountEvidenceSchema,
    ]),
    limitations: z.array(z.string().trim().min(1)).readonly(),
  })
  .strict()
  .readonly()
  .superRefine((claim, context) => {
    if (
      claim.evidence.kind !== "e_value" &&
      claim.gate_effect !== STABLE_CLAIM_GATE_EFFECTS[claim.claim_id]
    ) {
      context.addIssue({ code: "custom", message: "claim gate effect does not match policy" })
    }
    if (claim.evidence.kind === "e_value" && claim.gate_effect !== "advisory") {
      context.addIssue({ code: "custom", message: "experimental e-values must be advisory" })
    }
    if (claim.evidence.kind === "e_value" && claim.read !== "not_measured") {
      context.addIssue({
        code: "custom",
        message: "experimental e-values cannot read stable claims",
      })
    }
  })

export const MeasurementOutputSchema = z
  .object({
    schema: z.literal("goppi.measurement_output.v1"),
    profile: z.enum(["stable", "experimental"]),
    condition_audit: ConditionAuditSchema,
    claims: z.array(ClaimReadSchema).min(1).readonly(),
  })
  .strict()
  .readonly()
  .superRefine((output, context) => {
    if (new Set(output.claims.map((claim) => claim.claim_id)).size !== output.claims.length) {
      context.addIssue({ code: "custom", message: "claim IDs must be unique" })
    }
    if (
      output.profile === "stable" &&
      output.claims.some((claim) => claim.evidence.kind === "e_value")
    ) {
      context.addIssue({ code: "custom", message: "stable profile cannot contain e-values" })
    }
  })

export type MeasurementOutput = z.infer<typeof MeasurementOutputSchema>

export function parseMeasurementInput(input: unknown): MeasurementInput {
  const parsed = MeasurementInputSchema.safeParse(input)
  if (!parsed.success) {
    throw measurementContractError(parsed.error)
  }
  return parsed.data
}

export function parseMeasurementOutput(input: unknown): MeasurementOutput {
  const parsed = MeasurementOutputSchema.safeParse(input)
  if (!parsed.success) {
    const hasInvalidEValue = parsed.error.issues.some((issue) => issue.path.includes("e_value"))
    throw measurementContractError(parsed.error, hasInvalidEValue ? "invalid_e_value" : undefined)
  }
  return parsed.data
}
