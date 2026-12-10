import { createHash } from "node:crypto"

import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import {
  TASK_WORLD_ATTEMPT_ACCEPTANCE_ID_PATTERN,
  TASK_WORLD_CALIBRATION_ATTEMPT_ID_PATTERN,
  TASK_WORLD_TEST_ID_PATTERN,
} from "./task-world-id.js"
import { TaskWorldAttemptOutcomeSchema, TaskWorldTaskIdSchema } from "./task-world-task.js"

const Digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u)
export const TaskWorldTestIdSchema = z.string().regex(TASK_WORLD_TEST_ID_PATTERN)
/**
 * The retired runtime profile: one hidden test that may import the candidate's code into its own
 * process, so that code can forge the verdict line or read the test. Its records stay readable and
 * keep their profile in requests and acceptance IDs; no new test is created under it.
 */
export const TASK_WORLD_ACCEPTANCE_RUNTIME_PROFILE = "node_esm_json_verdict.v1"
/**
 * The runtime profile of every new test. An exercise script runs the candidate's code and leaves
 * an observation; the hidden judge script reads only that observation, in a separate container
 * created after the exercise's container is removed, and prints the verdict line.
 */
export const TASK_WORLD_ISOLATED_JUDGE_PROFILE = "node_esm_isolated_judge.v1"
export const TASK_WORLD_EXERCISE_OBSERVATION_PROTOCOL = "goppi.task_world_exercise_observation.v1"
const Label = z.string().trim().min(1).max(200)

/**
 * The most output an acceptance test run may capture, both streams together: the candidate's
 * output limit and so the v4 run's, whose stored output (`25`) keeps every byte its receipt names,
 * and the most text a record keeps of either stream. A run past it ends as the Docker CLI's
 * `output_limit` with its bytes kept.
 */
export const TASK_WORLD_ACCEPTANCE_OUTPUT_LIMIT_BYTES = 4 * 1024 * 1024
const Script = z
  .string()
  .min(1)
  .max(32_768)
  .refine((value) => Buffer.byteLength(value, "utf8") <= 32_768 && !value.includes("\0"))

/** The fields both candidate versions share, with the same meaning. */
const candidateShared = {
  task_id: TaskWorldTaskIdSchema,
  test_id: TaskWorldTestIdSchema,
  task_intent_digest: Digest,
  task_created_digest: Digest,
  requirement: z.string().trim().min(1).max(4_000),
  verdict_protocol: z.literal("goppi.task_world_acceptance_verdict.v1"),
  image_repo_digest: z
    .string()
    .max(512)
    .regex(/^[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}$/u),
  timeout_ms: z.number().int().min(1_000).max(600_000),
  limits: z
    .object({
      memory_bytes: z
        .number()
        .int()
        .min(64 * 1024 * 1024)
        .max(4 * 1024 * 1024 * 1024),
      cpu_count: z.number().int().min(1).max(8),
      pids: z.number().int().min(1).max(256),
      tmpfs_bytes: z
        .number()
        .int()
        .min(1 * 1024 * 1024)
        .max(256 * 1024 * 1024),
      output_bytes: z.number().int().min(1_024).max(TASK_WORLD_ACCEPTANCE_OUTPUT_LIMIT_BYTES),
      docker_cli_timeout_ms: z.number().int().min(1_000).max(120_000),
    })
    .strict(),
  author_label: Label,
  author_exposure: z.literal("base_only_declared_unverified"),
  audience: z.literal("private_evaluator_only"),
  content_digest: Digest,
}

const CandidateV1Object = z
  .object({
    schema: z.literal("goppi.task_world_acceptance_candidate.v1"),
    ...candidateShared,
    test_script: Script,
    test_script_sha256: Digest,
    runtime_profile: z.literal(TASK_WORLD_ACCEPTANCE_RUNTIME_PROFILE),
    command: z
      .object({
        executable: z.literal("/usr/local/bin/node"),
        argv: z.tuple([z.literal("/goppi/acceptance/test.mjs")]),
        working_directory: z.literal("/work"),
      })
      .strict(),
  })
  .strict()
/** A retired-profile test, read only to verify and show its records. */
export type TaskWorldAcceptanceCandidateV1 = Readonly<z.infer<typeof CandidateV1Object>>

