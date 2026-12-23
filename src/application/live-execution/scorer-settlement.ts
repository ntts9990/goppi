import { z } from "zod"

import { getTraceIdentities, verifyIdentity } from "../../binding/identity.js"
import { calculateTraceDigest } from "../../binding/trace-digest.js"
import { ExternalVerifierOutcomeSchema } from "../../binding/types.js"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../../contracts/common.js"
import { CANDIDATE_JSON_SCORER_ID } from "../../evalset/candidate-call-contracts.js"
import { orderedDevelopmentStageCaseIds } from "../../evalset/stage-partition.js"
import { type ApprovedEvalsetBundle, verifyApprovedEvalsetBundle } from "../../evalset/storage.js"
import {
  canonicalContentAuthenticationMatches,
  createCanonicalAuthenticatedRecord,
} from "../../project/authenticated-content.js"
import { CapturedStream } from "../../runtime/captured-stream.js"
import {
  type DockerProcessReceipt,
  type DockerProcessRequestV1,
  validateDockerProcessRequest,
  verifyDockerProcessReceipt,
} from "../../runtime/docker-contracts.js"
import {
  calculateLocalVerifierAnswerCommitment,
  calculateVerifierRuntimeDigest,
  type DockerVerifierExpectedV2,
  inspectLocalVerifierRequestV2,
  parseDockerVerifierResponseV2,
} from "../../verifier/docker-protocol.js"
import {
  assertEvaluationCheckpointKey,
  EvaluationAttemptIdSchema,
  EvaluationUnitIdentityProjectionSchema,
  EvaluationUnitIdentityShape,
  type PreparedCaseCheckpoint,
  sameEvaluationUnitIdentity,
  validateEvaluationUnitIdentity,
  verifyPreparedCase,
} from "./evaluation-checkpoint-contracts.js"
import { assertLocalReceiptMatchesRequest } from "./execution-port.js"
import { createIsolatedScorerProgram } from "./isolated-scorer-program.js"
import { aggregateCaseTraces } from "./observation.js"
import {
  type AnyProducerOutputCheckpoint,
  verifyAnyProducerOutput,
} from "./producer-output-checkpoint.js"

const CONTENT_DOMAIN = "goppi:isolated-json-scorer-settlement:v1"
const AUTHENTICATION_DOMAIN = "goppi:isolated-json-scorer-auth:v1\0"
const EXPECTED_DOMAIN = "goppi:isolated-json-scorer-expected:v1"
const RESPONSE_MAX_BYTES = 64 * 1_024

const ParsedResultSchema = z.union([
  z
    .object({
      classification: z.literal("success"),
      verdict: z.literal("pass"),
      outcome: ExternalVerifierOutcomeSchema,
    })
    .strict()
    .readonly(),
  z
    .object({
      classification: z.literal("verifier"),
      verdict: z.literal("fail"),
      outcome: ExternalVerifierOutcomeSchema,
    })
    .strict()
    .readonly(),
  z
    .object({
      classification: z.literal("verifier"),
      status: z.literal("unknown_outcome"),
      outcome: ExternalVerifierOutcomeSchema,
    })
    .strict()
    .readonly(),
  z
    .object({
      classification: z.literal("verifier"),
      status: z.enum(["verifier_protocol_error", "verifier_identity_mismatch"]),
    })
    .strict()
    .readonly(),
])

const SettlementShape = {
  ...EvaluationUnitIdentityShape,
  schema: z.literal("goppi.isolated_json_scorer_settlement.v1"),
  evalset_digest: DigestSchema,
  candidate_call_digest: DigestSchema,
  prepared_case_digest: DigestSchema,
  prepared_set_digest: DigestSchema,
  producer_output_digest: DigestSchema,
  expected_identity_digest: DigestSchema,
  verifier_logic_digest: DigestSchema,
  verifier_runtime_digest: DigestSchema,
  scorer_attempt_id: EvaluationAttemptIdSchema,
  scorer_request_digest: DigestSchema,
  scorer_receipt_digest: DigestSchema,
  response_text: z.string(),
  parsed_result: ParsedResultSchema,
} as const

const BaseSettlementSchema = z.object(SettlementShape).strict().readonly()
const SettlementDigestInputSchema = z.object(SettlementShape).strip().readonly()
type BaseSettlement = z.infer<typeof BaseSettlementSchema>

