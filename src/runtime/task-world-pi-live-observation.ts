import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { isSupportedTaskWorldPath } from "../contracts/task-world-path.js"
import { type TaskWorldBaseFile, taskWorldBaseInventoryDigest } from "./docker-contracts.js"
import type { DockerPiLiveSnapshot } from "./docker-pi-live-journal.js"
import {
  type TaskWorldPiFileChange,
  taskWorldPiAfterFiles,
  taskWorldPiChanges,
  taskWorldPiScopeViolations,
} from "./docker-store.js"

// The live attempt's `60` equivalent: the delta between the reviewed base roster a v6 request
// seeded and the workspace its pod owner collected (`35`, accepted), versioned apart from the v5
// observation because its source differs (a collected copy, not the bind-mounted attempt copy).
// Pure: the task's execution store persists it beside the live claim and verifies it against the
// v6 journal on each read.

const DOMAIN = "goppi:task-world-pi-live-attempt-observation:v1"

/**
 * The collected workspace against the base roster. `collected_workspace`: whether the collected
 * directory scanned as exactly the files the collection record (`35`) sealed; when it did not, no
 * delta is derived. The delta is unattributed: no agent or model authorship is claimed.
 */
export type TaskWorldPiLiveAttemptObservation = Readonly<{
  schema: "goppi.task_world_pi_live_attempt_observation.v1"
  attempt_id: string
  request_digest: string
  receipt_digest: string
  /** The accepted collection's file inventory digest, which the scanned files matched. */
  collection_files_digest: string
  collected_workspace: "matches_collection" | "changed"
  delta_status: "no_changes_observed" | "unattributed_workspace_delta" | "unavailable"
  changes: readonly TaskWorldPiFileChange[]
  scope: "within_allowed_paths" | "scope_violation" | "not_evaluated"
  scope_violations: readonly string[]
  attribution: "unattributed"
  content_digest: string
}>

/**
 * Seals the observation of a concluded live attempt whose collection was accepted, from the
 * collected directory's scan, or `changed` when that scan was refused. A scan that names other files
 * than the collection record sealed is `changed` too: the collected copy is no longer the one the
 * pod owner collected.
 */
export function sealTaskWorldPiLiveAttemptObservation(
  snapshot: DockerPiLiveSnapshot,
  scan: readonly TaskWorldBaseFile[] | "changed",
): TaskWorldPiLiveAttemptObservation {
  const { receipt } = snapshot
  const collected = snapshot.journal.collected
  if (receipt === null || collected?.status !== "accepted")
    throw new TypeError("TASK_WORLD_PI_LIVE_OBSERVATION_INVALID")
  const workspace = snapshot.reservation.request.workspace
  const matches =
    scan !== "changed" && taskWorldBaseInventoryDigest(scan) === collected.files_digest
  const changes = matches ? taskWorldPiChanges(workspace.base_files, scan) : []
  const violations = taskWorldPiScopeViolations(changes, workspace)
  const payload = {
    schema: "goppi.task_world_pi_live_attempt_observation.v1" as const,
    attempt_id: snapshot.reservation.attempt_id,
    request_digest: snapshot.reservation.request_digest,
    receipt_digest: receipt.content_digest,
    collection_files_digest: collected.files_digest,
    collected_workspace: matches ? ("matches_collection" as const) : ("changed" as const),
    delta_status: !matches
      ? ("unavailable" as const)
      : changes.length === 0
        ? ("no_changes_observed" as const)
        : ("unattributed_workspace_delta" as const),
    changes,
    scope: !matches
      ? ("not_evaluated" as const)
      : violations.length === 0
        ? ("within_allowed_paths" as const)
        : ("scope_violation" as const),
    scope_violations: violations,
    attribution: "unattributed" as const,
  }
  return deepFreeze({
    ...payload,
    content_digest: calculateLengthPrefixedSha256([DOMAIN, canonicalJson(payload)]),
  })
}

/**
 * Verifies a stored live observation against its v6 journal by rebuilding it: its changes must
 * give, applied to the base roster, exactly the file inventory the accepted collection sealed.
 */
export function verifyTaskWorldPiLiveAttemptObservation(
  input: unknown,
  snapshot: DockerPiLiveSnapshot,
): TaskWorldPiLiveAttemptObservation {
  if (!isRecord(input) || !Array.isArray(input["changes"]))
    throw new TypeError("TASK_WORLD_PI_LIVE_OBSERVATION_INVALID")
  const base = snapshot.reservation.request.workspace.base_files
  let rebuilt: TaskWorldPiLiveAttemptObservation
  if (input["collected_workspace"] === "changed")
    rebuilt = sealTaskWorldPiLiveAttemptObservation(snapshot, "changed")
  else {
    const after: Readonly<{ path: string; after: TaskWorldPiFileChange["after"] }>[] = []
    for (const change of input["changes"]) {
      if (
        !isRecord(change) ||
        typeof change["path"] !== "string" ||
        !isSupportedTaskWorldPath(change["path"]) ||
        !validFileState(change["after"])
      )
        throw new TypeError("TASK_WORLD_PI_LIVE_OBSERVATION_INVALID")
      after.push({ path: change["path"], after: change["after"] })
    }
    rebuilt = sealTaskWorldPiLiveAttemptObservation(snapshot, taskWorldPiAfterFiles(base, after))
  }
  if (canonicalJson(input) !== canonicalJson(rebuilt))
    throw new TypeError("TASK_WORLD_PI_LIVE_OBSERVATION_INVALID")
  return rebuilt
}

function validFileState(value: unknown): value is TaskWorldPiFileChange["after"] {
  if (value === null) return true
  return (
    isRecord(value) &&
    Object.keys(value).length === 3 &&
    (value["mode"] === "100644" || value["mode"] === "100755") &&
    typeof value["sha256"] === "string" &&
    /^sha256:[a-f0-9]{64}$/u.test(value["sha256"]) &&
    Number.isSafeInteger(value["size_bytes"]) &&
    (value["size_bytes"] as number) >= 0
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    for (const nested of Object.values(value)) deepFreeze(nested)
    Object.freeze(value)
  }
  return value
}
