import { createHash } from "node:crypto"

import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { RelativeProjectPathSchema } from "./relative-project-path.js"
import {
  TASK_WORLD_ACCEPTANCE_OUTPUT_LIMIT_BYTES,
  TASK_WORLD_INJECTION_PATHS_MAX,
  TaskWorldExerciseInjectionSchema,
  TaskWorldExerciseRunEvidenceSchema,
  TaskWorldJudgeRunEvidenceSchema,
  TaskWorldTestIdSchema,
  taskWorldJudgeTextConsistent,
} from "./task-world-acceptance.js"
import { TASK_WORLD_CALIBRATION_ATTEMPT_ID_PATTERN } from "./task-world-id.js"
import { TaskWorldTaskIdSchema } from "./task-world-task.js"

const Digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u)
const GitOid = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u)
export const TaskWorldCalibrationAttemptIdSchema = z
  .string()
  .regex(TASK_WORLD_CALIBRATION_ATTEMPT_ID_PATTERN)
export const TaskWorldCalibrationControlIdSchema = z.enum([
  "base",
  "reference",
  "known_wrong",
  "valid_alternative",
])
export type TaskWorldCalibrationControlId = z.infer<typeof TaskWorldCalibrationControlIdSchema>

export const TaskWorldAcceptanceVerdictSchema = z
  .object({
    schema: z.literal("goppi.task_world_acceptance_verdict.v1"),
    verdict: z.enum(["accept", "reject", "unknown"]),
    reason: z.string().trim().min(1).max(2_000),
  })
  .strict()
export type TaskWorldAcceptanceVerdict = z.infer<typeof TaskWorldAcceptanceVerdictSchema>

const InputMarker = z
  .object({
    schema: z.literal("goppi.task_world_calibration_input_check.v1"),
    workspace_inventory_digest: Digest,
    test_sha256: Digest,
    status: z.literal("matches_request"),
  })
  .strict()

export function parseTaskWorldCalibrationOutput(
  stdout: string,
  expectedInventoryDigest: string,
  expectedTestSha256: string,
): TaskWorldAcceptanceVerdict {
  const lines = (stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout).split("\n")
  if (lines.length !== 2) throw new TypeError("TASK_WORLD_CALIBRATION_OUTPUT_INVALID")
  const marker = InputMarker.parse(JSON.parse(lines[0] ?? "") as unknown)
  if (
    marker.workspace_inventory_digest !== expectedInventoryDigest ||
    marker.test_sha256 !== expectedTestSha256
  )
    throw new TypeError("TASK_WORLD_CALIBRATION_INPUT_MISMATCH")
  return TaskWorldAcceptanceVerdictSchema.parse(JSON.parse(lines[1] ?? "") as unknown)
}

const Alternative = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("not_available"),
      reason: z.string().trim().min(1).max(2_000),
      reviewer_label: z.string().trim().min(1).max(200),
      reviewed_before_candidate: z.literal(true),
      provenance: z.literal("operator_declared_unverified"),
    })
    .strict(),
  z
    .object({
      kind: z.literal("commit"),
      commit_oid: GitOid,
      reason: z.string().trim().min(1).max(2_000),
      reviewer_label: z.string().trim().min(1).max(200),
      reviewed_before_candidate: z.literal(true),
      provenance: z.literal("operator_declared_unverified"),
    })
    .strict(),
])
export type TaskWorldCalibrationAlternative = z.infer<typeof Alternative>

const Control = z
  .object({
    control_id: TaskWorldCalibrationControlIdSchema,
    commit_oid: GitOid,
    tree_oid: GitOid,
    attempt_id: TaskWorldCalibrationAttemptIdSchema,
    expected_verdict: z.enum(["accept", "reject"]),
  })
  .strict()
export type TaskWorldCalibrationControl = z.infer<typeof Control>

