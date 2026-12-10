import { z } from "zod"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { DigestSchema } from "../../contracts/common.js"
import {
  CompletionPayloadSchema,
  LocalAaExecutionAssuranceV1Schema,
  LocalAaPairSummaryV1Schema,
  ResultPayloadSchema,
} from "./contracts.js"
import { checkNativeAaContent, sealNativeAa, verifyNativeAa } from "./native-authentication.js"
import { checkLocalAaSummary } from "./summary-validation.js"
export const LocalAaExecutionAssuranceV2Schema = LocalAaExecutionAssuranceV1Schema.unwrap()
  .omit({ distinct_runner_container_ids: true, distinct_verifier_container_ids: true })
  .extend({
    backend: z.literal("native"),
    distinct_runner_process_instances: z.number().int().nonnegative(),
    distinct_verifier_process_instances: z.number().int().nonnegative(),
    authenticated_attempt_ids: z
      .array(z.string().regex(/^[a-f0-9]{64}$/))
      .readonly()
      .refine((ids) => new Set(ids).size === ids.length),
    native_isolation: z.literal("trusted_local_no_hostile_code_containment"),
  })
  .strict()
  .readonly()
export type LocalAaExecutionAssuranceV2 = z.infer<typeof LocalAaExecutionAssuranceV2Schema>
const resultObject = ResultPayloadSchema.unwrap()
  .extend({
    schema: z.literal("goppi.local_aa_pair_result.v2"),
    backend: z.literal("native"),
    execution_assurance: LocalAaExecutionAssuranceV2Schema,
  })
  .strict()
export const NativeAaResultPayloadSchema = resultObject.readonly()
export const LocalAaPairResultV2Schema = resultObject
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    checkNativeAaContent(value, "result", context)
    const complete = value.projection.missing_pairs === 0
    if (
      (complete && (value.status !== "complete" || value.terminal_reason !== "completed")) ||
      (!complete && (value.status !== "partial" || value.terminal_reason === "completed"))
    )
      context.addIssue({ code: "custom", message: "native A/A status mismatch" })
    if (
      canonicalJson(value.execution_assurance.authenticated_attempt_ids) !==
      canonicalJson(value.process_observation_references.map((reference) => reference.attempt_id))
    )
      context.addIssue({ code: "custom", message: "native A/A assurance reference mismatch" })
  })
export type LocalAaPairResultV2 = z.infer<typeof LocalAaPairResultV2Schema>
const completionObject = CompletionPayloadSchema.unwrap()
  .extend({ schema: z.literal("goppi.local_aa_pair_completion.v2"), backend: z.literal("native") })
  .strict()
export const LocalAaPairCompletionV2Schema = completionObject
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) => checkNativeAaContent(value, "completion", context))
export type LocalAaPairCompletionV2 = z.infer<typeof LocalAaPairCompletionV2Schema>
export const LocalAaPairSummaryV2Schema = z
  .object({
    ...LocalAaPairSummaryV1Schema.unwrap().shape,
    schema: z.literal("goppi.local_aa_pair_summary.v2"),
    backend: z.literal("native"),
    execution_assurance: LocalAaExecutionAssuranceV2Schema,
  })
  .strict()
  .readonly()
  .superRefine(checkLocalAaSummary)
export type LocalAaPairSummaryV2 = z.infer<typeof LocalAaPairSummaryV2Schema>
export const sealNativeAaResult = (input: unknown, key: Uint8Array) =>
  sealNativeAa(LocalAaPairResultV2Schema, "result", NativeAaResultPayloadSchema.parse(input), key)
export const sealNativeAaCompletion = (input: unknown, key: Uint8Array) =>
  sealNativeAa(LocalAaPairCompletionV2Schema, "completion", completionObject.parse(input), key)
export const verifyNativeAaResult = (input: unknown, key: Uint8Array) =>
  verifyNativeAa(LocalAaPairResultV2Schema, "result", input, key)
export const verifyNativeAaCompletion = (input: unknown, key: Uint8Array) =>
  verifyNativeAa(LocalAaPairCompletionV2Schema, "completion", input, key)