function validateSettlement(value: BaseSettlement, context: z.RefinementCtx): void {
  validateEvaluationUnitIdentity(value, context)
  if (!validResponseText(value.response_text)) {
    context.addIssue({ code: "custom", path: ["response_text"], message: "response invalid" })
  }
}

function validResponseText(text: string): boolean {
  return text.isWellFormed() && Buffer.byteLength(text, "utf8") <= RESPONSE_MAX_BYTES
}

const ScorerSettlementPayloadSchema = BaseSettlementSchema.superRefine(validateSettlement)
export const ScorerSettlementCheckpointSchema = z
  .object({
    ...SettlementShape,
    content_digest: DigestSchema,
    authentication_tag: DigestSchema,
  })
  .strict()
  .readonly()
  .superRefine((checkpoint, context) => {
    validateSettlement(checkpoint, context)
    if (checkpoint.content_digest !== settlementDigest(checkpoint)) {
      context.addIssue({ code: "custom", path: ["content_digest"], message: "digest mismatch" })
    }
  })

export type ScorerSettlementCheckpoint = z.infer<typeof ScorerSettlementCheckpointSchema>
export type ScorerSettlementContext = Readonly<{
  approved: ApprovedEvalsetBundle
  prepared: PreparedCaseCheckpoint
  prepared_case_set: readonly PreparedCaseCheckpoint[]
  producer: AnyProducerOutputCheckpoint
  expected: DockerVerifierExpectedV2
  scorer_request: DockerProcessRequestV1
  scorer_receipt: DockerProcessReceipt
}>
export type ScorerSettlementInput = ScorerSettlementContext &
  Readonly<{
    /** The scorer's stdout as captured, which its receipt names by these bytes. */
    response: CapturedStream
  }>

/**
 * Check in-memory consistency of the approved roster and checkpoint chain. The caller must load
 * approval and process observations through their authenticated project stores before using this
 * result as execution evidence; content digests and HMACs alone do not prove a process ran.
 */
export function validateScorerSettlementContext(
  context: ScorerSettlementContext,
  key: Uint8Array,
): Readonly<{ expectedIdentityDigest: string; preparedSetDigest: string }> {
  const prepared = verifyPreparedCase(context.prepared, key)
  const producer = verifyAnyProducerOutput(context.producer, key)
  const { verifier_runtime_digest: runtimeDigest, ...external } = context.expected
  const expected = {
    ...ExternalVerifierOutcomeSchema.parse(external),
    verifier_runtime_digest: DigestSchema.parse(runtimeDigest),
  }
  const approved = verifyApprovedEvalsetBundle(context.approved)
  if (
    approved.evalset.content_digest !== producer.evalset_digest ||
    approved.partition.split_policy_digest !== expected.split_policy_digest ||
    approved.partition.assignment_digest !== expected.assignment_digest ||
    prepared.disposition !== "completed" ||
    !sameEvaluationUnitIdentity(prepared, producer) ||
    producer.prepared_case_digest !== prepared.content_digest ||
    producer.evalset_digest !== prepared.evalset_digest ||
    producer.candidate_call_digest !== prepared.candidate_call_digest ||
    expected.verifier.verifier_digest !== prepared.verifier_digest ||
    expected.case_id !== producer.case_id ||
    expected.run_id !== producer.evidence_run_id ||
    expected.variant_id !== producer.arm ||
    expected.split !== producer.stage ||
    expected.evalset_digest !== producer.evalset_digest ||
    expected.verifier.verifier_id !== CANDIDATE_JSON_SCORER_ID
  ) {
    throw new TypeError("SCORER_SETTLEMENT_CONTEXT_MISMATCH")
  }
  const { outcome: _outcome, ...expectedIdentity } = expected
  const preparedSetDigest = validatePreparedSet(context, prepared, producer, expected, key)
  const request = context.scorer_request
  const receipt = verifyDockerProcessReceipt(context.scorer_receipt)
  const validatedRequest = validateDockerProcessRequest(request)
  if (!validatedRequest.ok) throw new TypeError("SCORER_SETTLEMENT_REQUEST_INVALID")
  assertLocalReceiptMatchesRequest(request, receipt)
  const inspected = inspectLocalVerifierRequestV2(request.stdin.content, "binary")
  const parsedRequest = JSON.parse(request.stdin.content) as {
    material: { verifierBody: string }
  }
  let program: ReturnType<typeof createIsolatedScorerProgram>
  try {
    program = createIsolatedScorerProgram(parsedRequest.material.verifierBody, request)
  } catch {
    throw new TypeError("SCORER_SETTLEMENT_CONTEXT_MISMATCH")
  }
  if (
    request.schema !== "goppi.docker_process_request.v1" ||
    request.operation !== "verifier" ||
    request.network !== "none" ||
    receipt.termination_reason !== "completed" ||
    receipt.exit_code !== 0 ||
    receipt.container_id === null ||
    receipt.oom_killed ||
    receipt.output_available !== true ||
    canonicalJson(inspected.expected) !== canonicalJson(expectedIdentity) ||
    inspected.answer_digest !==
      calculateLocalVerifierAnswerCommitment(producer.output_text).answer_digest ||
    inspected.task_instruction_digest !== inspected.material_instruction_digest ||
    request.executable !== program.executable ||
    canonicalJson(request.argv) !== canonicalJson(program.argv) ||
    expected.verifier_runtime_digest !==
      calculateVerifierRuntimeDigest({
        verifierLogicDigest: expected.verifier.verifier_digest,
        imageRepoDigest: request.image_repo_digest,
        executable: request.executable,
        argv: request.argv,
      })
  ) {
    throw new TypeError("SCORER_SETTLEMENT_CONTEXT_MISMATCH")
  }
  return {
    expectedIdentityDigest: calculateLengthPrefixedSha256([
      EXPECTED_DOMAIN,
      canonicalJson(expectedIdentity),
    ]),
    preparedSetDigest,
  }
}

