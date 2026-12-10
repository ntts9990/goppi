import { admitCandidateOutput } from "../../../src/application/live-execution/candidate-output-script.js"
import { sealPreparedCase } from "../../../src/application/live-execution/evaluation-checkpoint-contracts.js"
import type { ProducerOutputPayload } from "../../../src/application/live-execution/producer-output-checkpoint.js"
import { DIGEST_A, DIGEST_B } from "../../contracts/fixtures.js"
import { capturedStream } from "../../runtime/captured-output.js"
import { PREPARED_CASE_TEST_KEY, preparedCaseFixture } from "./evaluation-checkpoint-fixtures.js"

export function producerOutputFixture(
  overrides: Partial<ProducerOutputPayload> = {},
): ProducerOutputPayload {
  const prepared = sealPreparedCase(preparedCaseFixture(), PREPARED_CASE_TEST_KEY)
  const accepted = admitCandidateOutput(capturedStream('{"value":10e-1}'))
  if (accepted.kind !== "accepted") throw new Error("fixture output not accepted")
  return {
    schema: "goppi.isolated_json_producer_output.v1",
    run_id: prepared.run_id,
    stage: prepared.stage,
    stage_input_digest: prepared.stage_input_digest,
    repeat_count: prepared.repeat_count,
    repeat_index: prepared.repeat_index,
    evidence_run_id: prepared.evidence_run_id,
    arm: prepared.arm,
    case_id: prepared.case_id,
    evalset_digest: prepared.evalset_digest,
    candidate_call_digest: prepared.candidate_call_digest,
    prepared_case_digest: prepared.content_digest,
    producer_attempt_id: "d".repeat(64),
    producer_request_digest: DIGEST_A,
    producer_receipt_digest: DIGEST_B,
    output_text: accepted.text,
    raw_stdout_bytes: accepted.raw_stdout_bytes,
    raw_stdout_sha256: accepted.raw_stdout_sha256,
    ...overrides,
  }
}
