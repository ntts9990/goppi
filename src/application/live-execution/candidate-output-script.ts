import { createHash } from "node:crypto"
import { z } from "zod"
import type { AgentAnswerRejection } from "../../binding/outcome-detail.js"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { exactUtf8 } from "../../content-addressing/exact-utf8.js"
import { CandidatePatchAnswerSchema } from "../../contracts/candidate-patch-answer.js"
import { hasDuplicateJsonKey } from "../../contracts/strict-json-text.js"
import {
  type CandidateJsonCall,
  CandidateJsonCallSchema,
  candidateJsonInvocation,
} from "../../evalset/candidate-call-contracts.js"
import type { CapturedStream } from "../../runtime/captured-stream.js"

export const CANDIDATE_OUTPUT_REQUEST_MAX_BYTES = 1_048_576
export const CANDIDATE_OUTPUT_MAX_BYTES = 64 * 1_024
export const CANDIDATE_OUTPUT_EXECUTABLE = "/usr/local/bin/node"

/** Pure text admission; it says nothing about the bytes a process actually emitted. */
export function assertCandidateOutputText(text: string): void {
  if (!text.isWellFormed() || Buffer.byteLength(text, "utf8") > CANDIDATE_OUTPUT_MAX_BYTES) {
    throw new TypeError("CANDIDATE_OUTPUT_INVALID")
  }
  try {
    JSON.parse(text)
    if (hasDuplicateJsonKey(text)) throw new TypeError("CANDIDATE_OUTPUT_INVALID")
  } catch {
    throw new TypeError("CANDIDATE_OUTPUT_INVALID")
  }
}

const CandidateOutputRequestSchema = z
  .object({
    schema: z.literal("goppi.candidate_output_request.v1"),
    case_id: z.string().min(1).max(256),
    call: CandidateJsonCallSchema,
    answer: CandidatePatchAnswerSchema,
  })
  .strict()
  .readonly()

/** Distinguishes a rejected agent patch from an invalid approved call or executor failure. */
export class CandidateOutputAdmissionError extends TypeError {
  constructor(
    message: string,
    readonly detail: AgentAnswerRejection,
  ) {
    super(message)
  }
}

/** Candidate-visible input only: no nonce, expected value, scorer body or hidden test. */
export function buildCandidateOutputInput(input: {
  case_id: string
  call: CandidateJsonCall
  answer_text: string
}): string {
  if (Buffer.byteLength(input.answer_text, "utf8") > CANDIDATE_OUTPUT_REQUEST_MAX_BYTES) {
    throw new CandidateOutputAdmissionError("CANDIDATE_OUTPUT_INPUT_LIMIT", "answer_byte_limit")
  }
  if (!input.answer_text.isWellFormed())
    throw new CandidateOutputAdmissionError("CANDIDATE_OUTPUT_ANSWER_UNICODE", "answer_malformed")
  let answer: unknown
  try {
    answer = JSON.parse(input.answer_text)
  } catch {
    throw new CandidateOutputAdmissionError("CANDIDATE_OUTPUT_ANSWER_NOT_JSON", "answer_not_json")
  }
  if (hasDuplicateJsonKey(input.answer_text)) {
    throw new CandidateOutputAdmissionError(
      "CANDIDATE_OUTPUT_ANSWER_DUPLICATE_KEY",
      "answer_malformed",
    )
  }
  const parsedAnswer = CandidatePatchAnswerSchema.safeParse(answer)
  if (!parsedAnswer.success)
    throw new CandidateOutputAdmissionError("CANDIDATE_OUTPUT_ANSWER_MALFORMED", "answer_malformed")
  if (parsedAnswer.data.case_id !== input.case_id)
    throw new CandidateOutputAdmissionError("CANDIDATE_OUTPUT_ANSWER_CASE", "answer_case_mismatch")
  if (parsedAnswer.data.files.length !== 1)
    throw new CandidateOutputAdmissionError("CANDIDATE_OUTPUT_ANSWER_MALFORMED", "answer_malformed")
  if (parsedAnswer.data.files[0]?.path !== input.call.module_path)
    throw new CandidateOutputAdmissionError(
      "CANDIDATE_OUTPUT_ANSWER_PATH",
      "answer_path_not_allowed",
    )
  const request = CandidateOutputRequestSchema.parse({
    schema: "goppi.candidate_output_request.v1",
    case_id: input.case_id,
    call: input.call,
    answer: parsedAnswer.data,
  })
  if (!request.answer.files[0]?.content.isWellFormed()) {
    throw new CandidateOutputAdmissionError("CANDIDATE_OUTPUT_ANSWER_UNICODE", "answer_malformed")
  }
  const content = canonicalJson({
    schema: request.schema,
    case_id: request.case_id,
    call: candidateJsonInvocation(request.call),
    answer: request.answer,
  })
  if (Buffer.byteLength(content, "utf8") > CANDIDATE_OUTPUT_REQUEST_MAX_BYTES) {
    throw new CandidateOutputAdmissionError("CANDIDATE_OUTPUT_INPUT_LIMIT", "answer_byte_limit")
  }
  return content
}

/** A candidate's JSON output text from its raw stdout, or null when the bytes are not one. */
export function candidateOutputText(raw: Uint8Array): string | null {
  const text = exactUtf8(raw)
  try {
    if (text !== null) assertCandidateOutputText(text)
    return text
  } catch {
    return null
  }
}

/**
 * A finished candidate run's stdout, the bytes its receipt vouches for: its JSON output text, or the
 * evidence that the output failed the contract. The fixed program writes nothing but the JSON of
 * the candidate's return value, as it is, so bytes over the cap or not UTF-8 are the candidate
 * code's own. The evidence keeps the bytes when they fit the cap, and only their size and digest
 * past it.
 */
export function admitCandidateOutput(stdout: CapturedStream):
  | Readonly<{
      kind: "accepted"
      text: string
      raw_stdout_bytes: number
      raw_stdout_sha256: string
    }>
  | Readonly<{
      kind: "rejected"
      raw_stdout_base64?: string
      raw_stdout_bytes: number
      raw_stdout_sha256: string
    }> {
  const raw = stdout.bytes()
  const evidence = {
    raw_stdout_bytes: raw.byteLength,
    raw_stdout_sha256: `sha256:${createHash("sha256").update(raw).digest("hex")}`,
  }
  if (raw.byteLength > CANDIDATE_OUTPUT_MAX_BYTES) return { kind: "rejected", ...evidence }
  const text = candidateOutputText(raw)
  return text === null
    ? { kind: "rejected", raw_stdout_base64: stdout.base64(), ...evidence }
    : { kind: "accepted", text, ...evidence }
}