function validatePreparedSet(
  context: ScorerSettlementContext,
  prepared: PreparedCaseCheckpoint,
  producer: AnyProducerOutputCheckpoint,
  expected: DockerVerifierExpectedV2,
  key: Uint8Array,
): string {
  const caseIds = orderedDevelopmentStageCaseIds(context.approved.partition, producer.stage)
  if (
    caseIds.length < 1 ||
    caseIds.length > 200 ||
    new Set(caseIds).size !== caseIds.length ||
    context.prepared_case_set.length !== caseIds.length
  ) {
    throw new TypeError("SCORER_SETTLEMENT_PREPARED_SET_MISMATCH")
  }
  const cases = context.prepared_case_set.map((item) => verifyPreparedCase(item, key))
  for (const [index, item] of cases.entries()) {
    const approvedCase = context.approved.evalset.cases.find(
      (value) => value.case_id === item.case_id,
    )
    if (
      item.case_id !== caseIds[index] ||
      !sameArmUnit(item, producer) ||
      item.evalset_digest !== producer.evalset_digest ||
      approvedCase?.verifier.verifier_digest !== item.verifier_digest ||
      approvedCase.candidate_call_digest !== item.candidate_call_digest
    ) {
      throw new TypeError("SCORER_SETTLEMENT_PREPARED_SET_MISMATCH")
    }
    const traceIdentity = getTraceIdentities(item.trace).get(item.case_id)
    if (traceIdentity === undefined) throw new TypeError("SCORER_SETTLEMENT_PREPARED_SET_MISMATCH")
    verifyIdentity(traceIdentity, { ...expected, case_id: item.case_id })
  }
  if (
    cases.find((item) => item.case_id === producer.case_id)?.content_digest !==
      prepared.content_digest ||
    calculateTraceDigest(aggregateCaseTraces(cases.map((item) => item.trace))) !==
      expected.trace_digest
  ) {
    throw new TypeError("SCORER_SETTLEMENT_PREPARED_SET_MISMATCH")
  }
  return calculateLengthPrefixedSha256([
    "goppi:isolated-json-prepared-set:v1",
    ...cases.flatMap((item) => [item.case_id, item.content_digest]),
  ])
}

function sameArmUnit(left: PreparedCaseCheckpoint, right: AnyProducerOutputCheckpoint): boolean {
  const { case_id: _leftCaseId, ...leftArm } = EvaluationUnitIdentityProjectionSchema.parse(left)
  const { case_id: _rightCaseId, ...rightArm } = EvaluationUnitIdentityProjectionSchema.parse(right)
  return canonicalJson(leftArm) === canonicalJson(rightArm)
}

/** The receipt names the scorer's stdout by its bytes, so a response binds to it only as bytes. */
function assertResponseBytesMatchReceipt(
  response: CapturedStream | null,
  receipt: DockerProcessReceipt,
): void {
  if (response === null || response.digest("stdout") !== receipt.stdout_digest) {
    throw new TypeError("SCORER_SETTLEMENT_RESPONSE_MISMATCH")
  }
}

