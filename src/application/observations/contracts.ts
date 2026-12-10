import { z } from "zod"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../../contracts/common.js"
import { NativeAttemptIdSchema } from "../../runtime/native-contracts.js"

export const ObservationRetentionProfileSchema = z.enum([
  "verdict_only",
  "audit_private",
  "full_trace_private",
])
export type ObservationRetentionProfile = z.infer<typeof ObservationRetentionProfileSchema>

export const BaselineObservationIdentitySchema = z
  .object({
    case_id: z.string().trim().min(1).max(256),
    repeat_index: z.number().int().nonnegative().max(1_000_000),
    attempt_id: NativeAttemptIdSchema,
    evalset_digest: DigestSchema,
    input_digest: DigestSchema,
    verifier_digest: DigestSchema,
  })
  .strict()
  .readonly()
export type BaselineObservationIdentity = z.infer<typeof BaselineObservationIdentitySchema>

export const ObservationArtifactKindSchema = z.enum([
  "answer",
  "receipt",
  "verifier_result",
  "stdout",
  "stderr",
])
export type ObservationArtifactKind = z.infer<typeof ObservationArtifactKindSchema>

export const ObservationArtifactReferenceSchema = z
  .object({
    kind: ObservationArtifactKindSchema,
    content_digest: DigestSchema,
    availability: z.enum(["private_object", "digest_only"]),
  })
  .strict()
  .readonly()
export type ObservationArtifactReference = z.infer<typeof ObservationArtifactReferenceSchema>

const BaselineObservationManifestPayloadSchema = z
  .object({
    schema: z.literal("goppi.baseline_observation_manifest.v1"),
    observation_id: DigestSchema,
    arm: z.literal("baseline"),
    identity: BaselineObservationIdentitySchema,
    retention_profile: ObservationRetentionProfileSchema,
    artifacts: z
      .object({
        answer: ObservationArtifactReferenceSchema,
        receipt: ObservationArtifactReferenceSchema,
        verifier_result: ObservationArtifactReferenceSchema,
        stdout: ObservationArtifactReferenceSchema.optional(),
        stderr: ObservationArtifactReferenceSchema.optional(),
      })
      .strict()
      .readonly(),
  })
  .strict()

export const BaselineObservationManifestSchema = BaselineObservationManifestPayloadSchema.extend({
  content_digest: DigestSchema,
})
  .strict()
  .readonly()
  .superRefine((manifest, context) => {
    const { content_digest, ...payload } = manifest
    if (manifest.observation_id !== calculateBaselineObservationId(manifest.identity)) {
      context.addIssue({ code: "custom", path: ["observation_id"], message: "identity mismatch" })
    }
    if (content_digest !== calculateBaselineObservationManifestDigest(payload)) {
      context.addIssue({ code: "custom", path: ["content_digest"], message: "digest mismatch" })
    }
    const { answer, receipt, verifier_result: verifierResult, stdout, stderr } = manifest.artifacts
    if (
      answer.kind !== "answer" ||
      receipt.kind !== "receipt" ||
      verifierResult.kind !== "verifier_result"
    ) {
      context.addIssue({ code: "custom", path: ["artifacts"], message: "artifact kind mismatch" })
    }
    if (manifest.retention_profile === "verdict_only" && answer.availability !== "digest_only") {
      context.addIssue({
        code: "custom",
        path: ["artifacts", "answer"],
        message: "answer retained",
      })
    }
    if (manifest.retention_profile !== "verdict_only" && answer.availability !== "private_object") {
      context.addIssue({ code: "custom", path: ["artifacts", "answer"], message: "answer missing" })
    }
    if (
      receipt.availability !== "private_object" ||
      verifierResult.availability !== "private_object"
    ) {
      context.addIssue({ code: "custom", path: ["artifacts"], message: "required object missing" })
    }
    const traceExpected = manifest.retention_profile === "full_trace_private"
    const hasCompleteTrace = stdout !== undefined && stderr !== undefined
    const hasAnyTrace = stdout !== undefined || stderr !== undefined
    if ((traceExpected && !hasCompleteTrace) || (!traceExpected && hasAnyTrace)) {
      context.addIssue({ code: "custom", path: ["artifacts"], message: "trace shape mismatch" })
    }
    if (
      (stdout !== undefined &&
        (stdout.kind !== "stdout" || stdout.availability !== "private_object")) ||
      (stderr !== undefined &&
        (stderr.kind !== "stderr" || stderr.availability !== "private_object"))
    ) {
      context.addIssue({ code: "custom", path: ["artifacts"], message: "trace kind mismatch" })
    }
  })