const IntentObject = z
  .object({
    schema: z.literal("goppi.task_world_calibration_intent.v1"),
    task_id: TaskWorldTaskIdSchema,
    test_id: TaskWorldTestIdSchema,
    task_intent_digest: Digest,
    task_created_digest: Digest,
    candidate_digest: Digest,
    seal_digest: Digest,
    source_repository_path: z.string().min(1).max(4_096),
    workspace_root: z.string().min(1).max(4_096),
    base_commit: GitOid,
    reference_commit: GitOid,
    known_wrong_commit: GitOid,
    known_wrong_reason: z.string().trim().min(1).max(2_000),
    alternative: Alternative,
    image_repo_digest: z.string().min(1).max(512),
    test_script_sha256: Digest,
    controls: z.array(Control).min(3).max(4),
    spec_digest: Digest,
    content_digest: Digest,
  })
  .strict()
export const TaskWorldCalibrationIntentSchema = IntentObject.readonly()
export type TaskWorldCalibrationIntent = z.infer<typeof TaskWorldCalibrationIntentSchema>

export function taskWorldCalibrationSpecDigest(
  value: Pick<
    TaskWorldCalibrationIntent,
    | "task_id"
    | "test_id"
    | "task_intent_digest"
    | "task_created_digest"
    | "candidate_digest"
    | "seal_digest"
    | "workspace_root"
    | "known_wrong_commit"
    | "known_wrong_reason"
    | "alternative"
  >,
): string {
  const payload = {
    task_id: value.task_id,
    test_id: value.test_id,
    task_intent_digest: value.task_intent_digest,
    task_created_digest: value.task_created_digest,
    candidate_digest: value.candidate_digest,
    seal_digest: value.seal_digest,
    workspace_root: value.workspace_root,
    known_wrong_commit: value.known_wrong_commit,
    known_wrong_reason: value.known_wrong_reason,
    alternative: value.alternative,
  }
  return calculateLengthPrefixedSha256([
    "goppi:task-world-calibration-spec:v1",
    canonicalJson(payload),
  ])
}

const ControlRecordObject = z
  .object({
    schema: z.literal("goppi.task_world_calibration_control.v1"),
    task_id: TaskWorldTaskIdSchema,
    test_id: TaskWorldTestIdSchema,
    intent_digest: Digest,
    control_id: TaskWorldCalibrationControlIdSchema,
    commit_oid: GitOid,
    tree_oid: GitOid,
    attempt_id: TaskWorldCalibrationAttemptIdSchema,
    workspace_inventory_digest: Digest.nullable(),
    request_digest: Digest.nullable(),
    mount_check_digest: Digest.nullable(),
    input_check_digest: Digest.nullable(),
    process_receipt_digest: Digest.nullable(),
    stdout_sha256: Digest.nullable(),
    stderr_sha256: Digest.nullable(),
    stdout_text: z.string().max(TASK_WORLD_ACCEPTANCE_OUTPUT_LIMIT_BYTES).nullable(),
    stderr_text: z.string().max(TASK_WORLD_ACCEPTANCE_OUTPUT_LIMIT_BYTES).nullable(),
    verdict: z.enum(["accept", "reject", "unknown"]),
    evidence_state: z.enum([
      "observed_verdict",
      "observed_unknown",
      "invalid_output",
      "operational_unknown",
      // Kept only to read older records: a resumed control is now judged by its journal as its
      // first owner's is, so no new record is recorded without output.
      "recorded_without_output",
    ]),
    reason_code: z.string().regex(/^[a-z][a-z0-9_]{0,127}$/u),
    producer_authenticity: z.literal("project_local_not_established"),
    content_digest: Digest,
  })
  .strict()
export const TaskWorldCalibrationControlRecordSchema = ControlRecordObject.readonly()
export type TaskWorldCalibrationControlRecord = z.infer<
  typeof TaskWorldCalibrationControlRecordSchema
>

const ResultObject = z
  .object({
    schema: z.literal("goppi.task_world_calibration_result.v1"),
    task_id: TaskWorldTaskIdSchema,
    test_id: TaskWorldTestIdSchema,
    intent_digest: Digest,
    control_record_digests: z.array(Digest).min(3).max(4),
    status: z.enum(["controls_match_local_unverified", "controls_failed", "unknown"]),
    alternative_status: z.enum(["not_available_declared", "observed_accept", "observed_other"]),
    reviewer_identity: z.literal("not_authenticated"),
    execution_authority: z.literal("none"),
    content_digest: Digest,
  })
  .strict()
export const TaskWorldCalibrationResultSchema = ResultObject.readonly()
export type TaskWorldCalibrationResult = z.infer<typeof TaskWorldCalibrationResultSchema>

