import { z } from "zod"

import { printableText } from "../../project/display-text.js"
import { isSafeDockerAttemptId } from "../../runtime/docker-contracts.js"
import { dockerAttemptLookupChanged, openDockerAttemptReader } from "../../runtime/docker-store.js"

const Digest = z.string().regex(/^sha256:[a-f0-9]{64}$/)

export const TaskWorldDockerFixtureInspectionSchema = z
  .object({
    schema: z.literal("goppi.world_attempt_inspection.v1"),
    attempt_id: z.string().min(1).max(128),
    request_digest: Digest,
    mount_check_digest: Digest.nullable(),
    process_receipt_digest: Digest.nullable(),
    termination_reason: z.string().nullable(),
    exit_code: z.number().int().nullable(),
    process_status: z.enum(["no_receipt", "not_started", "succeeded", "failed", "unknown"]),
    cleanup: z.enum(["removed", "pending"]),
    source_provenance: z.literal("caller_supplied_unverified"),
    agent_execution: z.literal("not_observed"),
    test_execution: z.literal("not_observed"),
    result_persistence: z.literal("not_sealed"),
  })
  .strict()
  .readonly()

export type TaskWorldDockerFixtureInspection = z.infer<
  typeof TaskWorldDockerFixtureInspectionSchema
>

export function isSafeTaskWorldFixtureAttemptId(value: string): boolean {
  return isSafeDockerAttemptId(value)
}

/** Reads a retained v3 Docker attempt without authorizing or resuming execution. */
export async function inspectTaskWorldDockerFixtureAttempt(
  projectRoot: string,
  attemptId: string,
): Promise<TaskWorldDockerFixtureInspection | null> {
  if (!isSafeTaskWorldFixtureAttemptId(attemptId)) throw new TypeError("WORLD_ATTEMPT_INVALID")
  const snapshot = await (await openDockerAttemptReader(projectRoot)).inspect(attemptId)
  if (snapshot?.reservation.schema !== "goppi.docker_attempt_reservation.v3") return null
  return TaskWorldDockerFixtureInspectionSchema.parse({
    schema: "goppi.world_attempt_inspection.v1",
    attempt_id: attemptId,
    request_digest: snapshot.reservation.request_digest,
    mount_check_digest: snapshot.mountCheck?.content_digest ?? null,
    process_receipt_digest: snapshot.receipt?.content_digest ?? null,
    termination_reason: snapshot.receipt?.termination_reason ?? null,
    exit_code: snapshot.receipt?.exit_code ?? null,
    process_status:
      snapshot.receipt === null
        ? "no_receipt"
        : snapshot.receipt.termination_reason === "interrupted_before_start" ||
            snapshot.receipt.termination_reason === "start_failed"
          ? "not_started"
          : snapshot.receipt.termination_reason === "outcome_unknown_after_start"
            ? "unknown"
            : snapshot.receipt.termination_reason === "completed"
              ? snapshot.receipt.exit_code === null
                ? "unknown"
                : snapshot.receipt.exit_code === 0
                  ? "succeeded"
                  : "failed"
              : "failed",
    cleanup: snapshot.cleanup,
    source_provenance: snapshot.reservation.request.workspace.source_provenance,
    agent_execution: "not_observed",
    test_execution: "not_observed",
    result_persistence: "not_sealed",
  })
}

/**
 * The one text of a retained Docker check attempt, which `goppi world show-attempt --human` prints
 * and its agent result carries as its summary.
 */
export function describeTaskWorldDockerFixtureAttempt(
  attempt: TaskWorldDockerFixtureInspection,
): string {
  return `Docker attempt ${printableText(attempt.attempt_id)}: ${attempt.process_status}${attempt.exit_code === null ? "" : ` (exit ${attempt.exit_code})`}; cleanup ${attempt.cleanup}. Agent/test execution not observed; final result not sealed.`
}

/** Why a stored attempt could not be read: its folder changed meanwhile, or its record is bad. */
export function taskWorldDockerFixtureReadFailure(cause: unknown): "changed" | "read_failed" {
  return dockerAttemptLookupChanged(cause) ? "changed" : "read_failed"
}

/** The text for an attempt that is not retained here, changed while it was read, or is unreadable. */
export function describeTaskWorldDockerFixtureLookupFailure(
  attemptId: string,
  failure: "not_found" | "changed" | "read_failed",
): string {
  if (failure === "changed")
    return `The folder of Docker attempt ${printableText(attemptId)} changed while Goppi was looking for it. Run the same command again.`
  return failure === "not_found"
    ? `No task-world Docker probe found for attempt ${printableText(attemptId)}. Start a new probe ID.`
    : `Could not inspect Docker attempt ${printableText(attemptId)}. Preserve its project directory for diagnosis.`
}
