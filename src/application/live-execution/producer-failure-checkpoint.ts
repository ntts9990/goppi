import { createHash } from "node:crypto"

import { z } from "zod"

import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../../contracts/common.js"
import {
  canonicalContentAuthenticationMatches,
  createCanonicalAuthenticatedRecord,
} from "../../project/authenticated-content.js"
import { DOCKER_LIMIT_CEILINGS } from "../../runtime/docker-contracts.js"
import { ProducerCredentialScanAttestationSchema } from "../../security/credential-leak-scan.js"
import { CANDIDATE_OUTPUT_MAX_BYTES, candidateOutputText } from "./candidate-output-script.js"
import {
  assertEvaluationCheckpointKey,
  EvaluationAttemptIdSchema,
  EvaluationUnitIdentityShape,
  validateEvaluationUnitIdentity,
} from "./evaluation-checkpoint-contracts.js"

/** Each version's content and authentication domains; no record is sealed under another's. */
const DOMAINS = Object.freeze({
  v1: {
    content: "goppi:isolated-json-producer-failure:v1",
    authentication: "goppi:isolated-json-producer-failure-auth:v1\0",
  },
  v2: {
    content: "goppi:isolated-json-producer-failure:v2",
    authentication: "goppi:isolated-json-producer-failure-auth:v2\0",
  },
  v3: {
    content: "goppi:isolated-json-producer-failure:v3",
    authentication: "goppi:isolated-json-producer-failure-auth:v3\0",
  },
})
type Domains = (typeof DOMAINS)[keyof typeof DOMAINS]
const MAX_RAW_STDOUT_BASE64_LENGTH = Math.ceil(CANDIDATE_OUTPUT_MAX_BYTES / 3) * 4

const CanonicalBase64Schema = z
  .string()
  .max(MAX_RAW_STDOUT_BASE64_LENGTH)
  .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u)
  .refine((value) => Buffer.from(value, "base64").toString("base64") === value, {
    message: "raw stdout must use canonical base64",
  })

const ProducerFailureShape = {
  ...EvaluationUnitIdentityShape,
  schema: z.literal("goppi.isolated_json_producer_failure.v1"),
  evalset_digest: DigestSchema,
  candidate_call_digest: DigestSchema,
  prepared_case_digest: DigestSchema,
  producer_attempt_id: EvaluationAttemptIdSchema,
  producer_request_digest: DigestSchema,
  producer_receipt_digest: DigestSchema,
  detail: z.literal("candidate_output_invalid"),
  raw_stdout_base64: CanonicalBase64Schema,
  raw_stdout_bytes: z.number().int().nonnegative().max(CANDIDATE_OUTPUT_MAX_BYTES),
  raw_stdout_sha256: DigestSchema,
} as const

const BaseProducerFailureSchema = z.object(ProducerFailureShape).strict().readonly()
const ProducerFailureDigestInputSchema = z.object(ProducerFailureShape).strip().readonly()
type BaseProducerFailure = z.infer<typeof BaseProducerFailureSchema>

/**
 * The evidence rule of every version: output within the cap keeps its bytes, which must be the
 * output named and must fail the contract; output over the cap (v3 only) keeps no bytes, since a
 * record holds no more than the cap, and its size alone fails the contract.
 */
function validateProducerFailure(
  value: BaseProducerFailure | BaseProducerFailureV2 | BaseProducerFailureV3,
  context: z.RefinementCtx,
): void {
  validateEvaluationUnitIdentity(value, context)
  const overCap = value.raw_stdout_bytes > CANDIDATE_OUTPUT_MAX_BYTES
  if (value.raw_stdout_base64 === undefined || overCap) {
    if (value.raw_stdout_base64 === undefined && overCap) return
    context.addIssue({
      code: "custom",
      path: ["raw_stdout_base64"],
      message: "raw output must be kept exactly when it is within the cap",
    })
    return
  }
  const raw = Buffer.from(value.raw_stdout_base64, "base64")
  if (
    value.raw_stdout_bytes !== raw.byteLength ||
    value.raw_stdout_sha256 !== `sha256:${createHash("sha256").update(raw).digest("hex")}`
  ) {
    context.addIssue({
      code: "custom",
      path: ["raw_stdout_sha256"],
      message: "raw output mismatch",
    })
    return
  }
  if (candidateOutputText(raw) === null) return
  context.addIssue({
    code: "custom",
    path: ["raw_stdout_base64"],
    message: "candidate output is valid",
  })
}