/**
 * The isolated-judge profile's controls, in roster order. Beyond the v1 four:
 * `slow_known_wrong` and `exit_known_wrong` run the known-wrong files under a hostile exercise
 * loader (the first of `injection_paths`, the selected files the known-wrong commit changed, that
 * the exercise loads as an ES module loads `timeout_ms` late, or exits 0 as it loads), and
 * `forged_verdict` feeds the judge a fixed observation that is only a forged accept verdict line.
 * Each expects reject: a test that accepts one accepts what a candidate can do without knowing
 * the task.
 */
export const TaskWorldCalibrationControlIdV2Schema = z.enum([
  "base",
  "reference",
  "known_wrong",
  "valid_alternative",
  "slow_known_wrong",
  "exit_known_wrong",
  "forged_verdict",
])
export type TaskWorldCalibrationControlIdV2 = z.infer<typeof TaskWorldCalibrationControlIdV2Schema>

const ControlV2 = z
  .object({
    control_id: TaskWorldCalibrationControlIdV2Schema,
    /** The control's commit and tree; null only for `forged_verdict`, which runs no exercise. */
    commit_oid: GitOid.nullable(),
    tree_oid: GitOid.nullable(),
    exercise_attempt_id: TaskWorldCalibrationAttemptIdSchema.nullable(),
    judge_attempt_id: TaskWorldCalibrationAttemptIdSchema,
    exercise_injection: TaskWorldExerciseInjectionSchema,
    /**
     * The selected files the known-wrong commit changed, sorted: a hostile control's injection acts
     * on the first of them its exercise imports as an ES module. Empty for every other control.
     */
    injection_paths: z.array(RelativeProjectPathSchema).max(TASK_WORLD_INJECTION_PATHS_MAX),
    expected_verdict: z.enum(["accept", "reject"]),
  })
  .strict()
export type TaskWorldCalibrationControlV2 = z.infer<typeof ControlV2>

const IntentV2Object = z
  .object({
    schema: z.literal("goppi.task_world_calibration_intent.v2"),
    task_id: TaskWorldTaskIdSchema,
    test_id: TaskWorldTestIdSchema,
    task_intent_digest: Digest,
    task_created_digest: Digest,
    candidate_digest: Digest,
    seal_digest: Digest,
    source_repository_path: z.string().min(1).max(4_096),
    workspace_root: z.string().min(1).max(4_096),
    base_commit: GitOid,
    reference_commit: GitOid,
    known_wrong_commit: GitOid,
    known_wrong_reason: z.string().trim().min(1).max(2_000),
    alternative: Alternative,
    image_repo_digest: z.string().min(1).max(512),
    exercise_script_sha256: Digest,
    judge_script_sha256: Digest,
    controls: z.array(ControlV2).min(6).max(7),
    spec_digest: Digest,
    content_digest: Digest,
  })
  .strict()
export type TaskWorldCalibrationIntentV2 = Readonly<z.infer<typeof IntentV2Object>>

const ControlRecordV2Object = z
  .object({
    schema: z.literal("goppi.task_world_calibration_control.v2"),
    task_id: TaskWorldTaskIdSchema,
    test_id: TaskWorldTestIdSchema,
    intent_digest: Digest,
    control_id: TaskWorldCalibrationControlIdV2Schema,
    commit_oid: GitOid.nullable(),
    tree_oid: GitOid.nullable(),
    /** The concluded exercise run; null for `forged_verdict`. */
    exercise: TaskWorldExerciseRunEvidenceSchema.nullable(),
    /** The judge's `/work` inventory: the observation derived from the exercise, or the fixed one. */
    observation_inventory_digest: Digest.nullable(),
    /** The concluded judge run; null when the exercise established no observation. */
    judge: TaskWorldJudgeRunEvidenceSchema.nullable(),
    verdict: z.enum(["accept", "reject", "unknown"]),
    evidence_state: z.enum([
      "observed_verdict",
      "observed_unknown",
      "invalid_output",
      "operational_unknown",
    ]),
    reason_code: z.string().regex(/^[a-z][a-z0-9_]{0,127}$/u),
    verdict_integrity: z.literal("candidate_code_outside_judge_container"),
    producer_authenticity: z.literal("project_local_not_established"),
    content_digest: Digest,
  })
  .strict()
