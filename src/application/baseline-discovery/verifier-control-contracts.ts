import { createHash } from "node:crypto"
import { z } from "zod"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { DigestSchema } from "../../contracts/common.js"
import { LocalAliasSchema } from "../../contracts/local-alias.js"
import { VerifierOutcomeSchema } from "../../verifier/response.js"
import {
  checkNativeAaContent,
  sealNativeAa,
  verifyNativeAa,
} from "../local-aa/native-authentication.js"

export const BASELINE_VERIFIER_CONTROL_LIMITS = Object.freeze({
  maxControls: 64,
  maxSuites: 64,
  maxSpecBytes: 8 * 1024 * 1024,
  maxPrivateExploreBytes: 8 * 1024 * 1024,
  maxArtifactBytes: 1024 * 1024,
  maxMetadataBytes: 64 * 1024 * 1024,
  maxControlStoreEntries: 1280,
  maxScanMilliseconds: 30_000,
  maxEffectiveTimeoutTotalMs: 1_800_000,
})

const ControlIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:-]+$/u)
const ExpectedControlOutcomeSchema = z
  .union([
    VerifierOutcomeSchema.options[0],
    VerifierOutcomeSchema.options[2],
    VerifierOutcomeSchema.options[3],
  ])
  .readonly()

export const BaselineVerifierControlSuiteSpecSchema = z
  .object({
    schema: z.literal("goppi.baseline_verifier_control_suite.v1"),
    suite_id: LocalAliasSchema,
    controls: z
      .array(
        z
          .object({
            control_id: ControlIdSchema,
            case_id: z.string().min(1).max(1024),
            assistant_output: z.string().max(1024 * 1024),
            expected_outcome: ExpectedControlOutcomeSchema,
          })
          .strict()
          .readonly(),
      )
      .min(2)
      .max(BASELINE_VERIFIER_CONTROL_LIMITS.maxControls)
      .readonly(),
  })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    if (new Set(value.controls.map(({ control_id: id }) => id)).size !== value.controls.length)
      context.addIssue({ code: "custom", path: ["controls"], message: "duplicate control id" })
    const binary = value.controls.flatMap(({ expected_outcome: outcome }) =>
      outcome.kind === "binary" ? [outcome.value] : [],
    )
    if (!binary.includes(true) || !binary.includes(false))
      context.addIssue({ code: "custom", path: ["controls"], message: "true/false required" })
  })

export type BaselineVerifierControlSuiteSpec = z.infer<
  typeof BaselineVerifierControlSuiteSpecSchema
>

const ControlMetadataSchema = z
  .object({
    control_id: ControlIdSchema,
    case_id: z.string().min(1),
    expected_outcome: ExpectedControlOutcomeSchema,
    attempt_id: z.string().regex(/^[a-f0-9]{64}$/u),
    request_digest: DigestSchema,
  })
  .strict()
  .readonly()

const IntentPayloadSchema = z
  .object({
    schema: z.literal("goppi.baseline_verifier_control_intent.v1"),
    alias: LocalAliasSchema,
    suite_id: LocalAliasSchema,
    preparation_digest: DigestSchema,
    input_binding_digest: DigestSchema,
    spec_digest: DigestSchema,
    controls: z.array(ControlMetadataSchema).min(2).max(64).readonly(),
  })
  .strict()
  .readonly()

export const BaselineVerifierControlIntentSchema = IntentPayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) =>
    checkNativeAaContent(value, "baseline-verifier-control-intent", context),
  )
export type BaselineVerifierControlIntent = z.infer<typeof BaselineVerifierControlIntentSchema>

export const VerifierControlObservedCategorySchema = z.enum([
  "binary_true",
  "binary_false",
  "unknown",
  "indeterminate",
  "operational_failure",
  "not_started_after_operational_failure",
  "not_started_after_cancellation",
])
export const VerifierControlOperationalCodeSchema = z.enum([
  "native_unavailable",
  "verifier_timeout",
  "verifier_exit_error",
  "verifier_protocol_error",
  "verifier_identity_mismatch",
  "verifier_output_limit",
  "verifier_process_failure",
  "activity_unresolved",
  "output_unavailable",
  "not_started",
])

const SummaryRowSchema = z
  .object({
    control_id: ControlIdSchema,
    expected_category: z.enum(["binary_true", "binary_false", "unknown", "indeterminate"]),
    observed_category: VerifierControlObservedCategorySchema,
    matched: z.boolean().nullable(),
    operational_code: VerifierControlOperationalCodeSchema.nullable(),
    attempt_id: z.string().regex(/^[a-f0-9]{64}$/u),
    request_digest: DigestSchema,
    receipt_digest: DigestSchema.nullable(),
  })
  .strict()
  .readonly()

