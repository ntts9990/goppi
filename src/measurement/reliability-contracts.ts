import { z } from "zod"

import { DigestSchema } from "../contracts/common.js"
import { AcceptanceDecisionSchema } from "../gates/decision-contract.js"
import { ConditionAuditSchema } from "./condition-audit.js"

const AaUnavailableStatusSchema = z.enum(["stopped", "incomplete", "digest_invalid"])

const PseudoAaSplitSchema = z.discriminatedUnion("status", [
  z
    .object({
      kind: z.literal("pseudo_aa"),
      split_id: z.string().trim().min(1),
      dependent: z.literal(true),
      status: z.literal("completed"),
      decision: AcceptanceDecisionSchema,
    })
    .strict()
    .readonly(),
  z
    .object({
      kind: z.literal("pseudo_aa"),
      split_id: z.string().trim().min(1),
      dependent: z.literal(true),
      status: AaUnavailableStatusSchema,
    })
    .strict()
    .readonly(),
])

const TrueAaSplitSchema = z.discriminatedUnion("status", [
  z
    .object({
      kind: z.literal("true_aa"),
      split_id: z.string().trim().min(1),
      independent: z.literal(true),
      status: z.literal("completed"),
      decision: AcceptanceDecisionSchema,
    })
    .strict()
    .readonly(),
  z
    .object({
      kind: z.literal("true_aa"),
      split_id: z.string().trim().min(1),
      independent: z.literal(true),
      status: AaUnavailableStatusSchema,
    })
    .strict()
    .readonly(),
])

const TrueAaPolicySchema = z
  .object({
    planned_splits: z.number().int().positive().max(10_000),
    max_false_positives: z.number().int().nonnegative(),
    nominal_fpr: z.number().gt(0).lt(1),
    max_false_fail_probability: z.number().gt(0).lt(1),
  })
  .strict()
  .readonly()
  .superRefine((policy, context) => {
    if (policy.max_false_positives >= policy.planned_splits) {
      context.addIssue({
        code: "custom",
        path: ["max_false_positives"],
        message: "true A/A false-positive tolerance must be below planned splits",
      })
      return
    }
    const falseFailProbability = binomialExceedanceProbability(
      policy.planned_splits,
      policy.nominal_fpr,
      policy.max_false_positives,
    )
    if (
      compareBinomialTail(
        falseFailProbability,
        policy.max_false_fail_probability,
        policy.planned_splits,
      ) === "exceeds"
    ) {
      context.addIssue({
        code: "custom",
        path: ["max_false_fail_probability"],
        message: `exact binomial false-fail probability ${falseFailProbability} exceeds policy bound`,
      })
    }
  })

export const AaCalibrationV2Schema = z
  .object({
    schema: z.literal("goppi.aa_calibration.v2"),
    null_harness_digest: DigestSchema,
    gate_policy_digest: DigestSchema,
    policy: TrueAaPolicySchema,
    pseudo_aa: z.array(PseudoAaSplitSchema).readonly(),
    true_aa: z.array(TrueAaSplitSchema).readonly(),
  })
  .strict()
  .readonly()
  .superRefine((calibration, context) => {
    const splitIds = [...calibration.pseudo_aa, ...calibration.true_aa].map(
      (split) => split.split_id,
    )
    if (new Set(splitIds).size !== splitIds.length) {
      context.addIssue({ code: "custom", message: "A/A split IDs must be unique" })
    }
    if (calibration.true_aa.length > calibration.policy.planned_splits) {
      context.addIssue({
        code: "custom",
        path: ["true_aa"],
        message: "true A/A evidence exceeds the predeclared split count",
      })
    }
    for (const split of [...calibration.pseudo_aa, ...calibration.true_aa]) {
      if (
        split.status === "completed" &&
        split.decision.claim_policy_digest !== calibration.gate_policy_digest
      ) {
        context.addIssue({
          code: "custom",
          message: `A/A split ${split.split_id} used a different gate policy`,
        })
      }
    }
  })

export type AaCalibrationV2 = z.infer<typeof AaCalibrationV2Schema>

