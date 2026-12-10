import type { TaskWorldAttemptObservation } from "../../contracts/task-world-attempt-observation.js"
import { printableText } from "../../project/display-text.js"
import { isSafeDockerAttemptId } from "../../runtime/docker-contracts.js"
import { openDockerAttemptReader } from "../../runtime/docker-store.js"

/** Replays a persisted model-free observation from the Docker journal only. */
export async function inspectTaskWorldAttemptObservation(
  projectRoot: string,
  attemptId: string,
): Promise<TaskWorldAttemptObservation | null> {
  if (!isSafeDockerAttemptId(attemptId)) throw new TypeError("WORLD_ATTEMPT_INVALID")
  return (await openDockerAttemptReader(projectRoot)).readTaskWorldObservation(attemptId)
}

/**
 * The one text of a replayed observation, which `goppi world show-observation --human` prints and
 * its agent result carries as its summary.
 */
export function describeTaskWorldAttemptObservation(
  attemptId: string,
  observation: TaskWorldAttemptObservation,
): string {
  return `Model-free observation ${printableText(attemptId)}: ${observation.fixture_result.delta.changes.length} changed files; record ${observation.content_digest}. No agent or acceptance test ran; producer authenticity is not established.`
}

/** The text for an observation that is not stored here or cannot be read. */
export function describeTaskWorldAttemptObservationLookupFailure(
  attemptId: string,
  failure: "not_found" | "read_failed",
): string {
  return failure === "not_found"
    ? `No stored observation for ${printableText(attemptId)}. Inspect its Docker attempt.`
    : `Could not read observation ${printableText(attemptId)}. Preserve its project directory for diagnosis.`
}
