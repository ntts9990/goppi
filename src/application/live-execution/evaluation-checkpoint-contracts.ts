import { z } from "zod"
import { getTraceIdentities } from "../../binding/identity.js"
import { RunnerAnswerDetailSchema } from "../../binding/outcome-detail.js"
import { calculateTraceDigest } from "../../binding/trace-digest.js"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import { DigestSchema } from "../../contracts/common.js"
import { DevelopmentStageSchema } from "../../contracts/stage.js"
import { EvalTraceSchema } from "../../contracts/trace.js"
import { calculateRepeatRunId } from "../../measurement/repeat-evidence.js"
import {
  canonicalContentAuthenticationMatches,
  createCanonicalAuthenticatedRecord,
} from "../../project/authenticated-content.js"
import { isOutputRejection } from "../../runner/agent-runner.js"
import { isDockerTerminalReason } from "../../runtime/docker-contracts.js"
import { ObservedUsageSchema, UnreportedAttemptCostSchema } from "./attempt-accounting-contracts.js"
import {
  isProviderErrorAttributes,
  LEGACY_TRANSPORT_ERROR_ATTRIBUTE,
  OUTPUT_REJECTION_ATTRIBUTES,
  PROVIDER_ERROR_ATTRIBUTES,
} from "./observation.js"

export const EvaluationAttemptIdSchema = z.string().regex(/^[a-f0-9]{64}$/u)
const CONTENT_DOMAIN = "goppi:isolated-json-prepared-case:v1"
const AUTHENTICATION_DOMAIN = "goppi:isolated-json-prepared-auth:v1\0"
export const EvaluationUnitIdentityShape = {
  run_id: DigestSchema,
  stage: DevelopmentStageSchema,
  stage_input_digest: DigestSchema,
  repeat_count: z.number().int().min(1).max(100),
  repeat_index: z.number().int().nonnegative().max(99),
  evidence_run_id: DigestSchema,
  arm: z.enum(["baseline", "candidate"]),
  case_id: z
    .string()
    .min(1)
    .refine((value) => value.isWellFormed()),
} as const

export const EvaluationUnitIdentitySchema = z
  .object(EvaluationUnitIdentityShape)
  .strict()
  .readonly()
export type EvaluationUnitIdentity = z.infer<typeof EvaluationUnitIdentitySchema>
export const EvaluationUnitIdentityProjectionSchema = EvaluationUnitIdentitySchema.unwrap().strip()
export const ValidatedEvaluationUnitIdentitySchema = EvaluationUnitIdentitySchema.superRefine(
  validateEvaluationUnitIdentity,
)

export function sameEvaluationUnitIdentity(
  left: EvaluationUnitIdentity,
  right: EvaluationUnitIdentity,
): boolean {
  return (
    canonicalJson(EvaluationUnitIdentityProjectionSchema.parse(left)) ===
    canonicalJson(EvaluationUnitIdentityProjectionSchema.parse(right))
  )
}

export function validateEvaluationUnitIdentity(
  value: EvaluationUnitIdentity,
  context: z.RefinementCtx,
): void {
  const expectedEvidenceRunId =
    value.repeat_count === 1
      ? value.run_id
      : calculateRepeatRunId({
          runId: value.run_id,
          stage: value.stage,
          stageInputDigest: value.stage_input_digest,
          repeatIndex: value.repeat_index,
        })
  if (value.repeat_index >= value.repeat_count || value.evidence_run_id !== expectedEvidenceRunId) {
    context.addIssue({
      code: "custom",
      path: ["evidence_run_id"],
      message: "repeat identity mismatch",
    })
  }
}