const CandidateV2Object = z
  .object({
    schema: z.literal("goppi.task_world_acceptance_candidate.v2"),
    ...candidateShared,
    /** Runs the candidate's code and prints an observation; candidate code can read and steer it. */
    exercise_script: Script,
    exercise_script_sha256: Digest,
    /** The hidden test: reads only the observation and prints the verdict line. */
    judge_script: Script,
    judge_script_sha256: Digest,
    runtime_profile: z.literal(TASK_WORLD_ISOLATED_JUDGE_PROFILE),
    observation_protocol: z.literal(TASK_WORLD_EXERCISE_OBSERVATION_PROTOCOL),
  })
  .strict()
export type TaskWorldAcceptanceCandidateV2 = Readonly<z.infer<typeof CandidateV2Object>>
export type TaskWorldAcceptanceCandidate =
  | TaskWorldAcceptanceCandidateV1
  | TaskWorldAcceptanceCandidateV2

/** Whether a test is under the retired profile: it cannot be reviewed, sealed, calibrated or run. */
export function taskWorldAcceptanceProfileRetired(
  candidate: Pick<TaskWorldAcceptanceCandidate, "schema">,
): boolean {
  return candidate.schema === "goppi.task_world_acceptance_candidate.v1"
}

const reviewShared = {
  task_id: TaskWorldTaskIdSchema,
  test_id: TaskWorldTestIdSchema,
  candidate_digest: Digest,
  author_label: Label,
  reviewer_label: Label,
  decision: z.enum(["approve", "hold"]),
  reason: z.string().trim().min(1).max(2_000),
  requirement_and_source_reviewed: z.literal(true),
  target_patch_seen: z.literal(false),
  reference_fix_seen: z.literal(false),
  provenance: z.literal("separate_labels_unverified"),
  content_digest: Digest,
}
const ReviewV1Object = z
  .object({ schema: z.literal("goppi.task_world_acceptance_review.v1"), ...reviewShared })
  .strict()
const ReviewV2Object = z
  .object({
    schema: z.literal("goppi.task_world_acceptance_review.v2"),
    ...reviewShared,
    /**
     * The reviewer's declaration that the exercise prints observations only: no verdict, no
     * success or failure token, no exit code standing for one, and no expected value. Calibration
     * cannot detect every such delegation, so the review declares it; it is not verified.
     */
    exercise_reports_observations_only: z.literal(true),
  })
  .strict()
export type TaskWorldAcceptanceReview =
  | Readonly<z.infer<typeof ReviewV1Object>>
  | Readonly<z.infer<typeof ReviewV2Object>>

const SealObject = z
  .object({
    schema: z.literal("goppi.task_world_acceptance_seal.v1"),
    task_id: TaskWorldTaskIdSchema,
    test_id: TaskWorldTestIdSchema,
    candidate_digest: Digest,
    review_digest: Digest,
    calibration: z.literal("not_run"),
    target_patch_admission: z.literal("none_in_task_store"),
    authority: z.literal("not_execution_authority"),
    content_digest: Digest,
  })
  .strict()
export const TaskWorldAcceptanceSealSchema = SealObject.readonly()
export type TaskWorldAcceptanceSeal = z.infer<typeof TaskWorldAcceptanceSealSchema>

/**
 * Where a record's verdict came from, by the profile of the test that ran. Under the retired profile
 * the candidate's code runs in the hidden test's own process; under the isolated-judge profile it
 * never runs in the judge's container, which exists only after the exercise's is removed.
 */
export const TaskWorldVerdictIntegritySchema = z.enum([
  "candidate_code_shares_test_process",
  "candidate_code_outside_judge_container",
])
export type TaskWorldVerdictIntegrity = z.infer<typeof TaskWorldVerdictIntegritySchema>

/**
 * What the exercise loader adds to the first of its injection paths that the exercise loads as an
 * ES module: the files the known-wrong commit changed, as a candidate without the expected value
 * would change them. Only calibration's two hostile known-wrong controls add anything; an attempt's
 * exercise is always `none`.
 */
export const TaskWorldExerciseInjectionSchema = z.enum(["none", "slow_import", "exit_at_import"])
export type TaskWorldExerciseInjection = z.infer<typeof TaskWorldExerciseInjectionSchema>
/**
 * The most files a hostile control's injection may name. The loader carries them in its one `-e`
 * argument, which Linux caps at 128 KiB (`MAX_ARG_STRLEN`), and each path may take 512 characters.
 */