const SummaryPayloadSchema = z
  .object({
    schema: z.literal("goppi.baseline_verifier_control_summary.v1"),
    alias: LocalAliasSchema,
    suite_id: LocalAliasSchema,
    preparation_digest: DigestSchema,
    spec_digest: DigestSchema,
    intent_digest: DigestSchema,
    evidence_scope: z.literal("verifier_control_observation"),
    execution_status: z.enum([
      "completed",
      "operational_failure",
      "incomplete_terminal",
      "incomplete_operator_attested",
    ]),
    controls_match: z.boolean().nullable(),
    rows: z.array(SummaryRowSchema).min(2).max(64).readonly(),
    goppi_runner_started: z.literal(false),
    goppi_credential_resolver_called: z.literal(false),
    goppi_model_credentials_injected: z.literal(false),
    verifier_external_network_or_model_contact: z.literal("not_observed"),
    evaluation_outcome: z.literal(false),
    approval_created: z.literal(false),
    grant_consumed: z.literal(false),
  })
  .strict()
  .readonly()

export const BaselineVerifierControlSummarySchema = SummaryPayloadSchema.unwrap()
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    checkNativeAaContent(value, "baseline-verifier-control-summary", context)
    if (
      new Set(value.rows.map(({ control_id: id }) => id)).size !== value.rows.length ||
      (value.execution_status === "completed" && value.controls_match === null) ||
      (value.execution_status !== "completed" && value.controls_match !== null)
    )
      context.addIssue({ code: "custom", message: "control summary mismatch" })
  })
export type BaselineVerifierControlSummary = z.infer<typeof BaselineVerifierControlSummarySchema>

export const BaselineVerifierControlCommandDataSchema = z
  .object({
    schema: z.literal("goppi.baseline_verifier_control_result.v1"),
    action: z.literal("baseline_check_verifier"),
    alias: LocalAliasSchema,
    suite_id: LocalAliasSchema,
    execution_status: SummaryPayloadSchema.unwrap().shape.execution_status,
    controls_match: z.boolean().nullable(),
    counts: z
      .object({
        planned: z.number().int().min(2).max(64),
        observed: z.number().int().nonnegative().max(64),
        matched: z.number().int().nonnegative().max(64),
        unstarted: z.number().int().nonnegative().max(64),
      })
      .strict(),
    controls: z
      .array(
        SummaryRowSchema.unwrap().pick({
          control_id: true,
          expected_category: true,
          observed_category: true,
          matched: true,
          operational_code: true,
        }),
      )
      .min(2)
      .max(64),
    evidence_scope: z.literal("verifier_control_observation"),
    goppi_runner_started: z.literal(false),
    goppi_credential_resolver_called: z.literal(false),
    goppi_model_credentials_injected: z.literal(false),
    verifier_external_network_or_model_contact: z.literal("not_observed"),
    grant_consumed: z.literal(false),
    evaluation_outcome: z.literal(false),
    approval_created: z.literal(false),
    calibration_established: z.literal(false),
    verifier_execution_scope: z.literal("trusted_local_unsandboxed"),
    next_command: z.string().min(1),
  })
  .strict()
  .readonly()
export type BaselineVerifierControlCommandData = z.infer<
  typeof BaselineVerifierControlCommandDataSchema
>

export const sealBaselineVerifierControlIntent = (input: unknown, key: Uint8Array) =>
  sealNativeAa(
    BaselineVerifierControlIntentSchema,
    "baseline-verifier-control-intent",
    IntentPayloadSchema.parse(input),
    key,
  )
export const verifyBaselineVerifierControlIntent = (input: unknown, key: Uint8Array) =>
  verifyNativeAa(
    BaselineVerifierControlIntentSchema,
    "baseline-verifier-control-intent",
    input,
    key,
  )
export const sealBaselineVerifierControlSummary = (input: unknown, key: Uint8Array) =>
  sealNativeAa(
    BaselineVerifierControlSummarySchema,
    "baseline-verifier-control-summary",
    SummaryPayloadSchema.parse(input),
    key,
  )
export const verifyBaselineVerifierControlSummary = (input: unknown, key: Uint8Array) =>
  verifyNativeAa(
    BaselineVerifierControlSummarySchema,
    "baseline-verifier-control-summary",
    input,
    key,
  )

export function calculateBaselineVerifierControlSpecDigest(input: unknown): string {
  const value = BaselineVerifierControlSuiteSpecSchema.parse(input)
  return `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`
}
