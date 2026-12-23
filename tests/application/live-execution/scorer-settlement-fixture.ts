import { sealPreparedCase } from "../../../src/application/live-execution/evaluation-checkpoint-contracts.js"
import { aggregateCaseTraces } from "../../../src/application/live-execution/observation.js"
import { sealProducerOutput } from "../../../src/application/live-execution/producer-output-checkpoint.js"
import type { ScorerSettlementInput } from "../../../src/application/live-execution/scorer-settlement.js"
import { calculateTraceDigest } from "../../../src/binding/trace-digest.js"
import {
  calculateEvalsetApprovalReceiptDigest,
  EvalsetApprovalReceiptSchema,
} from "../../../src/evalset/authoring.js"
import {
  CANDIDATE_JSON_SCORER_ID,
  calculateCandidateJsonCallDigest,
} from "../../../src/evalset/candidate-call-contracts.js"
import { calculateEvalsetDigest } from "../../../src/evalset/digests.js"
import { calculateLocalCaseDigest } from "../../../src/evalset/local-authoring.js"
import { calculateVerifierLogicDigest } from "../../../src/evalset/private-explore-contracts.js"
import { createAuthoringView, partitionEvalset } from "../../../src/evalset/split.js"
import { orderedDevelopmentStageCaseIds } from "../../../src/evalset/stage-partition.js"
import { verifyApprovedEvalsetBundle } from "../../../src/evalset/storage.js"
import { EvalCaseSchema, EvalsetSchema } from "../../../src/evalset/types.js"
import { sealDockerProcessReceipt } from "../../../src/runtime/docker-contracts.js"
import {
  createCompareVerifierProgram,
  createHistoricalCompareJsonVerifierProgram,
} from "../../../src/verifier/compare-verifier-scripts.js"
import {
  calculateVerifierRuntimeDigest,
  createDockerVerifierExecutionPlanV2,
  type DockerVerifierExpectedV2,
} from "../../../src/verifier/docker-protocol.js"
import { DIGEST_A, DIGEST_B, harnessManifest } from "../../contracts/fixtures.js"
import { createEvalset } from "../../evalset/fixtures.js"
import { capturedStream } from "../../runtime/captured-output.js"
import { dockerObservationReceipt, dockerObservationRequest } from "./docker-observation-fixture.js"
import { PREPARED_CASE_TEST_KEY, preparedCaseFixture } from "./evaluation-checkpoint-fixtures.js"
import { producerOutputFixture } from "./producer-output-fixture.js"

export const SCORER_CANDIDATE_CALL = {
  schema: "goppi.candidate_json_call.v1" as const,
  module_path: "src/answer.mjs",
  export_name: "answer",
  arguments: [] as const,
  commitment_nonce: `${"d".repeat(63)}0`,
}

