import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { TaskWorldVerdictIntegritySchema } from "./task-world-acceptance.js"
import {
  TaskWorldAttemptAcceptanceIdSchema,
  TaskWorldAttemptEvaluationReasonSchema,
} from "./task-world-attempt-evaluation.js"
import {
  TaskWorldAttemptBindingCheckSchema,
  TaskWorldAttemptCleanupSchema,
  TaskWorldAttemptDeltaSchema,
  TaskWorldAttemptLedgerSchema,
  TaskWorldPiAttemptIdSchema,
  TaskWorldPiProviderKindSchema,
} from "./task-world-execution.js"
import { TaskWorldDeclaredReportedCostSchema } from "./task-world-execution-v2.js"
import { TaskWorldLiveAttemptSchema } from "./task-world-live-attempt.js"
import { TaskWorldTaskViewSchema, verifyTaskWorldTaskView } from "./task-world-task.js"

const Digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u)

/**
 * Why a gateway exchange trace is partial, withheld or unavailable. `response_missing`: a live
 * (v6) exchange holds no bytes for a side; its ledger, not this trace, says whether provider
 * contact is unknown. `ledger_unavailable`: a live exchange could not be checked against its ledger.
 */
export const TaskWorldGatewayExchangeReasonSchema = z.enum([
  "credential_detected",
  "exchange_budget_exceeded",
  "request_commit_failed",
  "response_commit_failed",
  "response_unavailable_after_recovery",
  "response_missing",
  "request_not_forwarded",
  "gateway_not_started",
  "exchange_missing",
  "exchange_unreadable",
  "exchange_conflict",
  "collector_rejected",
  "ledger_unavailable",
])

/**
 * What the attempt journal keeps of the candidate's output, as the store's one reader judges it
 * against the receipt: `recorded`, `withheld` (a credential was detected or the scan could not
 * complete, so only digests are kept), `not_recorded` (the receipt vouches for output a journal from before this record kept no
 * copy of), `not_available` (no output is vouched for or kept, also while an attempt still runs
 * before its record), `not_vouched` (a record no receipt vouches for, also between the record and
 * the receipt of a running attempt) or `invalid` (the record or its journal fails verification).
 */
export const TaskWorldCandidateOutputStateSchema = z.enum([
  "recorded",
  "withheld",
  "not_recorded",
  "not_available",
  "not_vouched",
  "invalid",
])

/**
 * The public face of one raw trace: its state, byte size and digest, never its bytes. `size_bytes`
 * counts the raw bytes kept and `sha256` is the content digest of the private record that keeps
 * them; a state that keeps no record names neither, and a withheld trace only the digest. That
 * digest covers values the result does not show, such as the arrival index and its times, so it
 * confirms no guess; an unsalted stream digest such as the receipt's `stdout_digest` would let a
 * reader test a guessed output, or a guessed secret in it, and must not take its place.
 */
const traceSlot = <S extends z.ZodEnum>(state: S) =>
  z
    .object({
      state,
      size_bytes: z.number().int().min(0).nullable(),
      sha256: Digest.nullable(),
    })
    .strict()
    .readonly()

const GatewayExchangeSlot = z
  .object({
    state: z.enum(["recorded", "partial", "withheld", "unavailable", "not_recorded", "invalid"]),
    size_bytes: z.number().int().min(0).nullable(),
    sha256: Digest.nullable(),
    /** Omitted for profile v1, which has no exchange record. */
    reason_code: TaskWorldGatewayExchangeReasonSchema.nullable().optional(),
  })
  .strict()
  .readonly()

const TaskResultObject = z
  .object({
    schema: z.literal("goppi.task_world_task_result.v1"),
    /** The view of the same read: byte for byte what `goppi task show` prints for that state. */
    view: TaskWorldTaskViewSchema,
    /** The policy attempt's evidence the view does not carry, from the same classification. */
    attempt: z
      .object({
        attempt_id: TaskWorldPiAttemptIdSchema.nullable(),
        evaluation_attempt_id: TaskWorldAttemptAcceptanceIdSchema.nullable(),
        provider: TaskWorldPiProviderKindSchema.nullable(),
        exit_code: z.number().int().nullable(),
        cleanup: TaskWorldAttemptCleanupSchema,
        binding_check: TaskWorldAttemptBindingCheckSchema.nullable(),
        delta: TaskWorldAttemptDeltaSchema,
        ledger: TaskWorldAttemptLedgerSchema,
        attribution: z.literal("unattributed"),
        /** Why no seal is possible, how the acceptance run ended, or that records are unverifiable. */
        reason_code: TaskWorldAttemptEvaluationReasonSchema.nullable(),
        /**
         * A live policy attempt's separately sealed outcome dimensions; absent for a fixture
         * attempt or none. Metadata only: no key, prompt or provider bytes. An additive optional
         * field of v1 (CHANGELOG, Unreleased): a fixture result's bytes are unchanged.
         */
        live: TaskWorldLiveAttemptSchema.optional(),
        /**
         * For a stored live policy whose attempt's records verify: the reported cost that policy
         * declares, which no live attempt measures, in the shape the policy command prints it. A
         * grant's own declaration is not here. An additive optional field of v1 (CHANGELOG,
         * Unreleased): a result without a live policy keeps its bytes.
         */
        declared_reported_cost: TaskWorldDeclaredReportedCostSchema.optional(),
      })
      .strict()
      .readonly(),
    attempt_trace: z
      .object({
        candidate_output: traceSlot(TaskWorldCandidateOutputStateSchema),
        gateway_exchange: GatewayExchangeSlot,
      })
      .strict()
      .readonly(),
    /** A4: no sealed, checkable world prediction is bound to a task in this build. */
    world_prediction: z.literal("not_bound"),
    /** What no verdict here establishes, whatever it is. */
    limits: z
      .object({
        acceptance_authority: z.literal("local_controls_unverified"),
        merge_authorized: z.literal(false),
        verdict_integrity: TaskWorldVerdictIntegritySchema,
        producer_authenticity: z.literal("project_local_not_established"),
      })
      .strict()
      .readonly(),
    content_digest: Digest,
  })
  .strict()