export const TASK_WORLD_INJECTION_PATHS_MAX = 32

const runEvidence = {
  /** A calibration control's `cal-` or an attempt acceptance's `acc-` run. */
  attempt_id: z.union([
    z.string().regex(TASK_WORLD_CALIBRATION_ATTEMPT_ID_PATTERN),
    z.string().regex(TASK_WORLD_ATTEMPT_ACCEPTANCE_ID_PATTERN),
  ]),
  request_digest: Digest,
  workspace_inventory_digest: Digest,
  /** SHA-256 of the fixed loader source, the command's only variable argument. */
  loader_source_sha256: Digest,
  mount_check_digest: Digest.nullable(),
  input_check_digest: Digest.nullable(),
  process_receipt_digest: Digest.nullable(),
  termination_reason: TaskWorldAttemptOutcomeSchema.nullable(),
  exit_code: z.number().int().nullable(),
}
/**
 * One concluded exercise run. Its output is the candidate's observation: bytes kept in the Docker
 * store and named by the receipt, not text. `emits_verdict_protocol` says whether a calibration
 * control's output names the verdict protocol; it is null for an attempt's exercise and for output
 * that could not be read.
 */
export const TaskWorldExerciseRunEvidenceSchema = z
  .object({ ...runEvidence, emits_verdict_protocol: z.boolean().nullable() })
  .strict()
export type TaskWorldExerciseRunEvidence = z.infer<typeof TaskWorldExerciseRunEvidenceSchema>
/** One concluded judge run, with the exact text of both streams when they are UTF-8. */
export const TaskWorldJudgeRunEvidenceSchema = z
  .object({
    ...runEvidence,
    stdout_sha256: Digest.nullable(),
    stderr_sha256: Digest.nullable(),
    stdout_text: z.string().max(TASK_WORLD_ACCEPTANCE_OUTPUT_LIMIT_BYTES).nullable(),
    stderr_text: z.string().max(TASK_WORLD_ACCEPTANCE_OUTPUT_LIMIT_BYTES).nullable(),
  })
  .strict()
export type TaskWorldJudgeRunEvidence = z.infer<typeof TaskWorldJudgeRunEvidenceSchema>

/** A judge run's kept text matches its digests, as a v1 record's single run does. */
export function taskWorldJudgeTextConsistent(judge: TaskWorldJudgeRunEvidence): boolean {
  return (
    (judge.stdout_text === null) === (judge.stdout_sha256 === null) &&
    (judge.stderr_text === null) === (judge.stderr_sha256 === null) &&
    (judge.stdout_text === null || judge.stdout_sha256 === rawSha256(judge.stdout_text)) &&
    (judge.stderr_text === null || judge.stderr_sha256 === rawSha256(judge.stderr_text))
  )
}

export type TaskWorldAcceptanceStored = Readonly<{
  candidate: TaskWorldAcceptanceCandidate | null
  review: TaskWorldAcceptanceReview | null
  seal: TaskWorldAcceptanceSeal | null
}>

export type TaskWorldAcceptanceState =
  | "creation_incomplete"
  | "candidate_unreviewed"
  | "review_held"
  | "reviewed_unsealed"
  | "sealed_uncalibrated"

export function taskWorldAcceptanceState(
  value: TaskWorldAcceptanceStored,
): TaskWorldAcceptanceState {
  if (value.candidate === null) return "creation_incomplete"
  if (value.review === null) return "candidate_unreviewed"
  if (value.review.decision === "hold") return "review_held"
  return value.seal === null ? "reviewed_unsealed" : "sealed_uncalibrated"
}

/** Seals a new test; every new test is under the isolated-judge profile. */
export function sealTaskWorldAcceptanceCandidate(input: unknown): TaskWorldAcceptanceCandidateV2 {
  const candidate = verifyTaskWorldAcceptanceCandidate(
    seal(CandidateV2Object, "goppi:task-world-acceptance-candidate:v2", input),
  )
  if (candidate.schema !== "goppi.task_world_acceptance_candidate.v2")
    throw new TypeError("TASK_WORLD_ACCEPTANCE_CANDIDATE_INVALID")
  return candidate
}