/** `response_text` is a convenience: the scorer wrote this text, and its receipt names its bytes. */
export function scorerSettlementFixture(
  fixtureOverrides: Partial<ScorerSettlementInput> & Readonly<{ response_text?: string }> = {},
  imageRepoDigest = `node@${DIGEST_A}`,
  extraCases = 0,
  legacy = false,
): ScorerSettlementInput {
  const { response_text: responseText, ...overrides } = fixtureOverrides
  const instruction = "isolated scorer fixture instruction"
  const spec = { kind: "json", expected: '{"value":1}' } as const
  const program = legacy
    ? createHistoricalCompareJsonVerifierProgram(spec)
    : createCompareVerifierProgram(spec)
  const body = program.body
  const verifierDigest = calculateVerifierLogicDigest({
    verifier_id: CANDIDATE_JSON_SCORER_ID,
    outcome: "binary",
    protocol: "json_stdio_v2",
    verifier_body: body,
  })
  const caseIds = [
    "case-001",
    "case-002",
    ...Array.from(
      { length: extraCases },
      (_, index) => `case-${String(index + 3).padStart(3, "0")}`,
    ),
  ]
  const base = EvalsetSchema.parse(createEvalset(caseIds))
  const cases = base.cases.map((source, index) => {
    const { content_digest: _oldCaseDigest, ...withoutDigest } = EvalCaseSchema.parse(source)
    const payload = {
      ...withoutDigest,
      verifier: {
        verifier_id: CANDIDATE_JSON_SCORER_ID,
        verifier_digest: verifierDigest,
        outcome: "binary" as const,
        deterministic: true as const,
      },
      candidate_call_digest: calculateCandidateJsonCallDigest({
        ...SCORER_CANDIDATE_CALL,
        commitment_nonce: `${"d".repeat(63)}${index.toString(16)}`,
      }),
    }
    return EvalCaseSchema.parse({
      ...payload,
      content_digest: calculateLocalCaseDigest(payload),
    })
  })
  const { content_digest: _oldEvalsetDigest, ...withoutEvalsetDigest } = base
  const evalsetPayload = { ...withoutEvalsetDigest, cases }
  const evalset = EvalsetSchema.parse({
    ...evalsetPayload,
    content_digest: calculateEvalsetDigest(evalsetPayload),
  })
  const partition = partitionEvalset(evalset).receipt
  const approvalReceiptPayload = {
    schema: "goppi.evalset_approval_receipt.v1" as const,
    draft_digest: DIGEST_A,
    evalset_digest: evalset.content_digest,
    decision: "approved" as const,
    reviewer_id: "synthetic-scorer-fixture",
    leakage_checklist: {
      no_solution_diffs: true,
      no_hidden_verifier_in_authoring: true,
      split_fixed_before_candidate_results: true,
      private_confirm_separated: true,
    } as const,
    case_ids: evalset.cases.map((item) => item.case_id),
    decided_at: "2026-09-10T01:00:00Z",
    assignment_digest: partition.assignment_digest,
  }
  const approved = verifyApprovedEvalsetBundle({
    evalset,
    partition,
    authoring: createAuthoringView(evalset),
    receipt: EvalsetApprovalReceiptSchema.parse({
      ...approvalReceiptPayload,
      content_digest: calculateEvalsetApprovalReceiptDigest(approvalReceiptPayload),
    }),
  })
  const preparedCaseSet = orderedDevelopmentStageCaseIds(partition, "held_in").map((caseId) => {
    const callDigest = evalset.cases.find(
      (value) => value.case_id === caseId,
    )?.candidate_call_digest
    if (callDigest === undefined) throw new Error("scorer fixture requires an approved call")
    return sealPreparedCase(
      preparedCaseFixture({
        case_id: caseId,
        evalset_digest: evalset.content_digest,
        candidate_call_digest: callDigest,
        verifier_digest: verifierDigest,
      }),
      PREPARED_CASE_TEST_KEY,
    )
  })
  const prepared = preparedCaseSet[0]
  if (prepared === undefined) throw new Error("scorer fixture requires an explore case")
  const producer =
    overrides.producer ??
    sealProducerOutput(
      producerOutputFixture({
        prepared_case_digest: prepared.content_digest,
        evalset_digest: evalset.content_digest,
        candidate_call_digest: prepared.candidate_call_digest,
      }),
      PREPARED_CASE_TEST_KEY,
    )
  const aggregateTraceDigest = calculateTraceDigest(
    aggregateCaseTraces(preparedCaseSet.map((item) => item.trace)),
  )
  const executable = program.executable
  const argv = program.argv
  const expected: DockerVerifierExpectedV2 = {
    schema: "goppi.verifier_outcome.v1",
    case_id: producer.case_id,
    run_id: producer.evidence_run_id,
    variant_id: producer.arm,
    split: producer.stage,
    agent: { version: DIGEST_A, manifest: harnessManifest },
    config_hash: DIGEST_B,
    verifier: { verifier_id: CANDIDATE_JSON_SCORER_ID, verifier_digest: verifierDigest },
    trace_digest: aggregateTraceDigest,
    evalset_digest: producer.evalset_digest,
    split_policy_digest: partition.split_policy_digest,
    assignment_digest: partition.assignment_digest,
    outcome: { kind: "unknown", reason: "pending external verification" },
    verifier_runtime_digest: calculateVerifierRuntimeDigest({
      verifierLogicDigest: verifierDigest,
      imageRepoDigest,
      executable,
      argv,
    }),
  }
  const plan = createDockerVerifierExecutionPlanV2({
    argv,
    expected,
    verifierOutcome: "binary",
    observation: {
      schema: "goppi.runner_verification_observation.v1",
      case_id: producer.case_id,
      run_id: producer.evidence_run_id,
      variant_id: producer.arm,
      instruction,
      assistant_output: producer.output_text,
      trace_digest: aggregateTraceDigest,
    },
    material: { instruction, verifierBody: body },
  })
  const request = dockerObservationRequest({
    attempt_id: "e".repeat(64),
    operation: "verifier",
    image_repo_digest: imageRepoDigest,
    executable,
    argv,
    stdin: { content: plan.stdinContent, max_bytes: plan.stdinLimitBytes },
  })
  const response =
    overrides.response ??
    capturedStream(responseText ?? scorerResponse(expected, { kind: "binary", value: true }))
  const baseReceipt = dockerObservationReceipt(request, "completed", true)
  const { content_digest: _oldDigest, ...receiptPayload } = baseReceipt
  const receipt = sealDockerProcessReceipt({
    ...receiptPayload,
    container_id: "a".repeat(64),
    stdout_digest: response.digest("stdout"),
  })
  return {
    approved,
    prepared,
    prepared_case_set: preparedCaseSet,
    producer,
    expected,
    scorer_request: request,
    scorer_receipt: receipt,
    response,
    ...overrides,
  }
}

export function scorerResponse(
  expected: DockerVerifierExpectedV2,
  outcome:
    | Readonly<{ kind: "binary"; value: boolean }>
    | Readonly<{ kind: "scalar"; value: number }>
    | Readonly<{ kind: "unknown"; reason: string }>,
): string {
  return JSON.stringify({
    schema: "goppi.verifier_response.v2",
    case_id: expected.case_id,
    run_id: expected.run_id,
    variant_id: expected.variant_id,
    config_hash: expected.config_hash,
    trace_digest: expected.trace_digest,
    verifier: expected.verifier,
    verifier_runtime_digest: expected.verifier_runtime_digest,
    outcome,
  })
}