const PreparedCasePayloadShape = {
  ...EvaluationUnitIdentityShape,
  schema: z.literal("goppi.isolated_json_prepared_case.v1"),
  evalset_digest: DigestSchema,
  candidate_call_digest: DigestSchema,
  verifier_digest: DigestSchema,
  runner_attempt_id: EvaluationAttemptIdSchema,
  runner_request_digest: DigestSchema,
  runner_receipt_digest: DigestSchema,
  trace: EvalTraceSchema,
  trace_digest: DigestSchema,
  origin: z.enum(["pi_lifecycle", "receipt_derived"]),
  disposition: z.enum([
    "completed",
    "infra",
    "agent_timeout",
    "agent_budget",
    "agent_transport",
    "agent_answer",
  ]),
  answer: z.string().optional(),
  detail: RunnerAnswerDetailSchema.optional(),
  usage: ObservedUsageSchema.optional(),
  /** Instead of `usage`; a checkpoint written before a provider could leave it out has none. */
  unknown_cost: UnreportedAttemptCostSchema.optional(),
} as const

const BasePreparedCasePayloadSchema = z.object(PreparedCasePayloadShape).strict().readonly()
const PreparedCaseDigestInputSchema = z.object(PreparedCasePayloadShape).strip().readonly()
type BasePreparedCasePayload = z.infer<typeof BasePreparedCasePayloadSchema>

function validatePreparedCase(value: BasePreparedCasePayload, context: z.RefinementCtx): void {
  for (const field of ["answer", "detail", "usage", "unknown_cost"] as const) {
    if (Object.hasOwn(value, field) && value[field] === undefined) {
      context.addIssue({
        code: "custom",
        path: [field],
        message: "optional checkpoint fields must be omitted rather than undefined",
      })
    }
  }
  validateEvaluationUnitIdentity(value, context)
  if (value.trace_digest !== calculateTraceDigest(value.trace)) {
    context.addIssue({ code: "custom", path: ["trace_digest"], message: "trace digest mismatch" })
  }
  const identities = getTraceIdentities(value.trace)
  const traceIdentity = identities.get(value.case_id)
  if (
    identities.size !== 1 ||
    traceIdentity?.run_id !== value.evidence_run_id ||
    traceIdentity.split !== value.stage ||
    traceIdentity.variant_id !== value.arm
  ) {
    context.addIssue({ code: "custom", path: ["trace"], message: "trace identity mismatch" })
  }
  if (value.origin === "receipt_derived") {
    validateReceiptDerivedTrace(value, context)
  } else if (
    value.trace.resourceSpans.some((resource) =>
      resource.scopeSpans.some((scope) =>
        scope.spans.some((span) =>
          span.attributes.some((attribute) => attribute.key.startsWith("goppi.observation.")),
        ),
      ),
    )
  ) {
    context.addIssue({
      code: "custom",
      path: ["trace"],
      message: "Pi trace contains Docker observation fields",
    })
  }
  if (
    (value.disposition === "completed") !== (value.answer !== undefined) ||
    (value.disposition === "agent_answer") !== (value.detail !== undefined) ||
    (value.answer !== undefined &&
      (!value.answer.isWellFormed() || Buffer.byteLength(value.answer, "utf8") > 1_048_576)) ||
    (value.origin === "pi_lifecycle" &&
      (value.usage === undefined) === (value.unknown_cost === undefined)) ||
    (value.origin === "receipt_derived" &&
      (value.usage !== undefined || value.unknown_cost !== undefined))
  ) {
    context.addIssue({ code: "custom", message: "prepared runner disposition is incoherent" })
  }
  if (
    value.origin === "pi_lifecycle" &&
    value.disposition !== "completed" &&
    value.disposition !== "agent_budget"
  ) {
    context.addIssue({
      code: "custom",
      path: ["disposition"],
      message: "Pi lifecycle cannot produce this terminal disposition",
    })
  }
}

