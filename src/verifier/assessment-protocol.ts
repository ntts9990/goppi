import { ZodError, z } from "zod"
import { CaseInventoryCaseIdSchema } from "../case-inventory/contracts.js"
import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../contracts/common.js"

const ASSESSMENT_VERIFIER_FIELD_LIMIT_BYTES = 1_048_576
// Three 1 MiB fields plus a 64 KiB verifier body remain below 20 MiB even if every UTF-8 byte
// expands to a six-byte JSON escape. Native stdin accepts at most 64 MiB.
export const ASSESSMENT_VERIFIER_STDIN_LIMIT_BYTES = 20 * 1024 * 1024
export const ASSESSMENT_VERIFIER_STDOUT_LIMIT_BYTES = 1_048_576
const ASSESSMENT_VERIFIER_REASON_LIMIT_BYTES = 4_096
const ASSESSMENT_VERIFIER_REQUEST_DIGEST_DOMAIN = "goppi:assessment-verifier-request:v1"

const WellFormedTextSchema = z.string().refine((value) => value.isWellFormed(), "invalid UTF-16")
const boundedUtf8 = (maxBytes: number) =>
  WellFormedTextSchema.refine((value) => Buffer.byteLength(value, "utf8") <= maxBytes, {
    message: "text byte limit exceeded",
  })
const IdentitySchema = boundedUtf8(128).min(1)
const AssessmentIdSchema = IdentitySchema.regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u)
const ControlSlotIdSchema = IdentitySchema.regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u)
const SubmissionFingerprintSchema = z.string().regex(/^hmac-sha256:[a-f0-9]{64}$/u)

const AssessmentVerifierRequestShape = {
  schema: z.literal("goppi.assessment_verifier_request.v1"),
  assessment_id: AssessmentIdSchema,
  case_id: CaseInventoryCaseIdSchema,
  slot_kind: z.enum(["control", "subject"]),
  slot_id: CaseInventoryCaseIdSchema,
  input_binding_digest: DigestSchema,
  case_source: z
    .object({
      kind: z.literal("reviewed_inventory"),
      inventory_id: IdentitySchema,
      inventory_digest: DigestSchema,
      private_closure_tag: DigestSchema,
      review_receipt_tag: DigestSchema,
    })
    .strict()
    .readonly(),
  submission_fingerprint: SubmissionFingerprintSchema,
  verifier: z
    .object({
      verifier_id: IdentitySchema,
      verifier_identity_digest: DigestSchema,
      source_digest: DigestSchema,
      profile_identity_digest: DigestSchema,
      runtime_digest: DigestSchema,
    })
    .strict()
    .readonly(),
  task: z
    .object({ assistant_output: boundedUtf8(ASSESSMENT_VERIFIER_FIELD_LIMIT_BYTES) })
    .strict()
    .readonly(),
  material: z
    .object({
      instruction: boundedUtf8(ASSESSMENT_VERIFIER_FIELD_LIMIT_BYTES).refine(
        (value) => value.trim().length > 0,
        "instruction is required",
      ),
      private_material: boundedUtf8(ASSESSMENT_VERIFIER_FIELD_LIMIT_BYTES),
    })
    .strict()
    .readonly(),
} as const

const AssessmentVerifierRequestPayloadSchema = z
  .object(AssessmentVerifierRequestShape)
  .strict()
  .superRefine(checkSlotBinding)

export const AssessmentVerifierRequestSchema = z
  .object({ ...AssessmentVerifierRequestShape, request_digest: DigestSchema })
  .strict()
  .readonly()
  .superRefine((request, context) => {
    checkSlotBinding(request, context)
    if (request.request_digest !== calculateAssessmentVerifierRequestDigest(request)) {
      context.addIssue({
        code: "custom",
        path: ["request_digest"],
        message: "assessment verifier request digest does not match contents",
      })
    }
  })

export type AssessmentVerifierRequest = z.infer<typeof AssessmentVerifierRequestSchema>
export type AssessmentVerifierRequestPayload = z.input<
  typeof AssessmentVerifierRequestPayloadSchema
>

const AssessmentVerifierOutcomeSchema = z.discriminatedUnion("kind", [
  z
    .object({ kind: z.literal("binary"), value: z.boolean() })
    .strict()
    .readonly(),
  z
    .object({
      kind: z.literal("unknown"),
      reason: boundedUtf8(ASSESSMENT_VERIFIER_REASON_LIMIT_BYTES).min(1),
    })
    .strict()
    .readonly(),
  z
    .object({
      kind: z.literal("indeterminate"),
      reason: boundedUtf8(ASSESSMENT_VERIFIER_REASON_LIMIT_BYTES).min(1),
    })
    .strict()
    .readonly(),
])

export const AssessmentVerifierResponseSchema = z
  .object({
    schema: z.literal("goppi.assessment_verifier_response.v1"),
    request_digest: DigestSchema,
    verifier_runtime_digest: DigestSchema,
    outcome: AssessmentVerifierOutcomeSchema,
  })
  .strict()
  .readonly()

export type AssessmentVerifierResponse = z.infer<typeof AssessmentVerifierResponseSchema>

export type AssessmentVerifierParsedResult =
  | Readonly<{
      classification: "success" | "verifier"
      verdict: "pass" | "fail"
      outcome: Extract<AssessmentVerifierResponse["outcome"], { kind: "binary" }>
    }>
  | Readonly<{
      classification: "verifier"
      status: "unknown_outcome"
      outcome: Extract<AssessmentVerifierResponse["outcome"], { kind: "unknown" | "indeterminate" }>
    }>
  | Readonly<{
      classification: "verifier"
      status: "verifier_protocol_error" | "verifier_identity_mismatch"
    }>

