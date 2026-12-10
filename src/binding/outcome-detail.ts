import { z } from "zod"

/**
 * An answer the agent produced that fails the answer contract, named by the verifier's own
 * admission reason. Each is the agent's failure, not the verifier's or the host's, so the unit is
 * scored against its arm. The set is closed: a verifier reason outside it never reaches
 * `agent_answer`.
 *
 * This object is the only list of these reasons. The companion-test verifier's TypeScript
 * admission (`validateCandidateAnswer`) returns its values and its container script is built with
 * them, so the reason a container sends and the reason goppi scores cannot drift apart. It lives
 * with the binding contracts so the evidence schema can tie a `detail` to its reason.
 */
export const AGENT_ANSWER_REJECTION = Object.freeze({
  /**
   * The reply was not JSON at all. Split from `malformed` because the two name different
   * failures and the fix for each is different: a reply that never parses is a presentation
   * failure, such as a fenced block or a sentence around the object, while one that parses is
   * an agent that answered in the wrong shape. The refusal reason must preserve this distinction
   * because answer text is not stored for later inspection.
   */
  notJson: "answer_not_json",
  /** Parsed as JSON, but not the envelope: wrong types, missing fields or extra keys. */
  malformed: "answer_malformed",
  byteLimit: "answer_byte_limit",
  caseMismatch: "answer_case_mismatch",
  duplicatePath: "answer_duplicate_path",
  pathNotAllowed: "answer_path_not_allowed",
} as const)
export type AgentAnswerRejection =
  (typeof AGENT_ANSWER_REJECTION)[keyof typeof AGENT_ANSWER_REJECTION]
export const AGENT_ANSWER_REJECTIONS: readonly AgentAnswerRejection[] = Object.freeze(
  Object.values(AGENT_ANSWER_REJECTION),
)
/**
 * A verifier refusal above, `no_answer` for a settled runner without a final answer, an answer
 * that is not UTF-8, a locally verified producer-output rejection, or a fixed program whose
 * candidate code failed. The last four are not verifier-supplied refusals. `answer_byte_limit`
 * also names a locally checked answer too large to verify.
 */
export const AgentAnswerDetailSchema = z.enum({
  ...AGENT_ANSWER_REJECTION,
  noAnswer: "no_answer",
  /** goppi established that candidate code failed after the fixed runner's start marker. */
  candidateCodeFailed: "candidate_code_failed",
  /**
   * A settled runner's answer bytes are not UTF-8, so they are no text a verifier could read
   * (WHATWG Encoding, UTF-8 decode without BOM or fail; RFC 8259, 8.1).
   */
  answerNotUtf8: "answer_not_utf8",
  /** Locally observed output from a fixed producer failed the declared JSON response contract. */
  candidateOutputInvalid: "candidate_output_invalid",
})
export type AgentAnswerDetail = z.infer<typeof AgentAnswerDetailSchema>

/** Answer failures goppi establishes from the runner process, before any verifier. */
export const RunnerAnswerDetailSchema = AgentAnswerDetailSchema.extract([
  "noAnswer",
  "candidateCodeFailed",
  "byteLimit",
  "answerNotUtf8",
])
export type RunnerAnswerDetail = z.infer<typeof RunnerAnswerDetailSchema>

/** Whether a recorded detail is one of the runner answer failures above, and no other value. */
export function isRunnerAnswerDetail(value: unknown): value is RunnerAnswerDetail {
  return RunnerAnswerDetailSchema.safeParse(value).success
}

/** What the companion-test verifier reports for every non-verdict that is not a refusal. */
export const COMPANION_TEST_INDETERMINATE = "companion_test_indeterminate"

/**
 * What a `verifier_infra` unit keeps of the verifier's reason. A reason goppi's own verifier
 * documents is kept as written. Any other reason is replaced by a fixed token, never copied:
 * the verifier runs private material, so its free text may carry what the evaluation keeps
 * private, and a sanitised or truncated copy would still carry it.
 */
export const KNOWN_VERIFIER_INFRA_REASONS = [COMPANION_TEST_INDETERMINATE] as const
export const UNRECOGNIZED_VERIFIER_REASON = "unrecognized_verifier_reason"
export const VerifierInfraDetailSchema = z.enum([
  ...KNOWN_VERIFIER_INFRA_REASONS,
  UNRECOGNIZED_VERIFIER_REASON,
])
export type VerifierInfraDetail = z.infer<typeof VerifierInfraDetailSchema>