/**
 * One task's evidence and verdict as one read sees them: the task view, the single attempt's
 * recorded evidence, its patch seal and sealed acceptance run with their reason code, the world
 * prediction judgment and the limits every verdict keeps. It holds no test source or output,
 * review reason, grant or evaluator path; the attempt's delta paths are the candidate's choice.
 */
export const TaskWorldTaskResultSchema = TaskResultObject.readonly()
export type TaskWorldTaskResult = z.infer<typeof TaskWorldTaskResultSchema>

export function sealTaskWorldTaskResult(input: unknown): TaskWorldTaskResult {
  return verifyTaskWorldTaskResult(seal(TaskResultObject, "goppi:task-world-task-result:v1", input))
}

/**
 * Checks the digest, the embedded view's own digest and gate rules, and the attempt fields that
 * view admits: only a sealed patch names its acceptance attempt, and only an unprepared or
 * unverifiable gate lacks the policy attempt's ID. A declared reported cost belongs to a live
 * outcome (so never a fixture attempt) at a prepared gate whose records verify. Only a recorded
 * trace names its size, and only a recorded or withheld one the digest of the record that keeps it.
 */
export function verifyTaskWorldTaskResult(input: unknown): TaskWorldTaskResult {
  const result = verify(TaskResultObject, "goppi:task-world-task-result:v1", input)
  const view = verifyTaskWorldTaskView(result.view)
  const { attempt } = result
  const gate = view.execution_gate
  if (
    (view.patch_receipt === "sealed") !== (attempt.evaluation_attempt_id !== null) ||
    (gate === "not_prepared"
      ? attempt.attempt_id !== null
      : gate !== "execution_evidence_invalid" && attempt.attempt_id === null) ||
    // A live outcome belongs to a live attempt, never a fixture one.
    (attempt.live !== undefined && attempt.provider === "fixture") ||
    // A declared reported cost belongs to a live outcome, which the rule above keeps off a fixture
    // attempt, at a prepared gate whose records verify.
    (attempt.declared_reported_cost !== undefined &&
      (attempt.live === undefined ||
        gate === "not_prepared" ||
        gate === "execution_evidence_invalid")) ||
    (result.attempt_trace.candidate_output.size_bytes !== null) !==
      (result.attempt_trace.candidate_output.state === "recorded") ||
    (result.attempt_trace.candidate_output.sha256 !== null) !==
      (result.attempt_trace.candidate_output.state === "recorded" ||
        result.attempt_trace.candidate_output.state === "withheld") ||
    !validGatewayExchangeSlot(result.attempt_trace.gateway_exchange)
  )
    throw new TypeError("TASK_WORLD_TASK_RESULT_INVALID")
  return result
}

function validGatewayExchangeSlot(slot: z.infer<typeof GatewayExchangeSlot>): boolean {
  const hasBytes = slot.state === "recorded" || slot.state === "partial"
  const hasDigest = hasBytes || slot.state === "withheld"
  if ((slot.size_bytes !== null) !== hasBytes || (slot.sha256 !== null) !== hasDigest) return false
  if (slot.state === "recorded") return slot.reason_code === null
  if (slot.state === "invalid") return slot.reason_code === null
  if (slot.state === "partial" || slot.state === "withheld")
    return (
      [
        "credential_detected",
        "exchange_budget_exceeded",
        "request_commit_failed",
        "response_commit_failed",
        "response_unavailable_after_recovery",
        "response_missing",
        "request_not_forwarded",
      ].includes(slot.reason_code ?? "") &&
      (slot.state === "withheld" || slot.reason_code !== "credential_detected")
    )
  if (slot.state === "unavailable")
    return [
      "exchange_missing",
      "exchange_unreadable",
      "exchange_conflict",
      "collector_rejected",
      "ledger_unavailable",
    ].includes(slot.reason_code ?? "")
  return (
    slot.reason_code === undefined ||
    slot.reason_code === null ||
    [
      "gateway_not_started",
      "request_commit_failed",
      "exchange_budget_exceeded",
      "response_missing",
    ].includes(slot.reason_code)
  )
}

function seal<T extends z.ZodObject<z.ZodRawShape>>(
  schema: T,
  domain: string,
  input: unknown,
): z.infer<T> {
  const payload = schema.omit({ content_digest: true }).parse(input)
  return verify(schema, domain, {
    ...payload,
    content_digest: calculateLengthPrefixedSha256([domain, canonicalJson(payload)]),
  })
}

function verify<T extends z.ZodObject<z.ZodRawShape>>(
  schema: T,
  domain: string,
  input: unknown,
): z.infer<T> {
  const value = schema.parse(input)
  const { content_digest: actual, ...payload } = value
  if (actual !== calculateLengthPrefixedSha256([domain, canonicalJson(payload)]))
    throw new TypeError("TASK_WORLD_TASK_RESULT_DIGEST_INVALID")
  return value
}
