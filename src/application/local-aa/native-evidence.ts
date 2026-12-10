import { z } from "zod"
import { DigestSchema } from "../../contracts/common.js"
import {
  NativeHarnessSnapshotBindSchema,
  NativeProcessReceiptSchema,
  type NativeProcessRequest,
  validateNativeProcessRequest,
} from "../../runtime/native-contracts.js"
import {
  deriveLocalAaExpectedPublicIdentityDigest,
  EnrollmentPayloadSchema,
  LocalAaRequestCommitmentV1Schema,
  ParsedOutcomePayloadSchema,
  ProcessObservationPayloadSchema,
} from "./contracts.js"
import { checkLocalAaEnrollment } from "./enrollment-validation.js"
import { LocalAaError } from "./errors.js"
import {
  checkNativeAaContent,
  nativeAaDigest,
  nativeAaTag,
  sealNativeAa,
  verifyNativeAa,
} from "./native-authentication.js"

const enrollmentObject = z
  .object({
    ...EnrollmentPayloadSchema.unwrap().shape,
    schema: z.literal("goppi.local_aa_pair_enrollment.v2"),
    backend: z.literal("native"),
    harness: EnrollmentPayloadSchema.unwrap()
      .shape.harness.unwrap()
      .extend({ snapshot_bind: NativeHarnessSnapshotBindSchema })
      .strict()
      .readonly(),
  })
  .strict()
export const NativeAaEnrollmentPayloadSchema = enrollmentObject.readonly()
export const LocalAaPairEnrollmentV2Schema = enrollmentObject
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    checkLocalAaEnrollment(value, context)
    checkNativeAaContent(value, "enrollment", context)
  })
export type LocalAaPairEnrollmentV2 = z.infer<typeof LocalAaPairEnrollmentV2Schema>
export const LocalAaRequestCommitmentV2Schema = LocalAaRequestCommitmentV1Schema.unwrap()
  .extend({
    schema: z.literal("goppi.local_aa_request_commitment.v2"),
    backend: z.literal("native"),
  })
  .strict()
  .readonly()
const observationObject = z
  .object({
    ...ProcessObservationPayloadSchema.unwrap().shape,
    schema: z.literal("goppi.local_aa_process_observation.v2"),
    backend: z.literal("native"),
    receipt: NativeProcessReceiptSchema,
    request_commitment: LocalAaRequestCommitmentV2Schema,
  })
  .strict()
export const NativeAaObservationPayloadSchema = observationObject.readonly()
export const LocalAaProcessObservationV2Schema = observationObject
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) => {
    checkNativeAaContent(value, "process-observation", context)
    if (
      value.receipt.request_digest !== value.request_commitment.request_digest ||
      (value.operation === "verifier") !==
        (value.request_commitment.expected_public_identity_digest !== undefined)
    )
      context.addIssue({ code: "custom", message: "native A/A observation binding mismatch" })
  })
export type LocalAaProcessObservationV2 = z.infer<typeof LocalAaProcessObservationV2Schema>
const outcomeObject = ParsedOutcomePayloadSchema.unwrap()
  .extend({ schema: z.literal("goppi.local_aa_parsed_outcome.v2"), backend: z.literal("native") })
  .strict()
export const NativeAaOutcomePayloadSchema = outcomeObject.readonly()
export const LocalAaParsedOutcomeV2Schema = outcomeObject
  .extend({ content_digest: DigestSchema, authentication_tag: DigestSchema })
  .strict()
  .readonly()
  .superRefine((value, context) => checkNativeAaContent(value, "parsed-outcome", context))
export type LocalAaParsedOutcomeV2 = z.infer<typeof LocalAaParsedOutcomeV2Schema>
export const sealNativeAaEnrollment = (input: unknown, key: Uint8Array) =>
  sealNativeAa(
    LocalAaPairEnrollmentV2Schema,
    "enrollment",
    NativeAaEnrollmentPayloadSchema.parse(input),
    key,
  )
export const sealNativeAaObservation = (input: unknown, key: Uint8Array) =>
  sealNativeAa(
    LocalAaProcessObservationV2Schema,
    "process-observation",
    NativeAaObservationPayloadSchema.parse(input),
    key,
  )
export const sealNativeAaOutcome = (input: unknown, key: Uint8Array) =>
  sealNativeAa(
    LocalAaParsedOutcomeV2Schema,
    "parsed-outcome",
    NativeAaOutcomePayloadSchema.parse(input),
    key,
  )
export const verifyNativeAaEnrollment = (input: unknown, key: Uint8Array) =>
  verifyNativeAa(LocalAaPairEnrollmentV2Schema, "enrollment", input, key)
export const verifyNativeAaObservation = (input: unknown, key: Uint8Array) =>
  verifyNativeAa(LocalAaProcessObservationV2Schema, "process-observation", input, key)
export const verifyNativeAaOutcome = (input: unknown, key: Uint8Array) =>
  verifyNativeAa(LocalAaParsedOutcomeV2Schema, "parsed-outcome", input, key)

/** The digest a native pair's request commitment keeps of its argv. */
export function nativeAaArgvDigest(argv: readonly string[]): string {
  return nativeAaDigest("request-argv", argv)
}

export function createNativeAaRequestCommitment(
  request: NativeProcessRequest,
  key: Uint8Array,
  expectedPublicIdentity?: unknown,
) {
  const validated = validateNativeProcessRequest(request)
  if (
    !validated.ok ||
    (request.operation === "verifier") !== (expectedPublicIdentity !== undefined)
  )
    throw new LocalAaError("LOCAL_AA_INPUT_INVALID")
  const { argv, environment, stdin, ...identity } = request
  return LocalAaRequestCommitmentV2Schema.parse({
    schema: "goppi.local_aa_request_commitment.v2",
    backend: "native",
    request_digest: validated.requestDigest,
    public_identity_digest: nativeAaDigest("request-public-identity", {
      ...identity,
      public_environment_names: Object.keys(environment).sort(),
      stdin_max_bytes: stdin.max_bytes,
    }),
    argv_digest: nativeAaArgvDigest(argv),
    environment_digest: nativeAaDigest("request-environment", environment),
    stdin_max_bytes: stdin.max_bytes,
    stdin_fingerprint: nativeAaTag("request-stdin", stdin.content, key),
    ...(expectedPublicIdentity === undefined
      ? {}
      : {
          expected_public_identity_digest:
            deriveLocalAaExpectedPublicIdentityDigest(expectedPublicIdentity),
        }),
  })
}
