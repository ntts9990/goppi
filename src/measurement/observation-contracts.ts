import { z } from "zod"

import { AgentAnswerDetailSchema, VerifierInfraDetailSchema } from "../binding/outcome-detail.js"
import { DigestSchema } from "../contracts/common.js"

// The closed detail sets are defined with the binding contracts, which the evidence schema
// needs them for, and are re-exported here for the measurement code that routes by them.
export {
  AGENT_ANSWER_REJECTION,
  AGENT_ANSWER_REJECTIONS,
  type AgentAnswerDetail,
  AgentAnswerDetailSchema,
  type AgentAnswerRejection,
  COMPANION_TEST_INDETERMINATE,
  KNOWN_VERIFIER_INFRA_REASONS,
  UNRECOGNIZED_VERIFIER_REASON,
  type VerifierInfraDetail,
  VerifierInfraDetailSchema,
} from "../binding/outcome-detail.js"

const VariantSchema = z.enum(["baseline", "candidate"])
const MeasuredOutcomeSchema = z.discriminatedUnion("kind", [
  z
    .object({ kind: z.literal("binary"), value: z.boolean() })
    .strict()
    .readonly(),
  z
    .object({ kind: z.literal("scalar"), value: z.number().gte(0).lte(1) })
    .strict()
    .readonly(),
])

const AttemptedUnitShape = {
  schema: z.literal("goppi.planned_unit_disposition.v1"),
  attempts: z.number().int().positive(),
  source_receipt_digest: DigestSchema,
} as const

export const PlannedUnitDispositionV1Schema = z.union([
  z
    .object({
      ...AttemptedUnitShape,
      kind: z.literal("observed"),
      outcome: MeasuredOutcomeSchema,
    })
    .strict()
    .readonly(),
  z
    .object({
      ...AttemptedUnitShape,
      kind: z.literal("endpoint_failure"),
      reason: z.enum(["agent_timeout", "agent_budget", "agent_build"]),
    })
    .strict()
    .readonly(),
  z
    .object({
      ...AttemptedUnitShape,
      kind: z.literal("endpoint_failure"),
      reason: z.literal("agent_answer"),
      detail: AgentAnswerDetailSchema,
    })
    .strict()
    .readonly(),
  z
    .object({
      ...AttemptedUnitShape,
      kind: z.literal("missing"),
      reason: z.enum(["infra", "exhausted_retries", "unplanned_image", "abstained"]),
    })
    .strict()
    .readonly(),
  /** `detail` records the verifier's own reason; it is omitted when none was recorded. */
  z
    .object({
      ...AttemptedUnitShape,
      kind: z.literal("missing"),
      reason: z.literal("verifier_infra"),
      detail: VerifierInfraDetailSchema.optional(),
    })
    .strict()
    .readonly(),
  z
    .object({
      schema: z.literal("goppi.planned_unit_disposition.v1"),
      kind: z.literal("missing"),
      reason: z.literal("not_started"),
      attempts: z.literal(0),
    })
    .strict()
    .readonly(),
])

export type PlannedUnitDispositionV1 = z.infer<typeof PlannedUnitDispositionV1Schema>
export type ResolvedObservationDisposition =
  | Readonly<{
      kind: "observed"
      outcome: z.infer<typeof MeasuredOutcomeSchema>
      attempts: number
    }>
  | Extract<PlannedUnitDispositionV1, { kind: "endpoint_failure" | "missing" }>

export const RunObservationSchema = z
  .object({
    case_id: z.string().trim().min(1),
    repeat_index: z.number().int().nonnegative(),
    variant: VariantSchema,
    config_digest: DigestSchema,
    condition_digest: DigestSchema,
    outcome: z.union([MeasuredOutcomeSchema, PlannedUnitDispositionV1Schema]),
  })
  .strict()
  .readonly()

export type RunObservation = z.infer<typeof RunObservationSchema>

export function resolveObservationDisposition(
  observation: RunObservation,
): ResolvedObservationDisposition {
  switch (observation.outcome.kind) {
    case "binary":
    case "scalar":
      return { kind: "observed", outcome: observation.outcome, attempts: 1 }
    case "observed":
      return {
        kind: "observed",
        outcome: observation.outcome.outcome,
        attempts: observation.outcome.attempts,
      }
    case "endpoint_failure":
    case "missing":
      return observation.outcome
    default:
      return assertNever(observation.outcome)
  }
}

function assertNever(value: never): never {
  throw new TypeError(`unexpected observation disposition: ${String(value)}`)
}