export type BaselineObservationManifest = z.infer<typeof BaselineObservationManifestSchema>

const BaselineAnswerCheckpointPayloadSchema = z
  .object({
    schema: z.literal("goppi.baseline_answer_checkpoint.v1"),
    observation_id: DigestSchema,
    arm: z.literal("baseline"),
    identity: BaselineObservationIdentitySchema,
    retention_profile: ObservationRetentionProfileSchema,
    verifier_status: z.literal("not_recorded"),
    completion_status: z.literal("not_published"),
    answer: ObservationArtifactReferenceSchema,
    runner_receipt: ObservationArtifactReferenceSchema,
  })
  .strict()

export const BaselineAnswerCheckpointSchema = BaselineAnswerCheckpointPayloadSchema.extend({
  content_digest: DigestSchema,
})
  .strict()
  .readonly()
  .superRefine((checkpoint, context) => {
    const { content_digest, ...payload } = checkpoint
    if (checkpoint.observation_id !== calculateBaselineObservationId(checkpoint.identity)) {
      context.addIssue({ code: "custom", path: ["observation_id"], message: "identity mismatch" })
    }
    if (content_digest !== calculateBaselineAnswerCheckpointDigest(payload)) {
      context.addIssue({ code: "custom", path: ["content_digest"], message: "digest mismatch" })
    }
    if (checkpoint.answer.kind !== "answer" || checkpoint.runner_receipt.kind !== "receipt") {
      context.addIssue({ code: "custom", message: "artifact kind mismatch" })
    }
    const answerAvailability =
      checkpoint.retention_profile === "verdict_only" ? "digest_only" : "private_object"
    if (
      checkpoint.answer.availability !== answerAvailability ||
      checkpoint.runner_receipt.availability !== "private_object"
    ) {
      context.addIssue({ code: "custom", message: "artifact retention mismatch" })
    }
  })
export type BaselineAnswerCheckpoint = z.infer<typeof BaselineAnswerCheckpointSchema>

export const ObservationJsonValueSchema = z.json()
export type ObservationJsonValue = z.infer<typeof ObservationJsonValueSchema>

const ObservationObjectBaseSchema = z
  .object({
    schema: z.literal("goppi.observation_private_object.v1"),
    kind: ObservationArtifactKindSchema,
    content_digest: DigestSchema,
    value: ObservationJsonValueSchema,
  })
  .strict()

export const ObservationObjectSchema = ObservationObjectBaseSchema.readonly().superRefine(
  (artifact, context) => {
    if (
      artifact.content_digest !== calculateObservationArtifactDigest(artifact.kind, artifact.value)
    ) {
      context.addIssue({ code: "custom", path: ["content_digest"], message: "digest mismatch" })
    }
  },
)
export type ObservationObject = z.infer<typeof ObservationObjectSchema>

export function calculateBaselineObservationId(input: BaselineObservationIdentity): string {
  const identity = BaselineObservationIdentitySchema.parse(input)
  return calculateLengthPrefixedSha256([
    "goppi:baseline-observation-identity:v1",
    canonicalJson(identity),
  ])
}

export function calculateObservationArtifactDigest(
  kind: ObservationArtifactKind,
  value: ObservationJsonValue,
): string {
  return calculateLengthPrefixedSha256([
    "goppi:observation-private-object:v1",
    kind,
    canonicalJson(value),
  ])
}

export function calculateBaselineObservationManifestDigest(
  payload: z.infer<typeof BaselineObservationManifestPayloadSchema>,
): string {
  return calculateLengthPrefixedSha256([
    "goppi:baseline-observation-manifest:v1",
    canonicalJson(payload),
  ])
}

export function calculateBaselineAnswerCheckpointDigest(
  payload: z.infer<typeof BaselineAnswerCheckpointPayloadSchema>,
): string {
  return calculateLengthPrefixedSha256([
    "goppi:baseline-answer-checkpoint:v1",
    canonicalJson(payload),
  ])
}
