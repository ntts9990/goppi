import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"

import { z } from "zod"

import { PiCaptureEnvelopeSchema, PiTraceContextSchema } from "../adapters/types.js"
import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"

const REPLAY_ENVELOPE_DOMAIN = "goppi:recorded-replay-envelope:v1"
const REPLAY_ATTESTATION_DOMAIN = "goppi:recorded-replay-attestation:v1"

declare const replayAuthorityBrand: unique symbol

/** An in-memory capability. It is intentionally not serializable or persistable in v0.1. */
export type ReplayAuthority = Readonly<{ readonly [replayAuthorityBrand]: true }>

const authorityKeys = new WeakMap<ReplayAuthority, Buffer>()

export const RecordedReplayEnvelopeSchema = z
  .object({
    schema: z.literal("goppi.recorded_replay_envelope.v1"),
    context: PiTraceContextSchema,
    captures: z.array(PiCaptureEnvelopeSchema).min(1).readonly(),
    capture_digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    attestation: z.string().regex(/^hmac-sha256:[a-f0-9]{64}$/),
  })
  .strict()
  .readonly()

export function createRecordedReplayEnvelope(
  authority: ReplayAuthority,
  contextInput: unknown,
  capturesInput: readonly unknown[],
) {
  const context = PiTraceContextSchema.parse(contextInput)
  const captures = capturesInput.map((capture) => PiCaptureEnvelopeSchema.parse(capture))
  const captureDigest = calculateReplayEnvelopeDigest(context, captures)
  return RecordedReplayEnvelopeSchema.parse({
    schema: "goppi.recorded_replay_envelope.v1",
    context,
    captures,
    capture_digest: captureDigest,
    attestation: attestReplayDigest(authority, captureDigest),
  })
}

export function createReplayAuthority(): ReplayAuthority {
  const authority = Object.freeze({}) as ReplayAuthority
  authorityKeys.set(authority, randomBytes(32))
  return authority
}

export function verifyReplayEnvelopeAttestation(
  authority: ReplayAuthority,
  captureDigest: string,
  attestation: string,
): boolean {
  const key = authorityKeys.get(authority)
  if (key === undefined) return false
  const expected = createReplayAttestation(key, captureDigest)
  const expectedBytes = Buffer.from(expected, "utf8")
  const receivedBytes = Buffer.from(attestation, "utf8")
  return (
    expectedBytes.byteLength === receivedBytes.byteLength &&
    timingSafeEqual(expectedBytes, receivedBytes)
  )
}

export function calculateReplayEnvelopeDigest(
  contextInput: unknown,
  capturesInput: readonly unknown[],
): string {
  const context = PiTraceContextSchema.parse(contextInput)
  const captures = capturesInput.map((capture) => PiCaptureEnvelopeSchema.parse(capture))
  return calculateLengthPrefixedSha256([
    REPLAY_ENVELOPE_DOMAIN,
    canonicalJson({ context, captures }),
  ])
}

function attestReplayDigest(authority: ReplayAuthority, captureDigest: string): string {
  const key = authorityKeys.get(authority)
  if (key === undefined) throw new TypeError("valid in-memory replay authority required")
  return createReplayAttestation(key, captureDigest)
}

function createReplayAttestation(key: Buffer, captureDigest: string): string {
  const digest = createHmac("sha256", key)
    .update(REPLAY_ATTESTATION_DOMAIN, "utf8")
    .update("\0", "utf8")
    .update(captureDigest, "utf8")
    .digest("hex")
  return `hmac-sha256:${digest}`
}
