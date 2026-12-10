import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { RelativeProjectPathSchema } from "../contracts/relative-project-path.js"
import { hasDuplicateJsonKey, MAX_VERIFIER_EXPECTED_BYTES } from "../contracts/strict-json-text.js"

/** First isolated profile: one no-argument JavaScript export returning a JSON value. */
export const CANDIDATE_JSON_SCORER_ID = "compare-json-v1"

export const CandidateJsonCallSchema = z
  .object({
    schema: z.literal("goppi.candidate_json_call.v1"),
    module_path: RelativeProjectPathSchema.refine(
      (path) => path.isWellFormed() && path.startsWith("src/") && /\.(?:m)?js$/u.test(path),
      "candidate call module must be a JavaScript file under src/",
    ),
    export_name: z.string().regex(/^[A-Za-z_$][A-Za-z0-9_$]*$/u),
    arguments: z.tuple([]).readonly(),
    commitment_nonce: z.string().regex(/^[a-f0-9]{64}$/u),
  })
  .strict()
  .readonly()

export type CandidateJsonCall = z.infer<typeof CandidateJsonCallSchema>

/** The call as an evalset author writes it: `goppi evalset draft` adds the private nonce. */
export const CandidateJsonInvocationSchema = CandidateJsonCallSchema.unwrap()
  .omit({ commitment_nonce: true })
  .strict()
  .readonly()

export type CandidateJsonInvocation = z.infer<typeof CandidateJsonInvocationSchema>

const CompareJsonExpectedBodyV1Schema = z
  .object({
    schema: z.literal("goppi.compare_expected.v1"),
    kind: z.literal("json"),
    expected_file: z.literal("expected.json"),
    expected: z.string().min(1),
  })
  .strict()
  .readonly()

const CommitmentNonceSchema = z.string().regex(/^[a-f0-9]{64}$/u)

const CompareJsonExpectedBodyV2Schema = z
  .object({
    schema: z.literal("goppi.compare_expected.v2"),
    kind: z.literal("json"),
    expected_file: z.literal("expected.json"),
    expected: z.string().min(1),
    commitment_nonce: CommitmentNonceSchema,
  })
  .strict()
  .readonly()

const CompareJsonExpectedBodySchema = z.discriminatedUnion("schema", [
  CompareJsonExpectedBodyV1Schema,
  CompareJsonExpectedBodyV2Schema,
])

export type CanonicalCandidateJsonExpectedBody = z.infer<typeof CompareJsonExpectedBodySchema>

/** Parses the fixed scorer body only when its JSON and nested expected value are canonical. */
export function parseCanonicalCandidateJsonExpectedBody(
  text: string,
): CanonicalCandidateJsonExpectedBody {
  const body = CompareJsonExpectedBodySchema.parse(JSON.parse(text))
  if (canonicalJson(body) !== text) throw new Error("candidate JSON expected body is not canonical")
  if (
    !body.expected.isWellFormed() ||
    Buffer.byteLength(body.expected, "utf8") > MAX_VERIFIER_EXPECTED_BYTES
  ) {
    throw new Error("candidate JSON expected value is invalid")
  }
  JSON.parse(body.expected)
  if (hasDuplicateJsonKey(body.expected)) {
    throw new Error("candidate JSON expected value has duplicate keys")
  }
  return body
}

/** Adds a private commitment to a canonical v1 body without changing its expected value. */
export function serializePrivateCandidateJsonExpectedBodyV2(
  v1Body: string,
  nonceHex: string,
): string {
  const body = parseCanonicalCandidateJsonExpectedBody(v1Body)
  if (body.schema !== "goppi.compare_expected.v1") {
    throw new Error("candidate JSON expected body must be v1")
  }
  const commitment_nonce = CommitmentNonceSchema.parse(nonceHex)
  return canonicalJson({
    schema: "goppi.compare_expected.v2",
    kind: body.kind,
    expected_file: body.expected_file,
    expected: body.expected,
    commitment_nonce,
  })
}

/** Stable scoring payload for private redraft lookup and historical holdout exposure. */
export function canonicalCandidateJsonExpectedSourceBody(text: string): string {
  const body = parseCanonicalCandidateJsonExpectedBody(text)
  if (body.schema === "goppi.compare_expected.v1") return text
  return canonicalJson({
    schema: "goppi.compare_expected.v1",
    kind: body.kind,
    expected_file: body.expected_file,
    expected: body.expected,
  })
}

/** Structural admission for the fixed scorer body; full request sizing remains application-owned. */
export function isCanonicalCandidateJsonExpectedBody(text: string): boolean {
  try {
    parseCanonicalCandidateJsonExpectedBody(text)
    return true
  } catch {
    return false
  }
}

export function candidateJsonInvocation(input: unknown): CandidateJsonInvocation {
  const { commitment_nonce: _nonce, ...invocation } = CandidateJsonCallSchema.parse(input)
  return invocation
}

export function calculateCandidateJsonCallDigest(input: unknown): string {
  const call = CandidateJsonCallSchema.parse(input)
  return calculateLengthPrefixedSha256([
    "goppi:candidate-json-call:v1",
    call.commitment_nonce,
    canonicalJson(candidateJsonInvocation(call)),
  ])
}