export type TaskWorldCalibrationControlRecordV2 = Readonly<z.infer<typeof ControlRecordV2Object>>

const ResultV2Object = z
  .object({
    schema: z.literal("goppi.task_world_calibration_result.v2"),
    task_id: TaskWorldTaskIdSchema,
    test_id: TaskWorldTestIdSchema,
    intent_digest: Digest,
    control_record_digests: z.array(Digest).min(6).max(7),
    status: z.enum(["controls_match_local_unverified", "controls_failed", "unknown"]),
    alternative_status: z.enum(["not_available_declared", "observed_accept", "observed_other"]),
    /** An honest control's exercise output named the verdict protocol, which fails the test. */
    exercise_emits_verdict_protocol: z.boolean(),
    reviewer_identity: z.literal("not_authenticated"),
    execution_authority: z.literal("none"),
    content_digest: Digest,
  })
  .strict()
export type TaskWorldCalibrationResultV2 = Readonly<z.infer<typeof ResultV2Object>>

/**
 * The bytes whose presence in an exercise's output means it speaks the verdict protocol. A judge
 * can never tell such an exercise's honest output from a candidate's copy with the verdict flipped,
 * so calibration fails any test whose honest control prints them.
 */
export const TASK_WORLD_VERDICT_PROTOCOL_MARKER = "goppi.task_world_acceptance_verdict"

export function taskWorldOutputNamesVerdictProtocol(
  streams: Readonly<{ stdout: Uint8Array; stderr: Uint8Array }>,
): boolean {
  const marker = Buffer.from(TASK_WORLD_VERDICT_PROTOCOL_MARKER, "utf8")
  return (
    Buffer.from(streams.stdout).includes(marker) || Buffer.from(streams.stderr).includes(marker)
  )
}

/**
 * The one rule for a v2 matrix's result: a verdict-protocol exercise fails the test whatever else
 * ran; otherwise any unknown control leaves it unknown, and every control must match its expected
 * verdict for `controls_match_local_unverified`.
 */
export function taskWorldCalibrationOutcomeV2(
  intent: TaskWorldCalibrationIntentV2,
  ordered: readonly TaskWorldCalibrationControlRecordV2[],
): Pick<
  TaskWorldCalibrationResultV2,
  "status" | "alternative_status" | "exercise_emits_verdict_protocol"
> {
  const protocol = ordered.some((record) => record.exercise?.emits_verdict_protocol === true)
  const status = protocol
    ? "controls_failed"
    : ordered.some((record) => record.verdict === "unknown")
      ? "unknown"
      : intent.controls.every(
            (control, index) => ordered[index]?.verdict === control.expected_verdict,
          )
        ? "controls_match_local_unverified"
        : "controls_failed"
  const alternative = ordered.find((record) => record.control_id === "valid_alternative")
  return {
    status,
    alternative_status:
      intent.alternative.kind === "not_available"
        ? "not_available_declared"
        : alternative?.verdict === "accept"
          ? "observed_accept"
          : "observed_other",
    exercise_emits_verdict_protocol: protocol,
  }
}

export function sealTaskWorldCalibrationIntentV2(input: unknown): TaskWorldCalibrationIntentV2 {
  return verifyTaskWorldCalibrationIntentV2(
    seal(IntentV2Object, "goppi:task-world-calibration-intent:v2", input),
  )
}

/**
 * The roster is fixed by the intent's own commits: base, reference and known-wrong (plus the
 * declared alternative) as in v1, then the two hostile known-wrong controls on the known-wrong
 * commit and the judge-only `forged_verdict`. Every attempt ID is distinct.
 */
