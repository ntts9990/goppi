import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { TaskWorldDeltaReceiptSchema, verifyTaskWorldDeltaReceipt } from "./task-world-delta.js"

const Digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u)
const WorkspaceIdentity = z
  .object({
    dev: z.string().regex(/^[0-9]+$/u),
    ino: z.string().regex(/^[0-9]+$/u),
    uid: z.number().int().min(0),
    gid: z.number().int().min(0),
    mode: z.number().int().min(0),
  })
  .strict()

/** Existing in-memory diagnostic result; this schema verifies stored copies. */
export const TaskWorldDockerFixtureResultSchema = z
  .object({
    schema: z.literal("goppi.task_world_docker_fixture_result.v1"),
    evidence_class: z.literal("local_model_free_execution_wiring"),
    attempt_id: z.string().min(1).max(128),
    request_digest: Digest,
    materialize_receipt_digest: Digest,
    exposure_digest: Digest,
    process_receipt_digest: Digest,
    mount_check_digest: Digest,
    delta: TaskWorldDeltaReceiptSchema,
    workspace_source: z.literal("goppi_materialized_this_call"),
    workspace_quiescence: z.literal("container_cleanup_recorded_only"),
    producer_exclusivity: z.literal("not_established"),
    agent_execution: z.literal("not_observed"),
    test_execution: z.literal("not_observed"),
    acceptance: z.literal("not_available"),
    result_persistence: z.literal("not_sealed"),
    content_digest: Digest,
  })
  .strict()
  .readonly()

export type TaskWorldDockerFixtureResult = z.infer<typeof TaskWorldDockerFixtureResultSchema>

const TaskWorldAttemptObservationObjectSchema = z
  .object({
    schema: z.literal("goppi.task_world_attempt_observation.v1"),
    attempt_id: z.string().min(1).max(128),
    request_digest: Digest,
    fixture_result: TaskWorldDockerFixtureResultSchema,
    workspace_identity_before: WorkspaceIdentity,
    workspace_identity_after: WorkspaceIdentity,
    source_observation: z.literal("materialized_in_this_process_call"),
    persistence: z.literal("immutable_local_artifact"),
    producer_authenticity: z.literal("not_established"),
    content_digest: Digest,
  })
  .strict()

export const TaskWorldAttemptObservationSchema = TaskWorldAttemptObservationObjectSchema.readonly()

const TaskWorldAttemptObservationPayloadSchema = TaskWorldAttemptObservationObjectSchema.omit({
  content_digest: true,
})

export type TaskWorldAttemptObservation = z.infer<typeof TaskWorldAttemptObservationSchema>

export function verifyTaskWorldDockerFixtureResult(input: unknown): TaskWorldDockerFixtureResult {
  const result = TaskWorldDockerFixtureResultSchema.parse(input)
  verifyTaskWorldDeltaReceipt(result.delta)
  if (
    result.delta.exposure_digest !== result.exposure_digest ||
    result.delta.changes.length !== 2 ||
    !result.delta.changes.some((change) => change.operation === "modify") ||
    !result.delta.changes.some((change) => change.operation === "add")
  )
    throw new TypeError("TASK_WORLD_FIXTURE_RESULT_BINDING_INVALID")
  const { content_digest: actual, ...payload } = result
  const expected = calculateLengthPrefixedSha256([
    "goppi:task-world-docker-fixture-result:v1",
    canonicalJson(payload),
  ])
  if (actual !== expected) throw new TypeError("TASK_WORLD_FIXTURE_RESULT_DIGEST_MISMATCH")
  return result
}

export function sealTaskWorldAttemptObservation(input: unknown): TaskWorldAttemptObservation {
  const payload = TaskWorldAttemptObservationPayloadSchema.parse(input)
  return verifyTaskWorldAttemptObservation({
    ...payload,
    content_digest: calculateLengthPrefixedSha256([
      "goppi:task-world-attempt-observation:v1",
      canonicalJson(payload),
    ]),
  })
}

/** Replays stored bytes; it does not authenticate the producer or reread the workspace. */
export function verifyTaskWorldAttemptObservation(input: unknown): TaskWorldAttemptObservation {
  const observation = TaskWorldAttemptObservationSchema.parse(input)
  const result = verifyTaskWorldDockerFixtureResult(observation.fixture_result)
  if (
    observation.attempt_id !== result.attempt_id ||
    observation.request_digest !== result.request_digest ||
    observation.workspace_identity_before.dev !== observation.workspace_identity_after.dev ||
    observation.workspace_identity_before.ino !== observation.workspace_identity_after.ino
  )
    throw new TypeError("TASK_WORLD_ATTEMPT_OBSERVATION_BINDING_INVALID")
  const { content_digest: actual, ...payload } = observation
  const expected = calculateLengthPrefixedSha256([
    "goppi:task-world-attempt-observation:v1",
    canonicalJson(payload),
  ])
  if (actual !== expected) throw new TypeError("TASK_WORLD_ATTEMPT_OBSERVATION_DIGEST_MISMATCH")
  return observation
}
