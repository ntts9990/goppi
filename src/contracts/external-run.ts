import { z } from "zod"

import { PORTABLE_PATH_SEGMENT } from "./path-segment.js"

const id = z.string().regex(PORTABLE_PATH_SEGMENT)
export const ExternalImportAliasSchema = id.max(64)
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u)
const boundedText = z
  .string()
  .min(1)
  .max(1_048_576)
  .refine((value) => value.isWellFormed())
  // The verifier request carries each text whole and bounds it in UTF-8 bytes.
  .refine((value) => Buffer.byteLength(value) <= 1_048_576)
/**
 * An export repeats each fixed condition for every case and arm. This limit keeps the largest plan
 * inside the 1 MiB that an exchange reader accepts, whatever the text escapes to.
 */
export const ExternalFixedConditionSchema = boundedText.refine(
  (value) => Buffer.byteLength(value) <= 1_024,
)
const armIdentity = z
  .object({ kind: z.enum(["git_commit", "package_version", "opaque_label"]), value: id })
  .strict()
const caseSchema = z
  .object({
    case_id: id,
    instruction: boundedText.refine((value) => value.trim().length > 0),
    private_material: boundedText,
    verifier_source: boundedText.max(65_536),
    control_pass: boundedText,
    control_fail: boundedText,
  })
  .strict()

/** External execution is a declaration only. It is never an executable runner profile. */
/** Whether one commit is the start of the other. The shorter value would name both commits. */
export function hasNestedCommits(
  arms: Readonly<Record<"baseline" | "candidate", z.infer<typeof armIdentity>>>,
): boolean {
  const { baseline, candidate } = arms
  return (
    baseline.kind === "git_commit" &&
    candidate.kind === "git_commit" &&
    baseline.value !== candidate.value &&
    (baseline.value.startsWith(candidate.value) || candidate.value.startsWith(baseline.value))
  )
}

export const ExternalRunSpecSchema = z
  .object({
    schema: z.literal("goppi.external_run_spec.v1"),
    import_alias: ExternalImportAliasSchema,
    plan: z
      .object({
        shape: z.literal("single_stage"),
        stage: z.enum(["same_batch", "held_out"]),
        split: z.enum(["explore", "confirm"]),
      })
      .strict(),
    runner: z
      .object({
        profile: z.literal("external_declared_v1"),
        runner_name: id,
        model_route: id,
        human_in_loop: z.enum(["none", "scripted_confirmation", "real_person", "mixed"]),
        identity_assurance: z.literal("declared"),
      })
      .strict(),
    verifier_profile: z.enum(["operator_json_stdio_v1", "goppi_exact_match_v1"]).optional(),
    arms: z.object({ baseline: armIdentity, candidate: armIdentity }).strict(),
    cases: z.array(caseSchema).min(1).max(40),
    repeats: z.number().int().min(1).max(10),
    policy: z
      .object({
        attempt_policy: z.enum(["first_reserved_attempt", "declared_selection"]),
        max_infra_retries: z.number().int().min(0).max(3),
        invariant_mismatch: z.enum(["record", "exclude"]),
        nonce_pointer: z.string().startsWith("/").max(128).nullable(),
        answer_pointer: z.string().startsWith("/").max(128),
        treatment_pointer: z.string().startsWith("/").max(128),
        invariant_pointer: z.string().startsWith("/").max(128).nullable(),
        invariant_expected: ExternalFixedConditionSchema.nullable(),
        forbidden_pointers: z.array(z.string().startsWith("/").max(128)).max(16),
      })
      .strict(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.plan.split !== (value.plan.stage === "held_out" ? "confirm" : "explore"))
      ctx.addIssue({ code: "custom", message: "stage and split differ" })
    // An attached result names its arm by the value alone.
    if (value.arms.baseline.value === value.arms.candidate.value)
      ctx.addIssue({ code: "custom", message: "arms must differ" })
    if (hasNestedCommits(value.arms))
      ctx.addIssue({ code: "custom", message: "one commit must not be the start of the other" })
    const ids = value.cases.map((item) => item.case_id)
    if (
      new Set(ids).size !== ids.length ||
      ids.some(
        (item, index) =>
          index > 0 && Buffer.compare(Buffer.from(ids[index - 1] ?? ""), Buffer.from(item)) >= 0,
      )
    )
      ctx.addIssue({ code: "custom", message: "case IDs must be unique and bytewise ascending" })
    if (value.plan.stage === "held_out" && value.policy.nonce_pointer === null)
      ctx.addIssue({ code: "custom", message: "held out requires a nonce" })
    if (
      value.policy.attempt_policy === "first_reserved_attempt" &&
      value.policy.nonce_pointer === null
    )
      ctx.addIssue({ code: "custom", message: "first reserved attempt requires a nonce" })
    if (value.cases.length * value.repeats * 2 > 80)
      ctx.addIssue({ code: "custom", message: "slot limit exceeded" })
    if ((value.policy.invariant_pointer === null) !== (value.policy.invariant_expected === null))
      ctx.addIssue({ code: "custom", message: "fixed condition needs pointer and expected value" })
    if (
      value.verifier_profile === "goppi_exact_match_v1" &&
      value.cases.some((item) => item.verifier_source !== "goppi:exact-match:v1")
    )
      ctx.addIssue({ code: "custom", message: "built-in verifier source marker differs" })
  })

export const ExternalReviewSchema = z
  .object({
    schema: z.literal("goppi.external_review_declaration.v1"),
    import_alias: ExternalImportAliasSchema,
    spec_digest: digest,
    reviewer_id: id,
    reviewed_at: z.string().datetime(),
    reviewed_private_material: z.literal(true),
    acknowledged_unverified_runner_identity: z.literal(true),
    acknowledged_trusted_verifier: z.literal(true),
  })
  .strict()

export type ExternalRunSpec = z.infer<typeof ExternalRunSpecSchema>
export type ExternalReview = z.infer<typeof ExternalReviewSchema>
