import { createHash } from "node:crypto"

import { z } from "zod"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../../contracts/common.js"
import {
  canonicalContentAuthenticationMatches,
  createCanonicalAuthenticatedRecord,
} from "../../project/authenticated-content.js"
import { ProducerCredentialScanAttestationSchema } from "../../security/credential-leak-scan.js"
import { assertCandidateOutputText, CANDIDATE_OUTPUT_MAX_BYTES } from "./candidate-output-script.js"
import {
  assertEvaluationCheckpointKey,
  EvaluationAttemptIdSchema,
  EvaluationUnitIdentityShape,
  validateEvaluationUnitIdentity,
} from "./evaluation-checkpoint-contracts.js"

const CONTENT_DOMAIN = "goppi:isolated-json-producer-output:v1"
const AUTHENTICATION_DOMAIN = "goppi:isolated-json-producer-auth:v1\0"
const CONTENT_DOMAIN_V2 = "goppi:isolated-json-producer-output:v2"
const AUTHENTICATION_DOMAIN_V2 = "goppi:isolated-json-producer-auth:v2\0"

const ProducerOutputShape = {
  ...EvaluationUnitIdentityShape,
  schema: z.literal("goppi.isolated_json_producer_output.v1"),
  evalset_digest: DigestSchema,
  candidate_call_digest: DigestSchema,
  prepared_case_digest: DigestSchema,
  producer_attempt_id: EvaluationAttemptIdSchema,
  producer_request_digest: DigestSchema,
  producer_receipt_digest: DigestSchema,
  output_text: z.string(),
  raw_stdout_bytes: z.number().int().min(1).max(CANDIDATE_OUTPUT_MAX_BYTES),
  raw_stdout_sha256: DigestSchema,
} as const

const BaseProducerOutputSchema = z.object(ProducerOutputShape).strict().readonly()
const ProducerOutputDigestInputSchema = z.object(ProducerOutputShape).strip().readonly()
type BaseProducerOutput = z.infer<typeof BaseProducerOutputSchema>

function validateProducerOutput(
  value: BaseProducerOutput | BaseProducerOutputV2,
  context: z.RefinementCtx,
): void {
  validateEvaluationUnitIdentity(value, context)
  try {
    assertCandidateOutputText(value.output_text)
  } catch {
    context.addIssue({ code: "custom", path: ["output_text"], message: "candidate output invalid" })
  }
  if (
    value.raw_stdout_bytes !== Buffer.byteLength(value.output_text, "utf8") ||
    value.raw_stdout_sha256 !==
      `sha256:${createHash("sha256").update(value.output_text, "utf8").digest("hex")}`
  ) {
    context.addIssue({
      code: "custom",
      path: ["raw_stdout_sha256"],
      message: "raw output mismatch",
    })
  }
}

export const ProducerOutputPayloadSchema =
  BaseProducerOutputSchema.superRefine(validateProducerOutput)
export type ProducerOutputPayload = z.infer<typeof ProducerOutputPayloadSchema>

export const ProducerOutputCheckpointSchema = z
  .object({
    ...ProducerOutputShape,
    content_digest: DigestSchema,
    authentication_tag: DigestSchema,
  })
  .strict()
  .readonly()
  .superRefine((checkpoint, context) => {
    validateProducerOutput(checkpoint, context)
    if (checkpoint.content_digest !== producerOutputDigest(checkpoint)) {
      context.addIssue({
        code: "custom",
        path: ["content_digest"],
        message: "content digest mismatch",
      })
    }
  })

export type ProducerOutputCheckpoint = z.infer<typeof ProducerOutputCheckpointSchema>

const ProducerOutputV2Shape = {
  ...ProducerOutputShape,
  schema: z.literal("goppi.isolated_json_producer_output.v2"),
  credential_scan: ProducerCredentialScanAttestationSchema,
} as const
const BaseProducerOutputV2Schema = z.object(ProducerOutputV2Shape).strict().readonly()
const ProducerOutputV2DigestInputSchema = z.object(ProducerOutputV2Shape).strip().readonly()
type BaseProducerOutputV2 = z.infer<typeof BaseProducerOutputV2Schema>

