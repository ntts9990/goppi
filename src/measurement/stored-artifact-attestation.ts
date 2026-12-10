import { createHmac, timingSafeEqual } from "node:crypto"

import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../contracts/common.js"
import { ProducerBuildSchema } from "../contracts/producer-build.js"
import { DevelopmentStageSchema } from "../contracts/stage.js"

const V1_SCHEMA = "goppi.stored_artifact_attestation.v1"
const V2_SCHEMA = "goppi.stored_artifact_attestation.v2"
const DIGEST_DOMAINS = {
  [V1_SCHEMA]: "goppi:stored-artifact-attestation:v1",
  [V2_SCHEMA]: "goppi:stored-artifact-attestation:v2",
} as const
/** v1 tags carry no domain; v2 tags this prefix before the canonical record. */
const V2_TAG_DOMAIN = "goppi:stored-artifact-attestation-auth:v2\0"

const UnsignedV1Schema = z
  .object({
    schema: z.literal(V1_SCHEMA),
    run_id: DigestSchema,
    stage: DevelopmentStageSchema,
    stage_input_digest: DigestSchema,
    artifact_digest: DigestSchema,
    ledger_digest: DigestSchema,
  })
  .strict()
  .readonly()
/** v2 adds the goppi build that sealed the stage, which its tag covers. */
const UnsignedV2Schema = UnsignedV1Schema.unwrap()
  .extend({ schema: z.literal(V2_SCHEMA), producer_build: ProducerBuildSchema })
  .strict()
  .readonly()
const UnsignedSchema = z.discriminatedUnion("schema", [UnsignedV1Schema, UnsignedV2Schema])

const PayloadV1Schema = UnsignedV1Schema.unwrap()
  .extend({ authentication_tag: DigestSchema })
  .strict()
  .readonly()
const PayloadV2Schema = UnsignedV2Schema.unwrap()
  .extend({ authentication_tag: DigestSchema })
  .strict()
  .readonly()
const PayloadSchema = z.discriminatedUnion("schema", [PayloadV1Schema, PayloadV2Schema])

/** A stored stage's local authentication: v1 from earlier goppi, v2 with its producer build. */
export const StoredArtifactAttestationSchema = z
  .discriminatedUnion("schema", [
    PayloadV1Schema.unwrap().extend({ content_digest: DigestSchema }).strict().readonly(),
    PayloadV2Schema.unwrap().extend({ content_digest: DigestSchema }).strict().readonly(),
  ])
  .refine(
    (attestation) => attestation.content_digest === storedArtifactAttestationDigest(attestation),
    "stored artifact attestation digest mismatch",
  )

export type StoredArtifactAttestation = z.infer<typeof StoredArtifactAttestationSchema>

export function sealStoredArtifactAttestation(
  input: unknown,
  key: Uint8Array,
): StoredArtifactAttestation {
  const unsigned = UnsignedSchema.parse(input)
  const payload = PayloadSchema.parse({
    ...unsigned,
    authentication_tag: storedAttestationTag(unsigned, key),
  })
  return StoredArtifactAttestationSchema.parse({
    ...payload,
    content_digest: storedArtifactAttestationDigest(payload),
  })
}

export function verifyStoredArtifactAuthentication(
  attestation: StoredArtifactAttestation,
  key: Uint8Array,
): boolean {
  const expected = storedAttestationTag(attestation, key)
  return timingSafeEqual(Buffer.from(attestation.authentication_tag), Buffer.from(expected))
}

function storedAttestationTag(input: z.infer<typeof UnsignedSchema>, key: Uint8Array): string {
  const record = z.record(z.string(), z.unknown()).parse(input)
  const { authentication_tag: _tag, content_digest: _digest, ...unsigned } = record
  const parsed = UnsignedSchema.parse(unsigned)
  const canonical = canonicalJson(parsed)
  const authenticated = parsed.schema === V2_SCHEMA ? `${V2_TAG_DOMAIN}${canonical}` : canonical
  return `sha256:${createHmac("sha256", key).update(authenticated).digest("hex")}`
}

function storedArtifactAttestationDigest(input: unknown): string {
  const record = z.record(z.string(), z.unknown()).parse(input)
  const { content_digest: _digest, ...payload } = record
  const parsed = PayloadSchema.parse(payload)
  return calculateLengthPrefixedSha256([DIGEST_DOMAINS[parsed.schema], canonicalJson(parsed)])
}
