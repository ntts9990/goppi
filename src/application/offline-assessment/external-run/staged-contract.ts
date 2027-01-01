import { z } from "zod"

import { Base64Salt32Schema } from "../../../contracts/common.js"
import { ExternalRunSpecSchema, hasNestedCommits } from "../../../contracts/external-run.js"
import { GateClaimPolicySchema } from "../../../evidence/gate-claim-policy.js"
import {
  CommonPairedPolicySchema,
  calculateCommonPaired,
} from "../../../measurement/common-paired.js"

export const EXTERNAL_STAGE_CLAIMS = [
  "external_conditions",
  "external_controls",
  "external_paired_effect",
] as const
const stageFields = {
  split: z.enum(["explore", "confirm"]),
  cases: ExternalRunSpecSchema.shape.cases,
  verifier_profile: z.enum(["operator_json_stdio_v1", "goppi_exact_match_v1"]),
  repeats: ExternalRunSpecSchema.shape.repeats,
  policy: ExternalRunSpecSchema.shape.policy,
  statistics_policy: CommonPairedPolicySchema,
  minimum_meaningful_improvement: z.number().finite().gt(0).lt(1),
}
const stage = <Stage extends "same_batch" | "held_in" | "held_out">(name: Stage) =>
  z.object({ stage: z.literal(name), ...stageFields }).strict()

export const ExternalStagedSpecSchema = z
  .object({
    schema: z.literal("goppi.external_staged_spec.v1"),
    import_alias: ExternalRunSpecSchema.shape.import_alias,
    plan: z
      .object({
        shape: z.literal("staged"),
        stages: z.tuple([stage("same_batch"), stage("held_in"), stage("held_out")]),
      })
      .strict(),
    runner: ExternalRunSpecSchema.shape.runner,
    arms: ExternalRunSpecSchema.shape.arms,
    gate_claim_policy: GateClaimPolicySchema,
    evidence_profile: z.literal("verified_external_stage_signals.v1"),
  })
  .strict()
  .superRefine((spec, context) => {
    // An attached result names its arm by the value alone.
    if (spec.arms.baseline.value === spec.arms.candidate.value)
      context.addIssue({ code: "custom", message: "arms must differ" })
    if (hasNestedCommits(spec.arms))
      context.addIssue({
        code: "custom",
        message: "one commit must not be the start of the other",
      })
    const seen = new Set<string>()
    for (const stageSpec of spec.plan.stages) {
      if (stageSpec.split !== (stageSpec.stage === "held_out" ? "confirm" : "explore"))
        context.addIssue({ code: "custom", message: "stage and split differ" })
      if (stageSpec.stage === "held_out" && stageSpec.policy.nonce_pointer === null)
        context.addIssue({ code: "custom", message: "held out requires nonce binding" })
      if (
        stageSpec.policy.attempt_policy === "first_reserved_attempt" &&
        stageSpec.policy.nonce_pointer === null
      )
        context.addIssue({
          code: "custom",
          message: "first reserved attempt requires nonce binding",
        })
      if (
        (stageSpec.policy.invariant_pointer === null) !==
        (stageSpec.policy.invariant_expected === null)
      )
        context.addIssue({
          code: "custom",
          message: "fixed condition needs pointer and expected value",
        })
      if (stageSpec.policy.invariant_expected === null)
        context.addIssue({
          code: "custom",
          message: "staged gate requires a declared fixed condition",
        })
      if (
        stageSpec.verifier_profile === "goppi_exact_match_v1" &&
        stageSpec.cases.some((item) => item.verifier_source !== "goppi:exact-match:v1")
      )
        context.addIssue({ code: "custom", message: "built-in verifier source marker differs" })
      if (stageSpec.cases.length * stageSpec.repeats * 2 > 80)
        context.addIssue({ code: "custom", message: "stage slot limit exceeded" })
      const ids = stageSpec.cases.map((item) => item.case_id)
      if (
        new Set(ids).size !== ids.length ||
        ids.some(
          (item, index) =>
            index > 0 && Buffer.compare(Buffer.from(ids[index - 1] ?? ""), Buffer.from(item)) >= 0,
        )
      )
        context.addIssue({
          code: "custom",
          message: "case IDs must be unique and bytewise ascending",
        })
      if (stageSpec.stage === "held_out" && ids.some((id) => seen.has(id)))
        context.addIssue({
          code: "custom",
          message: "held-out cases must not appear in development stages",
        })
      for (const id of ids) seen.add(id)
      const claims = spec.gate_claim_policy.required_claims[stageSpec.stage]
        .map((item) => item.claim_id)
        .sort()
      if (
        claims.length !== EXTERNAL_STAGE_CLAIMS.length ||
        claims.some((claim, index) => claim !== EXTERNAL_STAGE_CLAIMS[index])
      )
        context.addIssue({ code: "custom", message: "external gate claim set differs" })
      try {
        calculateCommonPaired(
          {
            schema: "goppi_eosa.paired_binary_common_input.v1",
            stage: stageSpec.stage,
            split: stageSpec.split,
            primary_repeat_index: 0,
            additional_repeat_slots_excluded: stageSpec.cases.length * (stageSpec.repeats - 1) * 2,
            cases: stageSpec.cases.map((item) => ({
              case_id: item.case_id,
              baseline: { status: "missing", reason: "not_started" },
              candidate: { status: "missing", reason: "not_started" },
            })),
          },
          stageSpec.statistics_policy,
        )
      } catch {
        context.addIssue({
          code: "custom",
          message: "statistics policy does not fit planned cases",
        })
      }
    }
  })

export type ExternalStagedSpec = z.infer<typeof ExternalStagedSpecSchema>
export type ExternalStageSpec = ExternalStagedSpec["plan"]["stages"][number]
export const ExternalStagedDeclarationSchema = z
  .object({
    schema: z.literal("goppi.external_staged_declaration.v1"),
    spec: ExternalStagedSpecSchema,
    assignment_salt: Base64Salt32Schema,
  })
  .strict()