export const ProducerOutputPayloadV2Schema =
  BaseProducerOutputV2Schema.superRefine(validateProducerOutput)
export type ProducerOutputPayloadV2 = z.infer<typeof ProducerOutputPayloadV2Schema>
export type ProducerOutputWritePayload = Omit<ProducerOutputPayloadV2, "schema" | "credential_scan">

export const ProducerOutputCheckpointV2Schema = z
  .object({
    ...ProducerOutputV2Shape,
    content_digest: DigestSchema,
    authentication_tag: DigestSchema,
  })
  .strict()
  .readonly()
  .superRefine((checkpoint, context) => {
    validateProducerOutput(checkpoint, context)
    if (checkpoint.content_digest !== producerOutputDigestV2(checkpoint)) {
      context.addIssue({
        code: "custom",
        path: ["content_digest"],
        message: "content digest mismatch",
      })
    }
  })

export type ProducerOutputCheckpointV2 = z.infer<typeof ProducerOutputCheckpointV2Schema>
export type AnyProducerOutputCheckpoint = ProducerOutputCheckpoint | ProducerOutputCheckpointV2

export function sealProducerOutput(
  input: ProducerOutputPayload,
  key: Uint8Array,
): ProducerOutputCheckpoint {
  assertEvaluationCheckpointKey(key)
  const payload = ProducerOutputPayloadSchema.parse(input)
  return ProducerOutputCheckpointSchema.parse(
    createCanonicalAuthenticatedRecord(CONTENT_DOMAIN, AUTHENTICATION_DOMAIN, payload, key),
  )
}

export function verifyProducerOutput(input: unknown, key: Uint8Array): ProducerOutputCheckpoint {
  assertEvaluationCheckpointKey(key)
  const checkpoint = ProducerOutputCheckpointSchema.parse(input)
  const { authentication_tag: tag, ...signed } = checkpoint
  if (!canonicalContentAuthenticationMatches(AUTHENTICATION_DOMAIN, signed, key, tag)) {
    throw new TypeError("PRODUCER_OUTPUT_AUTHENTICATION_FAILED")
  }
  return checkpoint
}

export function sealProducerOutputV2(
  input: ProducerOutputPayloadV2,
  key: Uint8Array,
): ProducerOutputCheckpointV2 {
  assertEvaluationCheckpointKey(key)
  const payload = ProducerOutputPayloadV2Schema.parse(input)
  return ProducerOutputCheckpointV2Schema.parse(
    createCanonicalAuthenticatedRecord(CONTENT_DOMAIN_V2, AUTHENTICATION_DOMAIN_V2, payload, key),
  )
}

export function verifyProducerOutputV2(
  input: unknown,
  key: Uint8Array,
): ProducerOutputCheckpointV2 {
  assertEvaluationCheckpointKey(key)
  const checkpoint = ProducerOutputCheckpointV2Schema.parse(input)
  const { authentication_tag: tag, ...signed } = checkpoint
  if (!canonicalContentAuthenticationMatches(AUTHENTICATION_DOMAIN_V2, signed, key, tag)) {
    throw new TypeError("PRODUCER_OUTPUT_AUTHENTICATION_FAILED")
  }
  return checkpoint
}

export function verifyAnyProducerOutput(
  input: unknown,
  key: Uint8Array,
): AnyProducerOutputCheckpoint {
  return (input as { schema?: unknown })?.schema === "goppi.isolated_json_producer_output.v2"
    ? verifyProducerOutputV2(input, key)
    : verifyProducerOutput(input, key)
}

function producerOutputDigest(value: BaseProducerOutput): string {
  return calculateLengthPrefixedSha256([
    CONTENT_DOMAIN,
    canonicalJson(ProducerOutputDigestInputSchema.parse(value)),
  ])
}

function producerOutputDigestV2(value: BaseProducerOutputV2): string {
  return calculateLengthPrefixedSha256([
    CONTENT_DOMAIN_V2,
    canonicalJson(ProducerOutputV2DigestInputSchema.parse(value)),
  ])
}