export const ProducerFailurePayloadSchema =
  BaseProducerFailureSchema.superRefine(validateProducerFailure)
export type ProducerFailurePayload = z.infer<typeof ProducerFailurePayloadSchema>

export const ProducerFailureCheckpointSchema = z
  .object({
    ...ProducerFailureShape,
    content_digest: DigestSchema,
    authentication_tag: DigestSchema,
  })
  .strict()
  .readonly()
  .superRefine(checkpointRefinement(DOMAINS.v1, ProducerFailureDigestInputSchema))

export type ProducerFailureCheckpoint = z.infer<typeof ProducerFailureCheckpointSchema>

const ProducerFailureV2Shape = {
  ...ProducerFailureShape,
  schema: z.literal("goppi.isolated_json_producer_failure.v2"),
  credential_scan: ProducerCredentialScanAttestationSchema,
} as const
const BaseProducerFailureV2Schema = z.object(ProducerFailureV2Shape).strict().readonly()
const ProducerFailureV2DigestInputSchema = z.object(ProducerFailureV2Shape).strip().readonly()
type BaseProducerFailureV2 = z.infer<typeof BaseProducerFailureV2Schema>

export const ProducerFailurePayloadV2Schema =
  BaseProducerFailureV2Schema.superRefine(validateProducerFailure)
export type ProducerFailurePayloadV2 = z.infer<typeof ProducerFailurePayloadV2Schema>

export const ProducerFailureCheckpointV2Schema = z
  .object({
    ...ProducerFailureV2Shape,
    content_digest: DigestSchema,
    authentication_tag: DigestSchema,
  })
  .strict()
  .readonly()
  .superRefine(checkpointRefinement(DOMAINS.v2, ProducerFailureV2DigestInputSchema))

export type ProducerFailureCheckpointV2 = z.infer<typeof ProducerFailureCheckpointV2Schema>

/**
 * v3 records either way a candidate's output fails its contract: like v2, the bytes of an invalid
 * output within the cap, and, unlike v2, the size and digest of an output over it, which v2 left
 * unrecorded as an infrastructure failure. New failures are written as v3; v1 and v2 stay readable.
 */
const ProducerFailureV3Shape = {
  ...ProducerFailureV2Shape,
  schema: z.literal("goppi.isolated_json_producer_failure.v3"),
  raw_stdout_base64: CanonicalBase64Schema.optional(),
  raw_stdout_bytes: z.number().int().nonnegative().max(DOCKER_LIMIT_CEILINGS.output_bytes),
} as const
const BaseProducerFailureV3Schema = z.object(ProducerFailureV3Shape).strict().readonly()
const ProducerFailureV3DigestInputSchema = z.object(ProducerFailureV3Shape).strip().readonly()
type BaseProducerFailureV3 = z.infer<typeof BaseProducerFailureV3Schema>

export const ProducerFailurePayloadV3Schema =
  BaseProducerFailureV3Schema.superRefine(validateProducerFailure)
export type ProducerFailurePayloadV3 = z.infer<typeof ProducerFailurePayloadV3Schema>
export type ProducerFailureWritePayload = Omit<
  ProducerFailurePayloadV3,
  "schema" | "credential_scan"
>

export const ProducerFailureCheckpointV3Schema = z
  .object({
    ...ProducerFailureV3Shape,
    content_digest: DigestSchema,
    authentication_tag: DigestSchema,
  })
  .strict()
  .readonly()
  .superRefine(checkpointRefinement(DOMAINS.v3, ProducerFailureV3DigestInputSchema))

export type ProducerFailureCheckpointV3 = z.infer<typeof ProducerFailureCheckpointV3Schema>
export type AnyProducerFailureCheckpoint =
  | ProducerFailureCheckpoint
  | ProducerFailureCheckpointV2
  | ProducerFailureCheckpointV3

