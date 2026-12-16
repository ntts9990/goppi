import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { RelativeProjectPathSchema } from "./relative-project-path.js"
import { TaskWorldTestIdSchema } from "./task-world-acceptance.js"
import {
  TASK_WORLD_RESULT_PATH_LIMIT,
  TaskWorldExternalSubmissionIdSchema,
  verifyTaskWorldExecutionWriteRoster,
} from "./task-world-execution.js"
import { TaskWorldTaskIdSchema } from "./task-world-task.js"

const Digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u)
const SUBMISSION_DOMAIN = "goppi:task-world-external-submission:v1"

/**
 * Operator-declared label for an externally produced local workspace submission (for example,
 * an external coding tool or manual edit). Always unverified and unattributed.
 */
export const TaskWorldExternalProducerLabelSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine((value) => !/[\r\n\0]/u.test(value), {
    message: "producer label cannot contain control characters",
  })

const ExternalSubmissionObject = z
  .object({
    schema: z.literal("goppi.task_world_external_submission.v1"),
    task_id: TaskWorldTaskIdSchema,
    test_id: TaskWorldTestIdSchema,
    attempt_id: TaskWorldExternalSubmissionIdSchema,
    task_intent_digest: Digest,
    task_created_digest: Digest,
    file_review_digest: Digest,
    selected_file_manifest_digest: Digest,
    workspace_content_digest: Digest,
    workspace_binding_digest: Digest,
    acceptance_candidate_digest: Digest,
    acceptance_seal_digest: Digest,
    calibration_result_digest: Digest,
    instruction_digest: Digest,
    allowed_write_paths: z.array(RelativeProjectPathSchema).min(1).max(5_000),
    allowed_new_paths: z.array(RelativeProjectPathSchema).max(100),
    base_inventory_digest: Digest,
    delta_status: z.enum(["no_changes_observed", "unattributed_workspace_delta"]),
    changed_paths: z.array(RelativeProjectPathSchema).max(TASK_WORLD_RESULT_PATH_LIMIT),
    producer: z.literal("external_local_submission"),
    producer_label: TaskWorldExternalProducerLabelSchema,
    attribution: z.literal("unattributed"),
    producer_authenticity: z.literal("operator_declared_unverified"),
    independent_acceptance: z.literal("local_controls_unverified"),
    merge_authority: z.literal("none"),
    content_digest: Digest,
  })
  .strict()

/**
 * Immutable local record binding an externally prepared workspace patch to a reviewed task and
 * calibrated acceptance test without invoking any model, reading any credential, or contacting
 * any network. It never alters acceptance tests, reviews, or merge authority.
 */
export const TaskWorldExternalSubmissionSchema = ExternalSubmissionObject.readonly()
export type TaskWorldExternalSubmission = z.infer<typeof TaskWorldExternalSubmissionSchema>

export function sealTaskWorldExternalSubmission(input: unknown): TaskWorldExternalSubmission {
  const payload = ExternalSubmissionObject.omit({ content_digest: true }).parse(input)
  return verifyTaskWorldExternalSubmission({
    ...payload,
    content_digest: calculateLengthPrefixedSha256([SUBMISSION_DOMAIN, canonicalJson(payload)]),
  })
}

export function verifyTaskWorldExternalSubmission(input: unknown): TaskWorldExternalSubmission {
  const value = ExternalSubmissionObject.parse(input)
  const { content_digest: actual, ...payload } = value
  if (actual !== calculateLengthPrefixedSha256([SUBMISSION_DOMAIN, canonicalJson(payload)]))
    throw new TypeError("TASK_WORLD_EXTERNAL_SUBMISSION_DIGEST_INVALID")
  verifyTaskWorldExecutionWriteRoster(value)
  if (
    (value.delta_status === "no_changes_observed") !== (value.changed_paths.length === 0) ||
    canonicalJson(value.changed_paths) !== canonicalJson([...value.changed_paths].sort()) ||
    new Set(value.changed_paths).size !== value.changed_paths.length
  )
    throw new TypeError("TASK_WORLD_EXTERNAL_SUBMISSION_DELTA_INVALID")
  return Object.freeze(value)
}