function validateReceiptDerivedTrace(
  value: BasePreparedCasePayload,
  context: z.RefinementCtx,
): void {
  const spans = value.trace.resourceSpans.flatMap((resource) =>
    resource.scopeSpans.flatMap((scope) => scope.spans),
  )
  const span = spans[0]
  const resource = value.trace.resourceSpans[0]
  const resourceKeysMatch = sameAttributeKeys(resource?.resource.attributes ?? [], [
    "eval.case_id",
    "eval.run_id",
    "eval.agent.version",
    "eval.agent.manifest",
    "eval.config_hash",
    "eval.split",
    "eval.variant_id",
  ])
  const attribute = (name: string): string | undefined => {
    const matches = span?.attributes.filter((item) => item.key === name) ?? []
    const found = matches[0]?.value
    return matches.length === 1 && found !== undefined && "stringValue" in found
      ? found.stringValue
      : undefined
  }
  // An `infra` span may say why the reader refused the stream; its line and reason come together.
  const rejectionReason =
    value.disposition === "infra" ? attribute(OUTPUT_REJECTION_ATTRIBUTES.reason) : undefined
  const rejectionField = attribute(OUTPUT_REJECTION_ATTRIBUTES.field)
  const rejectionLine = attribute(OUTPUT_REJECTION_ATTRIBUTES.line)
  const rejectionValid =
    rejectionReason === undefined ||
    (rejectionLine !== undefined &&
      /^(?:0|[1-9][0-9]*)$/u.test(rejectionLine) &&
      isOutputRejection({
        reason: rejectionReason,
        line: Number(rejectionLine),
        ...(rejectionField === undefined ? {} : { field: rejectionField }),
      }))
  const providerErrorKind = attribute(PROVIDER_ERROR_ATTRIBUTES.kind)
  const expectedKeys = [
    "openinference.span.kind",
    "eval.step.id",
    "goppi.observation.kind",
    "goppi.observation.evidence_class",
    "goppi.observation.request_digest",
    "goppi.observation.receipt_digest",
    "goppi.observation.termination_reason",
    ...(value.disposition === "completed" ? [] : ["goppi.observation.disposition"]),
    ...(value.disposition === "agent_answer" ? ["goppi.observation.answer_detail"] : []),
    ...(attribute("goppi.observation.process_cause") === undefined
      ? []
      : ["goppi.observation.process_cause"]),
    ...(value.disposition === "agent_transport"
      ? [
          ...(providerErrorKind === undefined
            ? [LEGACY_TRANSPORT_ERROR_ATTRIBUTE]
            : Object.values(PROVIDER_ERROR_ATTRIBUTES)),
          "goppi.observation.completed_assistant_messages",
        ]
      : []),
    ...(rejectionReason === undefined
      ? []
      : [
          OUTPUT_REJECTION_ATTRIBUTES.reason,
          OUTPUT_REJECTION_ATTRIBUTES.line,
          ...(rejectionField === undefined ? [] : [OUTPUT_REJECTION_ATTRIBUTES.field]),
        ]),
  ]
  const keysMatch = sameAttributeKeys(span?.attributes ?? [], expectedKeys)
  const expectedKind = value.disposition === "completed" ? "synthetic_conformance" : "failure"
  const termination = attribute("goppi.observation.termination_reason")
  const processCause = attribute("goppi.observation.process_cause")
  const terminationMatches =
    value.disposition === "agent_timeout"
      ? termination === "timeout"
      : value.disposition === "agent_budget"
        ? termination === "output_limit" ||
          termination === "aborted" ||
          // Docker's OOM report only with the cause a fixed runner's marker established.
          (termination === "oom" && processCause === "candidate_code_oom")
        : value.disposition === "completed" ||
            value.disposition === "agent_transport" ||
            value.disposition === "agent_answer"
          ? termination === "completed"
          : termination !== undefined && isDockerTerminalReason(termination)
  if (
    spans.length !== 1 ||
    !resourceKeysMatch ||
    !keysMatch ||
    !rejectionValid ||
    span?.spanId !== value.runner_attempt_id ||
    attribute("openinference.span.kind") !== "CHAIN" ||
    attribute("eval.step.id") !== "docker_process_observation" ||
    attribute("goppi.observation.kind") !== expectedKind ||
    attribute("goppi.observation.evidence_class") !== "trusted_local_operator_observation" ||
    attribute("goppi.observation.request_digest") !== value.runner_request_digest ||
    attribute("goppi.observation.receipt_digest") !== value.runner_receipt_digest ||
    !terminationMatches ||
    (processCause !== undefined &&
      (value.disposition !== "agent_budget" ||
        termination !== "oom" ||
        processCause !== "candidate_code_oom")) ||
    (value.disposition !== "completed" &&
      attribute("goppi.observation.disposition") !== value.disposition) ||
    (value.disposition === "agent_answer" &&
      attribute("goppi.observation.answer_detail") !== value.detail) ||
    (value.disposition === "agent_transport" &&
      (!(providerErrorKind === undefined
        ? attribute(LEGACY_TRANSPORT_ERROR_ATTRIBUTE)
        : isProviderErrorAttributes(
            providerErrorKind,
            attribute(PROVIDER_ERROR_ATTRIBUTES.statusCode),
          )) ||
        attribute("goppi.observation.completed_assistant_messages") !== "0"))
  ) {
    context.addIssue({ code: "custom", path: ["trace"], message: "runner observation mismatch" })
  }
}