function parseIsolatedJsonScorerResponse(responseText: string, expected: DockerVerifierExpectedV2) {
  const parsed = parseDockerVerifierResponseV2(responseText, expected)
  if ("outcome" in parsed && parsed.outcome.outcome.kind === "scalar") {
    return { classification: "verifier", status: "verifier_protocol_error" } as const
  }
  return parsed
}

export function sealScorerSettlement(
  input: ScorerSettlementInput,
  key: Uint8Array,
): ScorerSettlementCheckpoint {
  assertEvaluationCheckpointKey(key)
  const { expectedIdentityDigest, preparedSetDigest } = validateScorerSettlementContext(input, key)
  const responseText = input.response.exactText()
  if (responseText === null || !validResponseText(responseText))
    throw new TypeError("SCORER_RESPONSE_INVALID")
  assertResponseBytesMatchReceipt(input.response, input.scorer_receipt)
  const { producer, prepared, expected } = input
  const payload = ScorerSettlementPayloadSchema.parse({
    schema: "goppi.isolated_json_scorer_settlement.v1",
    ...EvaluationUnitIdentityProjectionSchema.parse(producer),
    evalset_digest: producer.evalset_digest,
    candidate_call_digest: producer.candidate_call_digest,
    prepared_case_digest: prepared.content_digest,
    prepared_set_digest: preparedSetDigest,
    producer_output_digest: producer.content_digest,
    expected_identity_digest: expectedIdentityDigest,
    verifier_logic_digest: expected.verifier.verifier_digest,
    verifier_runtime_digest: expected.verifier_runtime_digest,
    scorer_attempt_id: input.scorer_request.attempt_id,
    scorer_request_digest: input.scorer_receipt.request_digest,
    scorer_receipt_digest: input.scorer_receipt.content_digest,
    response_text: responseText,
    parsed_result: parseIsolatedJsonScorerResponse(responseText, expected),
  })
  return ScorerSettlementCheckpointSchema.parse(
    createCanonicalAuthenticatedRecord(CONTENT_DOMAIN, AUTHENTICATION_DOMAIN, payload, key),
  )
}

export function verifyScorerSettlement(
  input: unknown,
  original: ScorerSettlementContext,
  key: Uint8Array,
): ScorerSettlementCheckpoint {
  assertEvaluationCheckpointKey(key)
  const { expectedIdentityDigest, preparedSetDigest } = validateScorerSettlementContext(
    original,
    key,
  )
  const settlement = ScorerSettlementCheckpointSchema.parse(input)
  const producer = original.producer
  if (
    !sameEvaluationUnitIdentity(settlement, producer) ||
    settlement.evalset_digest !== producer.evalset_digest ||
    settlement.candidate_call_digest !== producer.candidate_call_digest ||
    settlement.prepared_case_digest !== original.prepared.content_digest ||
    settlement.prepared_set_digest !== preparedSetDigest ||
    settlement.producer_output_digest !== producer.content_digest ||
    settlement.expected_identity_digest !== expectedIdentityDigest ||
    settlement.verifier_logic_digest !== original.expected.verifier.verifier_digest ||
    settlement.verifier_runtime_digest !== original.expected.verifier_runtime_digest ||
    settlement.scorer_attempt_id !== original.scorer_request.attempt_id ||
    settlement.scorer_request_digest !== original.scorer_receipt.request_digest ||
    settlement.scorer_receipt_digest !== original.scorer_receipt.content_digest ||
    canonicalJson(settlement.parsed_result) !==
      canonicalJson(parseIsolatedJsonScorerResponse(settlement.response_text, original.expected))
  ) {
    throw new TypeError("SCORER_SETTLEMENT_SOURCE_MISMATCH")
  }
  assertResponseBytesMatchReceipt(
    CapturedStream.ofExactText(settlement.response_text),
    original.scorer_receipt,
  )
  const { authentication_tag: tag, ...signed } = settlement
  if (!canonicalContentAuthenticationMatches(AUTHENTICATION_DOMAIN, signed, key, tag)) {
    throw new TypeError("SCORER_SETTLEMENT_AUTHENTICATION_FAILED")
  }
  return settlement
}

function settlementDigest(value: BaseSettlement): string {
  return calculateLengthPrefixedSha256([
    CONTENT_DOMAIN,
    canonicalJson(SettlementDigestInputSchema.parse(value)),
  ])
}