export function sealProducerFailure(
  input: ProducerFailurePayload,
  key: Uint8Array,
): ProducerFailureCheckpoint {
  return seal(ProducerFailurePayloadSchema, ProducerFailureCheckpointSchema, DOMAINS.v1, input, key)
}

export function verifyProducerFailure(input: unknown, key: Uint8Array): ProducerFailureCheckpoint {
  return verify(ProducerFailureCheckpointSchema, DOMAINS.v1, input, key)
}

export function sealProducerFailureV2(
  input: ProducerFailurePayloadV2,
  key: Uint8Array,
): ProducerFailureCheckpointV2 {
  return seal(
    ProducerFailurePayloadV2Schema,
    ProducerFailureCheckpointV2Schema,
    DOMAINS.v2,
    input,
    key,
  )
}

export function verifyProducerFailureV2(
  input: unknown,
  key: Uint8Array,
): ProducerFailureCheckpointV2 {
  return verify(ProducerFailureCheckpointV2Schema, DOMAINS.v2, input, key)
}

export function sealProducerFailureV3(
  input: ProducerFailurePayloadV3,
  key: Uint8Array,
): ProducerFailureCheckpointV3 {
  return seal(
    ProducerFailurePayloadV3Schema,
    ProducerFailureCheckpointV3Schema,
    DOMAINS.v3,
    input,
    key,
  )
}

export function verifyProducerFailureV3(
  input: unknown,
  key: Uint8Array,
): ProducerFailureCheckpointV3 {
  return verify(ProducerFailureCheckpointV3Schema, DOMAINS.v3, input, key)
}

export function verifyAnyProducerFailure(
  input: unknown,
  key: Uint8Array,
): AnyProducerFailureCheckpoint {
  switch ((input as { schema?: unknown })?.schema) {
    case "goppi.isolated_json_producer_failure.v3":
      return verifyProducerFailureV3(input, key)
    case "goppi.isolated_json_producer_failure.v2":
      return verifyProducerFailureV2(input, key)
    default:
      return verifyProducerFailure(input, key)
  }
}

/** A sealed record's checks: the evidence rule, then its content digest under its version. */
function checkpointRefinement(domains: Domains, digestInput: z.ZodType<unknown>) {
  return (
    checkpoint: (BaseProducerFailure | BaseProducerFailureV2 | BaseProducerFailureV3) &
      Readonly<{ content_digest: string }>,
    context: z.RefinementCtx,
  ): void => {
    validateProducerFailure(checkpoint, context)
    const digest = calculateLengthPrefixedSha256([
      domains.content,
      canonicalJson(digestInput.parse(checkpoint)),
    ])
    if (checkpoint.content_digest !== digest) {
      context.addIssue({
        code: "custom",
        path: ["content_digest"],
        message: "content digest mismatch",
      })
    }
  }
}

function seal<Checkpoint>(
  payloadSchema: z.ZodType<Readonly<Record<string, unknown>>>,
  checkpointSchema: z.ZodType<Checkpoint>,
  domains: Domains,
  input: unknown,
  key: Uint8Array,
): Checkpoint {
  assertEvaluationCheckpointKey(key)
  const payload = payloadSchema.parse(input)
  return checkpointSchema.parse(
    createCanonicalAuthenticatedRecord(domains.content, domains.authentication, payload, key),
  )
}

function verify<Checkpoint extends Readonly<{ authentication_tag: string }>>(
  checkpointSchema: z.ZodType<Checkpoint>,
  domains: Domains,
  input: unknown,
  key: Uint8Array,
): Checkpoint {
  assertEvaluationCheckpointKey(key)
  const checkpoint = checkpointSchema.parse(input)
  const { authentication_tag: tag, ...signed } = checkpoint
  if (!canonicalContentAuthenticationMatches(domains.authentication, signed, key, tag)) {
    throw new TypeError("PRODUCER_FAILURE_AUTHENTICATION_FAILED")
  }
  return checkpoint
}
