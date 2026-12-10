import { join } from "node:path"

import { openTaskWorldExecutionStore } from "../../runtime/task-world-execution-store.js"
import {
  sealTaskWorldPiLiveAttemptObservation,
  type TaskWorldPiLiveAttemptObservation,
} from "../../runtime/task-world-pi-live-observation.js"
import {
  scanTaskWorldCollectedWorkspace,
  TaskWorldWorkspaceReadError,
} from "../../runtime/task-world-workspace-reader.js"
import { readTaskWorldLiveAttempt } from "./execution-attempt-live.js"
import { taskWorldPiLiveAttemptRoot } from "./execution-request-live.js"

// A scan that fails with one of these lost, replaced or linked an entry of the collected copy.
const COLLECTED_CHANGED_ERRORS: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR", "ELOOP"])

/**
 * Derives and publishes the live attempt's observation of its collected workspace once the attempt
 * is recorded with an accepted collection: the delta of the reviewed base roster against the
 * collected files, which must be exactly the files the collection record sealed. It returns the
 * stored observation, or null while none can be derived (no recorded, collected attempt yet, or a
 * read that may succeed later). A refused or mismatching scan is recorded as a changed collected
 * workspace, never retried into a delta. Run, recover and evaluate call it; reads never write.
 */
export async function observeTaskWorldLiveAttempt(
  projectRoot: string,
  taskId: string,
): Promise<TaskWorldPiLiveAttemptObservation | null> {
  const store = await openTaskWorldExecutionStore(projectRoot, taskId)
  const existing = await store.readLiveObservation()
  if (existing !== null) return existing
  const read = await readTaskWorldLiveAttempt(projectRoot, taskId)
  const snapshot = read.records?.snapshot ?? null
  const collected = snapshot?.journal.collected
  if (read.gate !== "attempt_recorded" || snapshot === null || collected?.status !== "accepted")
    return null
  const root = taskWorldPiLiveAttemptRoot(snapshot.reservation.request)
  if (root === null) return null
  let scan: Parameters<typeof sealTaskWorldPiLiveAttemptObservation>[1]
  try {
    scan = scanTaskWorldCollectedWorkspace(join(root, collected.destination_leaf)).files
  } catch (cause) {
    if (
      !(cause instanceof TaskWorldWorkspaceReadError) ||
      !(
        cause.failure === "refused" ||
        (cause.failure === "system" && COLLECTED_CHANGED_ERRORS.has(cause.errno ?? ""))
      )
    )
      return null
    scan = "changed"
  }
  const observation = sealTaskWorldPiLiveAttemptObservation(snapshot, scan)
  try {
    await store.publishLiveObservation(observation)
  } catch {
    // A concurrent call published first; only its stored observation counts.
  }
  return store.readLiveObservation()
}