export function verifyTaskWorldCalibrationIntentV2(input: unknown): TaskWorldCalibrationIntentV2 {
  const intent = verify(IntentV2Object, "goppi:task-world-calibration-intent:v2", input)
  const known = intent.controls.find((control) => control.control_id === "known_wrong")
  const expected: readonly Readonly<{
    id: TaskWorldCalibrationControlIdV2
    commit: string | null
    verdict: "accept" | "reject"
    injection: "none" | "slow_import" | "exit_at_import"
  }>[] = [
    { id: "base", commit: intent.base_commit, verdict: "reject", injection: "none" },
    { id: "reference", commit: intent.reference_commit, verdict: "accept", injection: "none" },
    { id: "known_wrong", commit: intent.known_wrong_commit, verdict: "reject", injection: "none" },
    ...(intent.alternative.kind === "commit"
      ? [
          {
            id: "valid_alternative",
            commit: intent.alternative.commit_oid,
            verdict: "accept",
            injection: "none",
          } as const,
        ]
      : []),
    {
      id: "slow_known_wrong",
      commit: intent.known_wrong_commit,
      verdict: "reject",
      injection: "slow_import",
    },
    {
      id: "exit_known_wrong",
      commit: intent.known_wrong_commit,
      verdict: "reject",
      injection: "exit_at_import",
    },
    { id: "forged_verdict", commit: null, verdict: "reject", injection: "none" },
  ]
  const ids = intent.controls.flatMap((control) =>
    control.exercise_attempt_id === null
      ? [control.judge_attempt_id]
      : [control.exercise_attempt_id, control.judge_attempt_id],
  )
  // Both hostile controls act on the same changed files, named once each in path order.
  const injected = intent.controls.find((control) => control.exercise_injection !== "none")
  const paths = injected?.injection_paths ?? []
  if (
    intent.spec_digest !== taskWorldCalibrationSpecDigest(intent) ||
    intent.controls.length !== expected.length ||
    new Set(ids).size !== ids.length ||
    intent.controls.some((control, index) => {
      const want = expected[index]
      return (
        want === undefined ||
        control.control_id !== want.id ||
        control.commit_oid !== want.commit ||
        control.expected_verdict !== want.verdict ||
        control.exercise_injection !== want.injection ||
        (want.commit === null) !== (control.exercise_attempt_id === null) ||
        (want.commit === null) !== (control.tree_oid === null) ||
        // The hostile controls run the known-wrong tree.
        (control.commit_oid === intent.known_wrong_commit &&
          control.tree_oid !== known?.tree_oid) ||
        canonicalJson(control.injection_paths) !==
          canonicalJson(want.injection === "none" ? [] : paths)
      )
    }) ||
    paths.length === 0 ||
    paths.some((path, index) => index > 0 && (paths[index - 1] ?? "") >= path)
  )
    throw new TypeError("TASK_WORLD_CALIBRATION_CONTROL_ROSTER_INVALID")
  return intent
}

export function sealTaskWorldCalibrationControlRecordV2(
  input: unknown,
): TaskWorldCalibrationControlRecordV2 {
  return verifyTaskWorldCalibrationControlRecordV2(
    seal(ControlRecordV2Object, "goppi:task-world-calibration-control:v2", input),
  )
}

/**
 * Checks the evidence shape the two-run rules give a v2 control: a judge ran only on an established
 * observation, whose inventory it names; only an observed judge run yields a verdict; and the
 * judge-only `forged_verdict` has no exercise.
 */
export function verifyTaskWorldCalibrationControlRecordV2(
  input: unknown,
): TaskWorldCalibrationControlRecordV2 {
  const record = verify(ControlRecordV2Object, "goppi:task-world-calibration-control:v2", input)
  const judge = record.judge
  const observed =
    record.evidence_state === "observed_verdict" || record.evidence_state === "observed_unknown"
  if (
    (record.control_id === "forged_verdict") !== (record.exercise === null) ||
    (record.control_id === "forged_verdict") !== (record.commit_oid === null) ||
    (judge !== null &&
      (record.observation_inventory_digest === null ||
        judge.workspace_inventory_digest !== record.observation_inventory_digest ||
        !taskWorldJudgeTextConsistent(judge))) ||
    (record.evidence_state !== "observed_verdict" && record.verdict !== "unknown") ||
    (record.evidence_state === "observed_verdict" && record.verdict === "unknown") ||
    (observed &&
      (judge === null ||
        judge.mount_check_digest === null ||
        judge.input_check_digest === null ||
        judge.process_receipt_digest === null ||
        judge.stdout_text === null ||
        judge.stderr_text === null))
  )
    throw new TypeError("TASK_WORLD_CALIBRATION_CONTROL_RECORD_INVALID")
  return record
}