export const AaPipelineReplaySchema = AaCalibrationV2Schema
export type AaPipelineReplay = AaCalibrationV2

export const ReliabilityRequestSchema = z
  .object({
    expected_case_ids: z.array(z.string().trim().min(1)).min(1).readonly(),
    expected_repeats: z.number().int().positive(),
    observations: z
      .array(
        z
          .object({
            case_id: z.string().trim().min(1),
            repeat_index: z.number().int().nonnegative(),
            variant: z.enum(["baseline", "candidate"]),
            condition_digest: z.string().trim().min(1),
            outcome: z.boolean(),
          })
          .strict()
          .readonly(),
      )
      .readonly(),
    aa_replays: z.array(AaCalibrationV2Schema).readonly(),
    policy: z
      .object({
        alpha: z.number().gt(0).lt(1),
        max_false_fail_probability: z.number().gt(0).lt(1).optional(),
        minimum_splits: z.number().int().positive(),
        minimum_agreement: z.number().gt(0).lte(1),
      })
      .strict()
      .readonly(),
    condition_audit: ConditionAuditSchema,
  })
  .strict()
  .readonly()
  .superRefine((request, context) => {
    const splitIds = request.aa_replays.flatMap((calibration) =>
      [...calibration.pseudo_aa, ...calibration.true_aa].map((split) => split.split_id),
    )
    if (new Set(splitIds).size !== splitIds.length) {
      context.addIssue({ code: "custom", message: "A/A split IDs must be globally unique" })
    }
    const observationKeys = request.observations.map(
      (observation) =>
        `${observation.variant}\u0000${observation.case_id}\u0000${observation.repeat_index}`,
    )
    if (new Set(observationKeys).size !== observationKeys.length) {
      context.addIssue({ code: "custom", message: "repeat observation keys must be unique" })
    }
  })

export type ReliabilityRequest = z.infer<typeof ReliabilityRequestSchema>

/** Near a floating-point boundary, withhold the A/A read instead of certifying an inequality. */
export function compareBinomialTail(
  tail: number,
  bound: number,
  trials: number,
): "within" | "exceeds" | "uncertain" {
  if (tail === 0 || !Number.isFinite(tail)) return "uncertain"
  if (Math.max(tail, bound) < 2 ** -1022) return "uncertain"
  const uncertainty = 64 * trials * Number.EPSILON * Math.max(tail, bound)
  if (uncertainty === 0) return "uncertain"
  if (tail + uncertainty <= bound) return "within"
  if (tail - uncertainty > bound) return "exceeds"
  return "uncertain"
}

export function binomialExceedanceProbability(
  trials: number,
  probability: number,
  maximumSuccesses: number,
): number {
  if (maximumSuccesses >= trials || probability === 0) return 0
  if (maximumSuccesses < 0 || probability === 1) return 1

  // Normalize at the mode so neither the tiny all-failure mass nor n! must be formed.
  const mode = Math.min(trials, Math.floor((trials + 1) * probability))
  const weights = new Float64Array(trials + 1)
  weights[mode] = 1
  const upRatio = probability / (1 - probability)
  for (let successes = mode + 1; successes <= trials; successes += 1) {
    weights[successes] =
      (weights[successes - 1] ?? 0) * ((trials - successes + 1) / successes) * upRatio
  }
  const downRatio = (1 - probability) / probability
  for (let successes = mode - 1; successes >= 0; successes -= 1) {
    weights[successes] =
      (weights[successes + 1] ?? 0) * ((successes + 1) / (trials - successes)) * downRatio
  }
  const total = compensatedSum(weights, 0)
  const tail = compensatedSum(weights, maximumSuccesses + 1)
  return tail / total
}

function compensatedSum(values: Float64Array, start: number): number {
  let sum = 0
  let compensation = 0
  for (let index = start; index < values.length; index += 1) {
    const value = values[index] ?? 0
    const next = sum + value
    compensation += Math.abs(sum) >= Math.abs(value) ? sum - next + value : value - next + sum
    sum = next
  }
  return sum + compensation
}