function sameAttributeKeys(
  attributes: readonly Readonly<{ key: string }>[],
  expected: readonly string[],
): boolean {
  const actual = attributes.map((attribute) => attribute.key).sort()
  const sortedExpected = [...expected].sort()
  return (
    actual.length === sortedExpected.length &&
    actual.every((key, index) => key === sortedExpected[index])
  )
}

export const PreparedCasePayloadSchema =
  BasePreparedCasePayloadSchema.superRefine(validatePreparedCase)

export type PreparedCasePayload = z.infer<typeof PreparedCasePayloadSchema>

export const PreparedCaseCheckpointSchema = z
  .object({
    ...PreparedCasePayloadShape,
    content_digest: DigestSchema,
    authentication_tag: DigestSchema,
  })
  .strict()
  .readonly()
  .superRefine((checkpoint, context) => {
    validatePreparedCase(checkpoint, context)
    if (checkpoint.content_digest !== preparedDigest(checkpoint)) {
      context.addIssue({
        code: "custom",
        path: ["content_digest"],
        message: "content digest mismatch",
      })
    }
  })

export type PreparedCaseCheckpoint = z.infer<typeof PreparedCaseCheckpointSchema>

export function sealPreparedCase(
  input: PreparedCasePayload,
  key: Uint8Array,
): PreparedCaseCheckpoint {
  assertEvaluationCheckpointKey(key)
  const payload = PreparedCasePayloadSchema.parse(input)
  return PreparedCaseCheckpointSchema.parse(
    createCanonicalAuthenticatedRecord(CONTENT_DOMAIN, AUTHENTICATION_DOMAIN, payload, key),
  )
}

export function verifyPreparedCase(input: unknown, key: Uint8Array): PreparedCaseCheckpoint {
  assertEvaluationCheckpointKey(key)
  const checkpoint = PreparedCaseCheckpointSchema.parse(input)
  const { authentication_tag: tag, ...signed } = checkpoint
  if (!canonicalContentAuthenticationMatches(AUTHENTICATION_DOMAIN, signed, key, tag)) {
    throw new TypeError("PREPARED_CASE_AUTHENTICATION_FAILED")
  }
  return checkpoint
}

function preparedDigest(value: PreparedCasePayload | PreparedCaseCheckpoint): string {
  const payload = PreparedCaseDigestInputSchema.parse(value)
  return calculateLengthPrefixedSha256([CONTENT_DOMAIN, canonicalJson(payload)])
}

export function assertEvaluationCheckpointKey(key: Uint8Array): void {
  if (!(key instanceof Uint8Array) || key.byteLength !== 32) {
    throw new TypeError("PREPARED_CASE_KEY_INVALID")
  }
}