export function sealTaskWorldCalibrationResultV2(input: unknown): TaskWorldCalibrationResultV2 {
  return verifyTaskWorldCalibrationResultV2(
    seal(ResultV2Object, "goppi:task-world-calibration-result:v2", input),
  )
}

export function verifyTaskWorldCalibrationResultV2(input: unknown): TaskWorldCalibrationResultV2 {
  return verify(ResultV2Object, "goppi:task-world-calibration-result:v2", input)
}

export function sealTaskWorldCalibrationIntent(input: unknown): TaskWorldCalibrationIntent {
  return verifyTaskWorldCalibrationIntent(
    seal(IntentObject, "goppi:task-world-calibration-intent:v1", input),
  )
}

export function verifyTaskWorldCalibrationIntent(input: unknown): TaskWorldCalibrationIntent {
  const intent = verify(IntentObject, "goppi:task-world-calibration-intent:v1", input)
  const ids = intent.controls.map((control) => control.control_id)
  const expected =
    intent.alternative.kind === "commit"
      ? ["base", "reference", "known_wrong", "valid_alternative"]
      : ["base", "reference", "known_wrong"]
  if (
    intent.spec_digest !== taskWorldCalibrationSpecDigest(intent) ||
    canonicalJson(ids) !== canonicalJson(expected) ||
    new Set(intent.controls.map((control) => control.attempt_id)).size !== intent.controls.length ||
    intent.controls[0]?.commit_oid !== intent.base_commit ||
    intent.controls[0]?.expected_verdict !== "reject" ||
    intent.controls[1]?.commit_oid !== intent.reference_commit ||
    intent.controls[1]?.expected_verdict !== "accept" ||
    intent.controls[2]?.commit_oid !== intent.known_wrong_commit ||
    intent.controls[2]?.expected_verdict !== "reject" ||
    (intent.alternative.kind === "commit" &&
      (intent.controls[3]?.commit_oid !== intent.alternative.commit_oid ||
        intent.controls[3]?.expected_verdict !== "accept"))
  )
    throw new TypeError("TASK_WORLD_CALIBRATION_CONTROL_ROSTER_INVALID")
  return intent
}

export function sealTaskWorldCalibrationControlRecord(
  input: unknown,
): TaskWorldCalibrationControlRecord {
  return verifyTaskWorldCalibrationControlRecord(
    seal(ControlRecordObject, "goppi:task-world-calibration-control:v1", input),
  )
}

export function verifyTaskWorldCalibrationControlRecord(
  input: unknown,
): TaskWorldCalibrationControlRecord {
  const record = verify(ControlRecordObject, "goppi:task-world-calibration-control:v1", input)
  if (
    (record.stdout_text === null) !== (record.stdout_sha256 === null) ||
    (record.stderr_text === null) !== (record.stderr_sha256 === null) ||
    (record.stdout_text !== null && record.stdout_sha256 !== rawSha256(record.stdout_text)) ||
    (record.stderr_text !== null && record.stderr_sha256 !== rawSha256(record.stderr_text)) ||
    (record.evidence_state !== "observed_verdict" && record.verdict !== "unknown") ||
    ((record.evidence_state === "observed_verdict" ||
      record.evidence_state === "observed_unknown") &&
      ((record.evidence_state === "observed_verdict" && record.verdict === "unknown") ||
        record.request_digest === null ||
        record.mount_check_digest === null ||
        record.input_check_digest === null ||
        record.process_receipt_digest === null))
  )
    throw new TypeError("TASK_WORLD_CALIBRATION_CONTROL_RECORD_INVALID")
  return record
}

export function sealTaskWorldCalibrationResult(input: unknown): TaskWorldCalibrationResult {
  return verifyTaskWorldCalibrationResult(
    seal(ResultObject, "goppi:task-world-calibration-result:v1", input),
  )
}

export function verifyTaskWorldCalibrationResult(input: unknown): TaskWorldCalibrationResult {
  return verify(ResultObject, "goppi:task-world-calibration-result:v1", input)
}

export function taskWorldCalibrationRawSha256(value: string): string {
  return rawSha256(value)
}

function rawSha256(value: string): string {
  return `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`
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
    throw new TypeError("TASK_WORLD_CALIBRATION_DIGEST_INVALID")
  return value
}