/** Create a neutral request and bind its exact payload without hashing the digest field itself. */
export function createAssessmentVerifierRequest(
  input: AssessmentVerifierRequestPayload,
): AssessmentVerifierRequest {
  const payload = AssessmentVerifierRequestPayloadSchema.parse(input)
  const request = AssessmentVerifierRequestSchema.parse({
    ...payload,
    request_digest: calculateAssessmentVerifierRequestDigest(payload),
  })
  assertRequestSize(request)
  return request
}

/** Calculate the request identity over the strict payload, excluding `request_digest`. */
export function calculateAssessmentVerifierRequestDigest(
  input: AssessmentVerifierRequestPayload | AssessmentVerifierRequest,
): string {
  const { request_digest: _requestDigest, ...candidate } = input as AssessmentVerifierRequest
  const payload = AssessmentVerifierRequestPayloadSchema.parse(candidate)
  return calculateLengthPrefixedSha256([
    ASSESSMENT_VERIFIER_REQUEST_DIGEST_DOMAIN,
    canonicalJson(payload),
  ])
}

/** Encode the exact canonical bytes accepted by the neutral verifier. */
export function encodeAssessmentVerifierRequest(input: unknown): string {
  const request = AssessmentVerifierRequestSchema.parse(input)
  assertRequestSize(request)
  return canonicalJson(request)
}

/** Decode canonical verifier stdin and revalidate its self-excluding request digest. */
export function inspectAssessmentVerifierRequest(stdinContent: string): AssessmentVerifierRequest {
  if (Buffer.byteLength(stdinContent, "utf8") > ASSESSMENT_VERIFIER_STDIN_LIMIT_BYTES) {
    throw new AssessmentVerifierProtocolError("ASSESSMENT_VERIFIER_INPUT_LIMIT")
  }
  const request = AssessmentVerifierRequestSchema.parse(JSON.parse(stdinContent))
  if (canonicalJson(request) !== stdinContent) {
    throw new AssessmentVerifierProtocolError("ASSESSMENT_VERIFIER_REQUEST_NONCANONICAL")
  }
  return request
}

/** Parse one response and verify both request and runtime identity echoes. */
export function parseAssessmentVerifierResponse(
  stdout: string,
  expectedInput: AssessmentVerifierRequest,
): AssessmentVerifierParsedResult {
  try {
    const expected = AssessmentVerifierRequestSchema.parse(expectedInput)
    if (Buffer.byteLength(stdout, "utf8") > ASSESSMENT_VERIFIER_STDOUT_LIMIT_BYTES) {
      return protocolError()
    }
    const response = parseSingleResponse(stdout)
    if (response === undefined) return protocolError()
    if (
      response.request_digest !== expected.request_digest ||
      response.verifier_runtime_digest !== expected.verifier.runtime_digest
    ) {
      return { classification: "verifier", status: "verifier_identity_mismatch" }
    }
    if (response.outcome.kind === "unknown" || response.outcome.kind === "indeterminate") {
      return { classification: "verifier", status: "unknown_outcome", outcome: response.outcome }
    }
    const verdict = response.outcome.value ? "pass" : "fail"
    return {
      classification: verdict === "pass" ? "success" : "verifier",
      verdict,
      outcome: response.outcome,
    }
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof ZodError) return protocolError()
    throw error
  }
}

export class AssessmentVerifierProtocolError extends Error {
  readonly code: "ASSESSMENT_VERIFIER_INPUT_LIMIT" | "ASSESSMENT_VERIFIER_REQUEST_NONCANONICAL"

  constructor(code: AssessmentVerifierProtocolError["code"]) {
    super(code)
    this.name = "AssessmentVerifierProtocolError"
    this.code = code
  }
}

function assertRequestSize(request: AssessmentVerifierRequest): void {
  if (Buffer.byteLength(canonicalJson(request), "utf8") > ASSESSMENT_VERIFIER_STDIN_LIMIT_BYTES) {
    throw new AssessmentVerifierProtocolError("ASSESSMENT_VERIFIER_INPUT_LIMIT")
  }
}

function parseSingleResponse(stdout: string): AssessmentVerifierResponse | undefined {
  // The request is byte-canonical; the response is one strict JSON value whose raw
  // bytes remain available in the native receipt. JSON whitespace has no verdict meaning.
  if (stdout.trim().length === 0) return undefined
  return AssessmentVerifierResponseSchema.parse(JSON.parse(stdout))
}

function checkSlotBinding(
  request: Readonly<{ slot_kind: "control" | "subject"; slot_id: string; case_id: string }>,
  context: z.RefinementCtx,
): void {
  if (request.slot_kind === "subject" && request.slot_id !== request.case_id) {
    context.addIssue({
      code: "custom",
      path: ["slot_id"],
      message: "subject slot ID must equal case ID",
    })
  }
  if (request.slot_kind === "control" && !ControlSlotIdSchema.safeParse(request.slot_id).success) {
    context.addIssue({
      code: "custom",
      path: ["slot_id"],
      message: "control slot ID must be a token",
    })
  }
}

function protocolError(): AssessmentVerifierParsedResult {
  return { classification: "verifier", status: "verifier_protocol_error" }
}