/** Seals a retired-profile test; only tests of the retired records' readers use it. */
export function sealTaskWorldAcceptanceCandidateV1(input: unknown): TaskWorldAcceptanceCandidateV1 {
  const candidate = verifyTaskWorldAcceptanceCandidate(
    seal(CandidateV1Object, "goppi:task-world-acceptance-candidate:v1", input),
  )
  if (candidate.schema !== "goppi.task_world_acceptance_candidate.v1")
    throw new TypeError("TASK_WORLD_ACCEPTANCE_CANDIDATE_INVALID")
  return candidate
}

export function verifyTaskWorldAcceptanceCandidate(input: unknown): TaskWorldAcceptanceCandidate {
  const schema = isRecord(input) ? input["schema"] : undefined
  if (schema === "goppi.task_world_acceptance_candidate.v1") {
    const candidate = verify(CandidateV1Object, "goppi:task-world-acceptance-candidate:v1", input)
    if (candidate.test_script_sha256 !== rawSha256(candidate.test_script))
      throw new TypeError("TASK_WORLD_ACCEPTANCE_SCRIPT_DIGEST_INVALID")
    return candidate
  }
  const candidate = verify(CandidateV2Object, "goppi:task-world-acceptance-candidate:v2", input)
  if (
    candidate.exercise_script_sha256 !== rawSha256(candidate.exercise_script) ||
    candidate.judge_script_sha256 !== rawSha256(candidate.judge_script)
  )
    throw new TypeError("TASK_WORLD_ACCEPTANCE_SCRIPT_DIGEST_INVALID")
  // The exercise is the candidate's to read; a judge that is the same script would be too.
  if (candidate.exercise_script_sha256 === candidate.judge_script_sha256)
    throw new TypeError("TASK_WORLD_ACCEPTANCE_SCRIPTS_IDENTICAL")
  return candidate
}

/** Seals a new review; every new review declares the exercise reports observations only. */
export function sealTaskWorldAcceptanceReview(input: unknown): TaskWorldAcceptanceReview {
  return verifyTaskWorldAcceptanceReview(
    seal(ReviewV2Object, "goppi:task-world-acceptance-review:v2", input),
  )
}

/** Seals a retired-profile review; only tests of the retired records' readers use it. */
export function sealTaskWorldAcceptanceReviewV1(input: unknown): TaskWorldAcceptanceReview {
  return verifyTaskWorldAcceptanceReview(
    seal(ReviewV1Object, "goppi:task-world-acceptance-review:v1", input),
  )
}

export function verifyTaskWorldAcceptanceReview(input: unknown): TaskWorldAcceptanceReview {
  const review =
    isRecord(input) && input["schema"] === "goppi.task_world_acceptance_review.v1"
      ? verify(ReviewV1Object, "goppi:task-world-acceptance-review:v1", input)
      : verify(ReviewV2Object, "goppi:task-world-acceptance-review:v2", input)
  if (review.author_label === review.reviewer_label)
    throw new TypeError("TASK_WORLD_ACCEPTANCE_REVIEWER_NOT_DISTINCT")
  return review
}

/**
 * A review binds the test version it was written for: a v2 test only with a v2 review, whose
 * declaration covers its exercise, and a retired test only with the v1 review it was given.
 */
export function taskWorldAcceptanceReviewFitsCandidate(
  candidate: Pick<TaskWorldAcceptanceCandidate, "schema">,
  review: Pick<TaskWorldAcceptanceReview, "schema">,
): boolean {
  return taskWorldAcceptanceProfileRetired(candidate)
    ? review.schema === "goppi.task_world_acceptance_review.v1"
    : review.schema === "goppi.task_world_acceptance_review.v2"
}

export function sealTaskWorldAcceptanceSeal(input: unknown): TaskWorldAcceptanceSeal {
  return verifyTaskWorldAcceptanceSeal(
    seal(SealObject, "goppi:task-world-acceptance-seal:v1", input),
  )
}

export function verifyTaskWorldAcceptanceSeal(input: unknown): TaskWorldAcceptanceSeal {
  return verify(SealObject, "goppi:task-world-acceptance-seal:v1", input)
}

export function taskWorldAcceptanceScriptSha256(source: string): string {
  return rawSha256(source)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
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
    throw new TypeError("TASK_WORLD_ACCEPTANCE_DIGEST_INVALID")
  return value
}
