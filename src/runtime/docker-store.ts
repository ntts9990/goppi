import { createHash, randomUUID } from "node:crypto"
import { readlinkSync } from "node:fs"
import { hostname } from "node:os"
import { join } from "node:path"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import {
  DOCKER_CONTEXT_NAME_MAX_LENGTH,
  DOCKER_ENGINE_ID_MAX_LENGTH,
  isDockerDaemonIdentifier,
} from "../contracts/docker-daemon-binding.js"
import { TASK_WORLD_ACCEPTANCE_OUTPUT_LIMIT_BYTES } from "../contracts/task-world-acceptance.js"
import {
  type TaskWorldAttemptObservation,
  verifyTaskWorldAttemptObservation,
} from "../contracts/task-world-attempt-observation.js"
import { verifyTaskWorldDeltaAgainstBaseFiles } from "../contracts/task-world-delta.js"
import { TASK_WORLD_RESULT_PATH_LIMIT } from "../contracts/task-world-execution.js"
import { isSupportedTaskWorldPath } from "../contracts/task-world-path.js"
import {
  ensureIgnoreFile,
  ensurePrivateProjectDirectory,
  projectFileExists,
  readObservedProjectDirectory,
  readProjectFile,
  resolveOptionalProjectDirectoryWithIdentity,
  resolveProjectArtifactPath,
} from "../project/artifacts.js"
import { ProjectError, storageFailureMayClear } from "../project/errors.js"
import {
  writeImmutableProjectJson,
  writeImmutableProjectText,
} from "../project/immutable-artifacts.js"
import {
  assertStillMissing,
  canonicalProjectRoot,
  isMissing,
  type PrivateEntryIdentity,
  publishPrivateFileNoReplace,
  verifyPrivateDirectory,
} from "../project/private-filesystem.js"
import { type CapturedOutput, CapturedStream } from "./captured-stream.js"
import {
  type DockerCleanupState,
  type DockerContainerCreate,
  type DockerProcessReceipt,
  type DockerTerminalReason,
  isDockerTerminalReason,
  isSafeDockerAttemptId,
  type TaskWorldBaseFile,
  type TaskWorldDockerRequestV3,
  type TaskWorldDockerRequestV4,
  type TaskWorldPiDockerRequestV5,
  validateTaskWorldDockerRequestV3,
  validateTaskWorldDockerRequestV4,
  validateTaskWorldPiDockerRequestV5,
  verifyDockerProcessReceipt,
} from "./docker-contracts.js"
import {
  admitTaskWorldPiLiveRecord,
  candidateOutputReservation,
  type DockerPiLiveSnapshot,
  type DockerReservationV6,
  sealDockerBoundReservationV3,
  TASK_WORLD_PI_LIVE_CANDIDATE_OUTPUT,
  TASK_WORLD_PI_LIVE_EXCHANGE_MAX_BYTES,
  TASK_WORLD_PI_LIVE_LEDGER_MAX_BYTES,
  TASK_WORLD_PI_LIVE_RECORD_ARTIFACTS,
  type TaskWorldPiLiveExchangeRecord,
  type TaskWorldPiLiveRecordKey,
  taskWorldPiLiveGatewayCreateUnresolved,
  taskWorldPiLiveNames,
  taskWorldPiLiveReceiptReady,
  verifyDockerBoundReservationV3,
  verifyTaskWorldPiLiveJournal,
} from "./docker-pi-live-journal.js"
import { dockerContainerUserText, requestDockerUserNamespace } from "./docker-user-namespace.js"
import {
  serializeTaskWorldPiCandidateOutput,
  type TaskWorldPiCandidateOutput,
  type TaskWorldPiStdoutArrivals,
  taskWorldPiCandidateOutputMaxBytes,
  verifyTaskWorldPiCandidateOutput,
} from "./task-world-pi-candidate-output.js"
import {
  parseTaskWorldPiExchangeV2Slot,
  TASK_WORLD_PI_EXCHANGE_RAW_MAX_BYTES,
  TASK_WORLD_PI_EXCHANGE_TRANSPORT_MAX_BYTES,
  taskWorldPiExchangeV2RecordedSlot,
  taskWorldPiExchangeV2WithheldSlot,
} from "./task-world-pi-exchange-v2.js"
import {
  summarizeTaskWorldPiGatewayLedger,
  type TaskWorldPiLedgerSummary,
} from "./task-world-pi-gateway-source.js"
import {
  type TaskWorldPiBindingCheck,
  type TaskWorldPiPrecreateCheck,
  verifyTaskWorldPiPrecreateCheck,
} from "./task-world-pi-precreate-check.js"

export type DockerOwner = Readonly<{
  pid: number
  hostname: string
  instance_id: string
}>

type DockerRecoveryOwner = Readonly<{
  owner: DockerOwner
  pidNamespaceIdentity: string | null
}>

type DockerOwnerScopeRead = Readonly<{
  verified: boolean
  pidNamespaceIdentity: string | null
}>

type DockerOwnerScopeRecord = Readonly<{
  schema: "goppi.docker_owner_pid_namespace.v1"
  attempt_id: string
  owner_instance_id: string
  reservation_record_sha256: string
  pid_namespace_identity: string | null
  content_digest: string
}>

const DOCKER_OWNER_SCOPE_ARTIFACT = "01-owner-pid-namespace.json"

export type DockerDaemonBinding = Readonly<{
  context_name: string
  engine_id: string
}>

export type DockerBoundReservation = Readonly<{
  schema: "goppi.docker_attempt_reservation_bound.v1"
  reservation: DockerReservation
  daemon_binding: DockerDaemonBinding
  content_digest: string
}>

export const TASK_WORLD_ATTEMPT_RUN_OBSERVATION_PROFILE =
  "task_world_attempt_run_observation.v1" as const
export const TASK_WORLD_ATTEMPT_RUN_OBSERVATION_PROFILE_V2 =
  "task_world_attempt_run_observation.v2" as const
export const TASK_WORLD_CALIBRATION_PRE_MOUNT_PROFILE =
  "task_world_calibration_pre_mount_closure.v1" as const

export type DockerJournalProfile =
  | typeof TASK_WORLD_ATTEMPT_RUN_OBSERVATION_PROFILE
  | typeof TASK_WORLD_ATTEMPT_RUN_OBSERVATION_PROFILE_V2
  | typeof TASK_WORLD_CALIBRATION_PRE_MOUNT_PROFILE

export function dockerJournalRequiresRunObservation(profile: DockerJournalProfile | null): boolean {
  return (
    profile === TASK_WORLD_ATTEMPT_RUN_OBSERVATION_PROFILE ||
    profile === TASK_WORLD_ATTEMPT_RUN_OBSERVATION_PROFILE_V2
  )
}

export function dockerJournalAllowsPreMountUnknown(profile: DockerJournalProfile | null): boolean {
  return (
    profile === TASK_WORLD_ATTEMPT_RUN_OBSERVATION_PROFILE_V2 ||
    profile === TASK_WORLD_CALIBRATION_PRE_MOUNT_PROFILE
  )
}

export function dockerJournalUsesBoundRecovery(profile: DockerJournalProfile | null): boolean {
  return (
    profile === TASK_WORLD_ATTEMPT_RUN_OBSERVATION_PROFILE ||
    profile === TASK_WORLD_ATTEMPT_RUN_OBSERVATION_PROFILE_V2 ||
    profile === TASK_WORLD_CALIBRATION_PRE_MOUNT_PROFILE
  )
}

export function dockerJournalReadsReceiptBeforeRecovery(
  profile: DockerJournalProfile | null,
): boolean {
  return (
    profile === TASK_WORLD_ATTEMPT_RUN_OBSERVATION_PROFILE_V2 ||
    profile === TASK_WORLD_CALIBRATION_PRE_MOUNT_PROFILE
  )
}

export type DockerBoundReservationV2 = Readonly<{
  schema: "goppi.docker_attempt_reservation_bound.v2"
  reservation: DockerReservationV4
  daemon_binding: DockerDaemonBinding
  journal_profile: DockerJournalProfile
  content_digest: string
}>

/**
 * Why a v1/v2 attempt's container never started (`27`), written before its terminal record so the
 * journal alone names the step that stopped it: the look after the create, the event watcher that
 * gates the start, or the attached start Docker never reported. It keeps codes, never Docker's text:
 * `event` is the watcher's report before the start, `cli_end` and `exit_code` how the failing Docker
 * CLI call ended, and `code` the look's unavailable code or the CLI's spawn error code.
 */
export type DockerUnstartedCause = Readonly<{
  schema: "goppi.docker_unstarted_cause.v1"
  step: "look" | "event_watch" | "attached_start"
  reason: (typeof DOCKER_UNSTARTED_REASONS)[number]
  event: "start" | "die" | "destroy" | "ended" | null
  cli_end: (typeof DOCKER_CLI_ENDS)[number] | null
  exit_code: number | null
  code: string | null
}>

/**
 * A `27` that could not be journaled (`28`): its step and reason, and the write's failure code. It
 * leaves the attempt's observed end and receipt as they are.
 */
export type DockerUnstartedCauseUnrecorded = Readonly<{
  schema: "goppi.docker_unstarted_cause_unrecorded.v1"
  step: DockerUnstartedCause["step"]
  reason: DockerUnstartedCause["reason"]
  code: string
}>

export const DOCKER_UNSTARTED_REASONS = [
  "container_missing",
  "inspect_unavailable",
  "creation_time_unknown",
  "caller_stopped",
  "watcher_ended_before_create",
  "create_event_not_seen",
  "watcher_reported_first",
  "start_not_reported",
] as const
/** How a Docker CLI call ended (`DockerCliResult["kind"]`). */
export const DOCKER_CLI_ENDS = [
  "completed",
  "timeout",
  "aborted",
  "output_limit",
  "stdin_error",
  "spawn_error",
] as const
/** A stable failure code: an upper-case name, never message text or a path. */
export const DOCKER_UNSTARTED_CODE = /^[A-Z][A-Z0-9_]{1,95}$/

export type DockerRunObservedState =
  | Readonly<{
      state: "started"
      basis: "docker_start_event" | "container_state_started"
    }>
  | Readonly<{
      state: "closed_without_start"
      basis: "start_not_issued_and_absent" | "start_failed_and_absent"
    }>
  | Readonly<{ state: "unknown"; basis: "start_status_unresolved" }>

export type DockerRunObserved = Readonly<{
  schema: "goppi.docker_run_observed.v1"
  attempt_id: string
  request_digest: string
  reservation_envelope_digest: string
  container_id: string | null
  image_id: string | null
  writer_kind: "reservation_owner" | "recovery_owner"
  writer_owner_instance_id: string
  recovery_generation?: number
  recovery_reservation_digest?: string
  state: DockerRunObservedState["state"]
  basis: DockerRunObservedState["basis"]
  content_digest: string
}>

export type DockerReservationPublishGuard = () => Promise<boolean>

/**
 * This process's host name, read once: the owner it records, every owner judgment it makes and the
 * host authorization records (task-world-host-authorization-store.ts) use this one value, so a host
 * renamed while it runs cannot be the recorded host to one judgment and another host to the next.
 */
export const PROCESS_HOST = hostname()
export const PROCESS_PID_NAMESPACE_IDENTITY = readProcessPidNamespaceIdentity()

function ownerScopeMatchesCurrent(input: DockerOwnerScopeRead): boolean {
  return (
    input.verified &&
    (process.platform !== "linux" ||
      (PROCESS_PID_NAMESPACE_IDENTITY !== null &&
        input.pidNamespaceIdentity === PROCESS_PID_NAMESPACE_IDENTITY))
  )
}

function readProcessPidNamespaceIdentity(): string | null {
  if (process.platform !== "linux") return null
  try {
    return readlinkSync("/proc/self/ns/pid")
  } catch {
    return null
  }
}

// The fixed diagnostic has exactly two bounded path changes; reject before JSON parsing.
const TASK_WORLD_OBSERVATION_MAX_BYTES = 256 * 1024
// A stored record holds a v4 run's raw output, at most its request's cap, as base64 (v2), four
// bytes for three, or as JSON-escaped text (v1), at most six bytes for one.
const CALIBRATION_OUTPUT_MAX_BYTES = 6 * TASK_WORLD_ACCEPTANCE_OUTPUT_LIMIT_BYTES + 1024

export type DockerReservationV1 = Readonly<{
  schema: "goppi.docker_attempt_reservation.v1"
  attempt_id: string
  request_digest: string
  image_repo_digest: string
  image_id: string
  platform: string
  architecture: string
  container_name: string
  project_scope_id: string
  owner: DockerOwner
}>

export type DockerReservationV3 = Omit<DockerReservationV1, "schema"> &
  Readonly<{
    schema: "goppi.docker_attempt_reservation.v3"
    request: TaskWorldDockerRequestV3
  }>

export type DockerReservationV4 = Omit<DockerReservationV1, "schema"> &
  Readonly<{
    schema: "goppi.docker_attempt_reservation.v4"
    request: TaskWorldDockerRequestV4
  }>

/** The main image and container fields describe the Pi candidate; the gateway is separate. */
export type DockerReservationV5 = Omit<DockerReservationV1, "schema"> &
  Readonly<{
    schema: "goppi.docker_attempt_reservation.v5"
    request: TaskWorldPiDockerRequestV5
    gateway: Readonly<{ image_repo_digest: string; image_id: string; container_name: string }>
    volume_name: string
    collector_name: string
  }>

export type DockerReservation =
  | DockerReservationV1
  | DockerReservationV3
  | DockerReservationV4
  | DockerReservationV5

export type TaskWorldPiMountCheckpoint = Readonly<{
  schema: "goppi.task_world_pi_mount_checked.v1"
  container_id: string
  workspace_source: string
  workspace_target: "/work"
  workspace_rw: true
  controls_source: string
  controls_target: "/goppi/controls"
  controls_rw: false
  volume_name: string
  volume_target: "/goppi/gateway"
  volume_rw: false
  git_tmpfs: "ro,nosuid,nodev,size=1048576,mode=0555"
  user: string
  network: "none"
  readonly_rootfs: true
  memory_bytes: number
  nano_cpus: number
  pids: number
  content_digest: string
}>

export type TaskWorldPiVolumeCreated = Readonly<{
  schema: "goppi.task_world_pi_volume_created.v1"
  volume_name: string
}>

export type TaskWorldPiGatewayCreated = Readonly<{
  schema: "goppi.task_world_pi_gateway_created.v1"
  container_id: string
  container_name: string
  image_id: string
}>

export type TaskWorldPiGatewayCheck = Readonly<{
  schema: "goppi.task_world_pi_gateway_checked.v1"
  container_id: string
  volume_name: string
  volume_target: "/goppi/gateway"
  volume_rw: true
  user: "0:0"
  network: "none"
  readonly_rootfs: true
  cap_add: "CHOWN"
  memory_bytes: number
  nano_cpus: number
  pids: number
  source_digest: string
  content_digest: string
}>

export type TaskWorldPiGatewayStartIntent = Readonly<{
  schema: "goppi.task_world_pi_gateway_start_intended.v1"
  owner_instance_id: string
}>

export type {
  TaskWorldPiBindingCheck,
  TaskWorldPiPrecreateCheck,
} from "./task-world-pi-precreate-check.js"

/**
 * `labels_only`: every attempt label and the owner instance match, but the container name or
 * image does not (for example after `docker rename`). Cleanup proceeds and records it.
 */
export type TaskWorldPiOwnership = "exact" | "labels_only" | "absent"

export type TaskWorldPiGatewayTerminalV1 = Readonly<{
  schema: "goppi.task_world_pi_gateway_terminal.v1"
  container_id: string
  state: "killed" | "exited_before_kill" | "never_started" | "missing"
  ownership: TaskWorldPiOwnership
  exit_code: number | null
  oom_killed: boolean
  observed_started_at: string | null
  observed_finished_at: string | null
}>

export type TaskWorldPiGatewayTerminalV2 = Omit<TaskWorldPiGatewayTerminalV1, "schema"> &
  Readonly<{
    schema: "goppi.task_world_pi_gateway_terminal.v2"
    end_disposition: "observed_stopped" | "removed_now" | "already_missing"
  }>

export type TaskWorldPiGatewayTerminal = TaskWorldPiGatewayTerminalV1 | TaskWorldPiGatewayTerminalV2

/** Deterministic collection failures; transient ones leave `46` unwritten for a retry. */
export type TaskWorldPiLedgerUnavailableReason =
  | "ledger_too_large"
  | "ledger_unreadable"
  | "ledger_encoding_invalid"
  | "collector_rejected"
  | "volume_missing"

export type TaskWorldPiExchangeMissingReason =
  | "request_commit_failed"
  | "request_not_forwarded"
  | "response_commit_failed"
  | "response_unavailable_after_recovery"
  | "exchange_budget_exceeded"

export type TaskWorldPiExchangeUnavailableReason =
  | "exchange_missing"
  | "exchange_unreadable"
  | "exchange_conflict"
  | "collector_rejected"

export type TaskWorldPiExchangeSide =
  | Readonly<{ state: "recorded"; base64: string; size_bytes: number; sha256: string }>
  | Readonly<{ state: "withheld"; reason: "credential_detected"; sha256: string }>
  | Readonly<{ state: "missing"; reason: TaskWorldPiExchangeMissingReason }>

export type TaskWorldPiExchangeRecord = Readonly<{
  schema: "goppi.task_world_pi_gateway_exchange.v2"
  attempt_id: string
  request_digest: string
  status: "collected" | "unavailable"
  reason: TaskWorldPiExchangeUnavailableReason | null
  empty_reason: "gateway_not_started" | null
  slots: readonly Readonly<{
    request: number
    request_side: TaskWorldPiExchangeSide
    response_side: TaskWorldPiExchangeSide
  }>[]
  content_digest: string
}>

export type TaskWorldPiCandidateOutputCitation =
  | Readonly<{
      artifact: "25-candidate-output.json"
      state: "recorded" | "withheld"
      content_digest: string
    }>
  | Readonly<{
      artifact: "25-candidate-output.json"
      state: "missing"
      reason: "candidate_not_started" | "output_unavailable_after_recovery"
      content_digest: null
    }>

export type TaskWorldPiExchangeCitation = Readonly<{
  artifact: "47-gateway-exchange.json"
  status: "collected" | "unavailable"
  reason: TaskWorldPiExchangeUnavailableReason | null
  content_digest: string
}>

/** Exact ledger bytes from the read-only collector; counts are derived, never declared. */
export type TaskWorldPiLedgerRecordV1 = Readonly<{
  schema: "goppi.task_world_pi_gateway_ledger.v1"
  attempt_id: string
  request_digest: string
  status: "collected" | "absent" | "unavailable"
  reason:
    | null
    | "ledger_invalid"
    | "gateway_not_started"
    | "ledger_missing"
    | TaskWorldPiLedgerUnavailableReason
  sha256: string | null
  size_bytes: number | null
  text: string | null
  summary: TaskWorldPiLedgerSummary | null
  content_digest: string
}>

export type TaskWorldPiLedgerRecordV2 = Readonly<
  Omit<TaskWorldPiLedgerRecordV1, "schema" | "content_digest"> & {
    schema: "goppi.task_world_pi_gateway_ledger.v2"
    exchange: TaskWorldPiExchangeCitation
    candidate_output: TaskWorldPiCandidateOutputCitation
    content_digest: string
  }
>

export type TaskWorldPiLedgerRecord = TaskWorldPiLedgerRecordV1 | TaskWorldPiLedgerRecordV2

export type TaskWorldPiGatewayCleanupV1 = Readonly<{
  schema: "goppi.task_world_pi_gateway_cleaned.v1"
  container_id: string | null
  ownership: TaskWorldPiOwnership
}>

export type TaskWorldPiGatewayCleanupV2 = Readonly<{
  schema: "goppi.task_world_pi_gateway_cleaned.v2"
  container_id: string | null
  disposition: "removed_now" | "already_missing" | "not_created"
  ownership: TaskWorldPiOwnership
  source: "cleanup" | "terminal"
}>

export type TaskWorldPiGatewayCleanup = TaskWorldPiGatewayCleanupV1 | TaskWorldPiGatewayCleanupV2

/** Written only when the journaled candidate was killed or removed under label-only ownership. */
export type TaskWorldPiCandidateOwnership = Readonly<{
  schema: "goppi.task_world_pi_candidate_ownership.v1"
  container_id: string
  ownership: "labels_only"
}>

/** Final volume disposition; `retained_for_operator` follows a sealed ledger failure. */
export type TaskWorldPiVolumeRemoval = Readonly<{
  schema: "goppi.task_world_pi_volume_removed.v1"
  volume_name: string
  state: "removed" | "not_created" | "missing" | "retained_for_operator"
}>

export type TaskWorldPiPodRecord =
  | TaskWorldPiVolumeCreated
  | TaskWorldPiGatewayCreated
  | TaskWorldPiGatewayCheck
  | TaskWorldPiGatewayStartIntent
  | TaskWorldPiPrecreateCheck
  | TaskWorldPiGatewayTerminal
  | TaskWorldPiExchangeRecord
  | TaskWorldPiLedgerRecord
  | TaskWorldPiGatewayCleanup
  | TaskWorldPiCandidateOwnership
  | TaskWorldPiVolumeRemoval

export type TaskWorldPiPodJournal = Readonly<{
  volume: TaskWorldPiVolumeCreated | null
  gateway: TaskWorldPiGatewayCreated | null
  gatewayCheck: TaskWorldPiGatewayCheck | null
  gatewayStartIntent: TaskWorldPiGatewayStartIntent | null
  precreateCheck: TaskWorldPiPrecreateCheck | null
  gatewayTerminal: TaskWorldPiGatewayTerminal | null
  exchange: TaskWorldPiExchangeRecord | null
  ledger: TaskWorldPiLedgerRecord | null
  gatewayCleanup: TaskWorldPiGatewayCleanup | null
  candidateOwnership: TaskWorldPiCandidateOwnership | null
  volumeRemoval: TaskWorldPiVolumeRemoval | null
  /** Mirrors the shared candidate `50-container-cleaned.json` marker. */
  candidateCleaned: boolean
}>

export type TaskWorldPiFileState = Readonly<{
  mode: "100644" | "100755"
  sha256: string
  size_bytes: number
}>

export type TaskWorldPiFileChange = Readonly<{
  path: string
  operation: "add" | "modify" | "delete"
  before: TaskWorldPiFileState | null
  after: TaskWorldPiFileState | null
}>

export type TaskWorldPiScanFailure =
  | "workspace_invalid"
  | "unsupported_tree_entry"
  | "resource_limit"
  | "workspace_read_failed"
export type TaskWorldPiDeltaUnavailableReason =
  | TaskWorldPiScanFailure
  | "workspace_identity_changed"
  | "workspace_missing"
  | "change_limit_exceeded"

/** Post-cleanup workspace delta. It is unattributed: no agent or model authorship is claimed. */
export type TaskWorldPiAttemptObservationV1 = Readonly<{
  schema: "goppi.task_world_pi_attempt_observation.v1"
  attempt_id: string
  request_digest: string
  receipt_digest: string
  termination_reason: DockerTerminalReason
  ledger_digest: string | null
  workspace_identity: "unchanged" | "changed" | "unavailable"
  workspace_identity_after: Readonly<{ dev: string; ino: string }> | null
  binding_check: TaskWorldPiBindingCheck
  delta_status: "no_changes_observed" | "unattributed_workspace_delta" | "unavailable"
  delta_unavailable_reason: Exclude<
    TaskWorldPiDeltaUnavailableReason,
    "change_limit_exceeded"
  > | null
  changes: readonly TaskWorldPiFileChange[]
  scope: "within_allowed_paths" | "scope_violation" | "not_evaluated"
  scope_violations: readonly string[]
  provider_contact: Readonly<{
    profile: "fixture_v1"
    external_provider: "none"
    ledger_status: "collected" | "absent" | "unavailable" | "not_created"
    prepared_responses: number | null
    pi_receipt: "not_observed"
  }>
  attribution: "unattributed"
  agent_execution: "pi_process_receipt_only"
  model_execution: "not_performed_fixture_provider"
  content_digest: string
}>

/** A bounded exceptional observation for a full scan larger than the task result can present. */
export type TaskWorldPiAttemptObservationV2 = Readonly<
  Omit<
    TaskWorldPiAttemptObservationV1,
    | "schema"
    | "delta_status"
    | "delta_unavailable_reason"
    | "changes"
    | "scope"
    | "scope_violations"
    | "content_digest"
  > & {
    schema: "goppi.task_world_pi_attempt_observation.v2"
    delta_status: "unavailable"
    delta_unavailable_reason: "change_limit_exceeded"
    changes: readonly []
    changes_total: number
    scope: "scope_violation"
    scope_violations: readonly [string]
    scope_violations_total: number
    scope_violation_witness: TaskWorldPiFileChange
    content_digest: string
  }
>

export type TaskWorldPiAttemptObservation =
  | TaskWorldPiAttemptObservationV1
  | TaskWorldPiAttemptObservationV2

/**
 * A v5 candidate's stored streams as its receipt vouches for them, which the result's
 * `attempt_trace.candidate_output` reports: `recorded` with their bytes, `withheld` when they held
 * an attempt credential (digests only), each with the digest naming the record; `not_recorded`
 * when the receipt vouches for streams no `25` keeps (a journal written before it existed);
 * `not_available` when no receipt vouches for streams and none are kept, as for an attempt that
 * never started, ended unobserved, was recovered, or still runs before its `25`; `not_vouched` when
 * a `25` exists that no receipt vouches for, as while its owner runs between `25` and `30` or after
 * it stopped there; and `invalid` when the record or its journal fails verification or names other
 * bytes than the receipt.
 */
export type TaskWorldPiCandidateOutputReading =
  | (Readonly<{ kind: "recorded"; output: CapturedOutput; content_digest: string }> &
      TaskWorldPiStdoutArrivals)
  | Readonly<{
      kind: "withheld"
      reason: "credential_detected" | "scan_failed"
      content_digest: string
    }>
  | Readonly<{ kind: "not_recorded" | "not_available" | "not_vouched" | "invalid" }>

/** A fixture (v5 profile v2) or a live (v6) attempt's exchange, as its journal sealed it. */
export type TaskWorldPiGatewayExchangeReading =
  | Readonly<{ kind: "not_recorded" }>
  | Readonly<{ kind: "pending"; missing: "exchange" | "ledger" | "receipt" }>
  | Readonly<{
      kind: "collected" | "unavailable"
      record: TaskWorldPiExchangeRecord | TaskWorldPiLiveExchangeRecord
    }>
  | Readonly<{ kind: "invalid" }>

export type TaskWorldMountCheckpoint = Readonly<{
  schema: "goppi.task_world_mount_checked.v1"
  container_id: string
  source: string
  target: "/work"
  rw: true
  git_tmpfs: "ro,nosuid,nodev,size=1048576,mode=0555"
  user: string
  network: "none"
  readonly_rootfs: true
  memory_bytes: number
  nano_cpus: number
  pids: number
  content_digest: string
}>

export type TaskWorldCalibrationMountCheckpoint = Readonly<{
  schema: "goppi.task_world_calibration_mount_checked.v1"
  container_id: string
  workspace_source: string
  workspace_target: "/work"
  workspace_rw: false
  test_source: string
  /** The request's script target: the hidden test, or an isolated-judge test's exercise. */
  test_target: "/goppi/acceptance/test.mjs" | "/goppi/exercise.mjs"
  test_rw: false
  git_tmpfs: "ro,nosuid,nodev,size=1048576,mode=0555"
  user: "65532:65532"
  network: "none"
  readonly_rootfs: true
  memory_bytes: number
  nano_cpus: number
  pids: number
  content_digest: string
}>

export type TaskWorldCalibrationInputCheck = Readonly<{
  schema: "goppi.task_world_calibration_input_check.v1"
  attempt_id: string
  request_digest: string
  mount_check_digest: string
  receipt_digest: string
  status:
    | "matches_request"
    | "workspace_changed"
    | "test_changed"
    | "marker_missing"
    | "input_unverified"
  content_digest: string
}>

export type DockerContainerCheckpoint = Readonly<{
  schema: "goppi.docker_container_created.v1"
  container_id: string
  container_name: string
  image_id: string
}>

/** An immutable intent written before a v1/v2 `docker create` may be sent. */
export type DockerContainerCreateIntent = Readonly<{
  schema: "goppi.docker_container_create_intent.v1"
  attempt_id: string
  request_digest: string
  owner_instance_id: string
  reservation_envelope_digest: string
  daemon_binding: DockerDaemonBinding
  ordinal: 1 | 2
  content_digest: string
}>

/** v1/v2 create outcome stays beside the journal so strict receipt v1 bytes remain unchanged. */
export type DockerContainerCreateOutcome = Readonly<{
  schema: "goppi.docker_container_create_outcome.v1"
  attempt_id: string
  request_digest: string
  owner_instance_id: string
  reservation_envelope_digest: string
  daemon_binding: DockerDaemonBinding
  container_id: string
  calls: 1 | 2 | null
  adopted: boolean
  content_digest: string
}>

export type DockerContainerCreateOutcomeInput = Readonly<{
  container_id: string
  calls: DockerContainerCreate["calls"]
  adopted: boolean
}>

/** The reader retains the former two-intent journal shape; current writers dispatch at most one. */
export const DOCKER_CONTAINER_CREATE_INTENTS_MAX = 2
const DOCKER_CONTAINER_CREATE_INTENTS_WRITE_MAX = 1

export type DockerAttemptSnapshot = Readonly<{
  reservation: DockerReservation
  /** Verified attempt-local owner scope; absent/false keeps the journal readable but non-writable. */
  ownerPidNamespaceIdentity?: string | null
  ownerScopeVerified?: boolean
  /** Null only for historical direct reservations written before daemon binding existed. */
  daemonBinding: DockerDaemonBinding | null
  journalProfile: DockerJournalProfile | null
  reservationEnvelopeDigest: string | null
  /** Calls that may have been sent; a crash after an intent leaves dispatch status unknown. */
  containerCreateIntents: readonly DockerContainerCreateIntent[]
  /** Owner-bound create outcome; absent for historical runs or confirmed no-create refusals. */
  containerCreateOutcome: DockerContainerCreateOutcome | null
  container: DockerContainerCheckpoint | null
  mountCheck:
    | TaskWorldMountCheckpoint
    | TaskWorldCalibrationMountCheckpoint
    | TaskWorldPiMountCheckpoint
    | null
  calibrationInputCheck: TaskWorldCalibrationInputCheck | null
  startIntended: boolean
  runObserved: DockerRunObserved | null
  terminalObserved: DockerProcessReceipt | null
  receipt: DockerProcessReceipt | null
  /** For v5, `removed` additionally requires the gateway and socket volume cleanup records. */
  cleanup: DockerCleanupState
  /** Present only for a v5 reservation. */
  pod?: TaskWorldPiPodJournal
}>

export type DockerEvidenceRecordDigest = Readonly<{
  path: string
  state: "present" | "absent" | "invalid" | "unreadable"
  sha256: string | null
}>

export type DockerEvidenceNamespaceIdentity = Readonly<{
  docker_attempts: Readonly<{ dev: string; ino: string }> | null
  attempt: Readonly<{ dev: string; ino: string }> | null
}>

export type DockerEvidenceArtifactRead<T> = Readonly<
  | { state: "present"; value: T; sha256: string }
  | { state: "absent"; value: null; sha256: null }
  | { state: "invalid" | "unreadable"; value: null; sha256: null }
>

export type DockerEvidenceArtifacts = Readonly<{
  calibration_output: DockerEvidenceArtifactRead<CapturedOutput>
  task_world_observation: DockerEvidenceArtifactRead<TaskWorldAttemptObservation>
  task_world_pi_observation: DockerEvidenceArtifactRead<TaskWorldPiAttemptObservation>
  pi_candidate_output: DockerEvidenceArtifactRead<TaskWorldPiCandidateOutputReading>
}>

type DockerEvidenceArtifactBuilder = {
  -readonly [Key in keyof DockerEvidenceArtifacts]?: DockerEvidenceArtifacts[Key]
}

const dockerEvidenceReadBrand: unique symbol = Symbol("dockerEvidenceRead")

/**
 * One issuing reader's verified as-of snapshot. A later path rewrite leaves this value historical;
 * current-path judgments require a fresh evidence read. The digest binds bytes, not a same-user
 * producer identity.
 */
export type DockerEvidenceRead<T> = Readonly<
  | {
      [dockerEvidenceReadBrand]: true
      kind: "present"
      attempt_id: string
      project_scope_id: string
      value: T
      snapshot_digest: string
      namespace_identity: DockerEvidenceNamespaceIdentity
      record_digests: readonly DockerEvidenceRecordDigest[]
      artifacts: DockerEvidenceArtifacts
    }
  | {
      [dockerEvidenceReadBrand]: true
      kind: "absent"
      attempt_id: string
      project_scope_id: string
      value: null
      snapshot_digest: string
      namespace_identity: DockerEvidenceNamespaceIdentity
      record_digests: readonly DockerEvidenceRecordDigest[]
      artifacts: DockerEvidenceArtifacts
    }
>

/** Output in one verified v4 journal session, or the legacy reader's unavailable state. */
export type TaskWorldCalibrationEvidenceOutput = CapturedOutput | null | "unreadable"

/**
 * Projects a captured artifact only when that same journal receipt vouches for its exact streams.
 * `inspectEvidence` also captures raw bytes for a start failure; those bytes are not process output
 * when the receipt says output was unavailable. A missing, invalid, or mismatched vouched artifact
 * is permanently unreadable, while a captured storage failure remains retryable.
 */
export function taskWorldCalibrationOutputFromEvidence(
  evidence: DockerEvidenceRead<DockerAttemptSnapshot>,
): TaskWorldCalibrationEvidenceOutput {
  if (evidence.kind !== "present") return "unreadable"

  const receipt = evidence.value.receipt
  if (receipt?.output_available !== true) return null

  const output = evidence.artifacts.calibration_output
  if (output.state === "unreadable") throw new TypeError("TASK_WORLD_CALIBRATION_OUTPUT_RETRYABLE")
  if (output.state !== "present") return "unreadable"
  if (
    output.value.stdout.digest("stdout") !== receipt.stdout_digest ||
    output.value.stderr.digest("stderr") !== receipt.stderr_digest
  )
    return "unreadable"
  return output.value
}

type DockerEvidenceCaptureRecord = Readonly<{
  state: "present" | "absent" | "invalid" | "unreadable"
  sha256: string | null
}>

type DockerEvidenceCapture = {
  records: Map<string, DockerEvidenceCaptureRecord>
  artifacts: DockerEvidenceArtifactBuilder
}

function captureDockerEvidenceText(
  capture: DockerEvidenceCapture | undefined,
  path: string,
  text: string | null,
): void {
  if (capture === undefined) return
  const record: DockerEvidenceCaptureRecord =
    text === null
      ? { state: "absent", sha256: null }
      : {
          state: "present",
          sha256: `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`,
        }
  const previous = capture.records.get(path)
  if (
    previous !== undefined &&
    (previous.state !== record.state || previous.sha256 !== record.sha256)
  )
    throw new TypeError("DOCKER_EVIDENCE_CHANGED_DURING_READ")
  capture.records.set(path, record)
}

function markDockerEvidencePath(
  capture: DockerEvidenceCapture | undefined,
  path: string,
  state: "invalid" | "unreadable",
): void {
  if (capture === undefined) return
  const previous = capture.records.get(path)
  capture.records.set(path, { state, sha256: previous?.sha256 ?? null })
}

function evidenceArtifact<T>(
  capture: DockerEvidenceCapture,
  path: string,
  value: T | null,
  failure?: "invalid" | "unreadable",
): DockerEvidenceArtifactRead<Exclude<T, null>> {
  const record = capture.records.get(path)
  if (failure !== undefined) return Object.freeze({ state: failure, value: null, sha256: null })
  if (value === null) return Object.freeze({ state: "absent", value: null, sha256: null })
  if (record?.state !== "present" || record.sha256 === null)
    return Object.freeze({ state: "unreadable", value: null, sha256: null })
  return Object.freeze({
    state: "present",
    value: freezeDockerEvidenceValue(value) as Exclude<T, null>,
    sha256: record.sha256,
  })
}

function freezeDockerEvidenceValue<T>(value: T): T {
  if (value === null || typeof value !== "object") return value
  if (Array.isArray(value)) {
    for (const entry of value) freezeDockerEvidenceValue(entry)
    return Object.freeze(value) as T
  }
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return value
  for (const entry of Object.values(value)) freezeDockerEvidenceValue(entry)
  return Object.freeze(value)
}

function dockerEvidenceNamespaceIdentity(
  parent: PrivateEntryIdentity | undefined,
  attempt: PrivateEntryIdentity | undefined,
): DockerEvidenceNamespaceIdentity {
  const value = (identity: PrivateEntryIdentity | undefined) =>
    identity === undefined
      ? null
      : Object.freeze({ dev: identity.dev.toString(), ino: identity.ino.toString() })
  return Object.freeze({ docker_attempts: value(parent), attempt: value(attempt) })
}

function dockerEvidenceRecordDigests(
  capture: DockerEvidenceCapture,
): readonly DockerEvidenceRecordDigest[] {
  return Object.freeze(
    [...capture.records.entries()]
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([path, record]) => Object.freeze({ path, ...record })),
  )
}

function dockerEvidenceSnapshotDigest(
  input: Readonly<{
    attemptId: string
    projectScopeId: string
    namespaceIdentity: DockerEvidenceNamespaceIdentity
    recordDigests: readonly DockerEvidenceRecordDigest[]
  }>,
): string {
  return calculateLengthPrefixedSha256([
    "goppi:docker-evidence-snapshot:v1",
    input.attemptId,
    input.projectScopeId,
    canonicalJson(input.namespaceIdentity),
    ...input.recordDigests.flatMap((record) => [record.path, record.state, record.sha256 ?? ""]),
  ])
}

function emptyDockerEvidenceArtifacts(): DockerEvidenceArtifacts {
  const absent = Object.freeze({ state: "absent" as const, value: null, sha256: null })
  return Object.freeze({
    calibration_output: absent,
    task_world_observation: absent,
    task_world_pi_observation: absent,
    pi_candidate_output: absent,
  })
}

function dockerEvidenceArtifactFailure(
  capture: DockerEvidenceCapture,
  path: string,
  cause: unknown,
): "invalid" | "unreadable" {
  const state = storageFailureMayClear(cause) ? "unreadable" : "invalid"
  markDockerEvidencePath(capture, path, state)
  return state
}

export type DockerReservationEnvelope = Readonly<{
  reservation: DockerReservation
  daemonBinding: DockerDaemonBinding | null
  journalProfile: DockerJournalProfile | null
  reservationEnvelopeDigest: string | null
  ownerPidNamespaceIdentity?: string | null
  ownerScopeVerified?: boolean
}>

const LIVE_GATEWAY_RECONCILIATION_ARTIFACTS = {
  create_unconfirmed: "07-gateway-create-unconfirmed.json",
  create_rejected: "07-gateway-create-rejected.json",
  recovery_missing: "56-gateway-recovery-missing.json",
} as const
type LiveGatewayReconciliation = keyof typeof LIVE_GATEWAY_RECONCILIATION_ARTIFACTS

function liveGatewayReconciliationRecord(state: LiveGatewayReconciliation) {
  return { schema: "goppi.task_world_pi_live_gateway_reconciliation.v1", state }
}

export type DockerAttemptStore = Readonly<{
  owner: DockerOwner
  projectScopeId: string
  reserve(
    input: Omit<DockerReservationV1, "schema" | "owner">,
    daemonBinding?: DockerDaemonBinding,
    publishGuard?: DockerReservationPublishGuard,
  ): Promise<
    | Readonly<{ kind: "reserved"; reservation: DockerReservationV1 }>
    | Readonly<{ kind: "existing"; snapshot: DockerAttemptSnapshot }>
  >
  reserveTaskWorld(
    input: Omit<DockerReservationV3, "schema" | "owner">,
    daemonBinding?: DockerDaemonBinding,
    publishGuard?: DockerReservationPublishGuard,
  ): Promise<
    | Readonly<{ kind: "reserved"; reservation: DockerReservationV3 }>
    | Readonly<{ kind: "existing"; snapshot: DockerAttemptSnapshot }>
  >
  reserveTaskWorldCalibration(
    input: Omit<DockerReservationV4, "schema" | "owner">,
    daemonBinding?: DockerDaemonBinding,
    publishGuard?: DockerReservationPublishGuard,
  ): Promise<
    | Readonly<{ kind: "reserved"; reservation: DockerReservationV4 }>
    | Readonly<{ kind: "existing"; snapshot: DockerAttemptSnapshot }>
  >
  reserveTaskWorldPi(
    input: Omit<DockerReservationV5, "schema" | "owner">,
    daemonBinding?: DockerDaemonBinding,
    publishGuard?: DockerReservationPublishGuard,
  ): Promise<
    | Readonly<{ kind: "reserved"; reservation: DockerReservationV5 }>
    | Readonly<{ kind: "existing"; snapshot: DockerAttemptSnapshot }>
  >
  /**
   * Publishes a v6 live reservation inside bound envelope v3, always daemon-bound. An existing v6
   * journal is answered as `existing`; a v1-v5 journal under the same attempt ID as `foreign`.
   */
  reserveTaskWorldPiLive(
    input: Omit<DockerReservationV6, "schema" | "owner" | "names">,
    daemonBinding: DockerDaemonBinding,
    publishGuard: DockerReservationPublishGuard,
  ): Promise<
    | Readonly<{ kind: "reserved"; reservation: DockerReservationV6 }>
    | Readonly<{ kind: "existing"; snapshot: DockerPiLiveSnapshot }>
    | Readonly<{ kind: "foreign" }>
  >
  /**
   * The one reader of a v6 journal (`docker-pi-live-journal.ts`); null when the attempt has none.
   * A v1-v5 journal throws `DOCKER_RESERVATION_PROFILE_MISMATCH`, just as `inspect` refuses v6.
   */
  inspectTaskWorldPiLive(attemptId: string): Promise<DockerPiLiveSnapshot | null>
  /** Re-reads a new v6 journal immediately before its first Docker resource mutation. */
  confirmTaskWorldPiLiveFirstMutation(
    attemptId: string,
    reservation: DockerReservationV6,
    daemonBinding: DockerDaemonBinding,
  ): Promise<boolean>
  /** Publishes one v6 record after the journal admits it in order. */
  persistTaskWorldPiLiveRecord(
    attemptId: string,
    key: TaskWorldPiLiveRecordKey,
    record: unknown,
  ): Promise<void>
  /** Records a create failure or a recovery lookup that did not find its gateway. */
  persistTaskWorldPiLiveGatewayReconciliation(
    attemptId: string,
    state: LiveGatewayReconciliation,
  ): Promise<void>
  /** Publishes a v6 candidate's sealed streams (`25`): after its start intent, before `30`. */
  persistTaskWorldPiLiveCandidateOutput(
    attemptId: string,
    record: TaskWorldPiCandidateOutput,
  ): Promise<void>
  /** Publishes a v6 receipt (`receipt.json`, `40`) once every conclusion record precedes it. */
  persistTaskWorldPiLiveReceipt(attemptId: string, receipt: DockerProcessReceipt): Promise<void>
  /** Reuses a snapshot this store returned after checking the current attempt namespace identity. */
  inspect(attemptId: string, known?: DockerAttemptSnapshot): Promise<DockerAttemptSnapshot | null>
  /** Reads and verifies only `00-reserved.json`; recovery uses it before authority and daemon I/O. */
  readReservationEnvelope(attemptId: string): Promise<DockerReservationEnvelope | null>
  /** Checks only receipt file presence; a present receipt still needs a full verified snapshot. */
  receiptArtifactPresent(attemptId: string): Promise<boolean>
  /** Re-reads a newly bound journal immediately before its first Docker resource mutation. */
  confirmFirstMutation(
    attemptId: string,
    reservation: DockerReservation,
    daemonBinding: DockerDaemonBinding,
  ): Promise<boolean>
  persistContainer(attemptId: string, checkpoint: DockerContainerCheckpoint): Promise<void>
  /** Writes one v1/v2 create intent before its CLI call; it does not prove daemon receipt. */
  persistContainerCreateIntent(attemptId: string): Promise<void>
  /** Stores the owner-bound create outcome separately from strict receipt v1. */
  persistContainerCreateOutcome(
    attemptId: string,
    outcome: DockerContainerCreateOutcomeInput,
  ): Promise<void>
  persistMountCheck(
    attemptId: string,
    checkpoint:
      | TaskWorldMountCheckpoint
      | TaskWorldCalibrationMountCheckpoint
      | TaskWorldPiMountCheckpoint,
  ): Promise<void>
  /** Publishes one v5 gateway or volume journal record after checking its journal order. */
  persistTaskWorldPiRecord(attemptId: string, record: TaskWorldPiPodRecord): Promise<void>
  persistTaskWorldPiObservation(
    attemptId: string,
    observation: TaskWorldPiAttemptObservation,
  ): Promise<void>
  readTaskWorldPiObservation(attemptId: string): Promise<TaskWorldPiAttemptObservation | null>
  /** Publishes a v5 candidate's sealed streams (`25`): after its start intent, before `30`. */
  persistTaskWorldPiCandidateOutput(
    attemptId: string,
    record: TaskWorldPiCandidateOutput,
  ): Promise<void>
  /**
   * The one reader of a v5 candidate's stored streams, as its receipt vouches for them. Only a
   * failure that may clear (`storageFailureMayClear`) is thrown, besides an attempt ID that names
   * no safe journal path (`DOCKER_ATTEMPT_ID_INVALID`), which is the caller's error.
   */
  readTaskWorldPiCandidateOutput(attemptId: string): Promise<TaskWorldPiCandidateOutputReading>
  /** Reads a verified `25` for the profile-v2 ledger before the receipt can vouch for it. */
  readTaskWorldPiCandidateOutputCitation(
    attemptId: string,
  ): Promise<Exclude<TaskWorldPiCandidateOutputCitation, { state: "missing" }> | null>
  persistCalibrationInputCheck(check: TaskWorldCalibrationInputCheck): Promise<void>
  persistStartIntent(attemptId: string): Promise<void>
  persistUnstartedCause(attemptId: string, cause: DockerUnstartedCause): Promise<void>
  persistUnstartedCauseUnrecorded(
    attemptId: string,
    mark: DockerUnstartedCauseUnrecorded,
  ): Promise<void>
  persistRunObserved(attemptId: string, state: DockerRunObservedState): Promise<void>
  /** Stores a v4 run's streams as the bytes its process wrote (`25`, schema v2). */
  persistCalibrationOutput(attemptId: string, output: CapturedOutput): Promise<void>
  /**
   * The one reader of a v4 run's stored streams: those its receipt vouches for, checked against its
   * digests, or null when no receipt vouches for any. A caller that just read the run's journal
   * with this reader's `inspect` passes that snapshot, so the journal is not read and checked
   * twice; a snapshot of another run, or one this reader did not return, is refused.
   */
  readCalibrationOutput(
    attemptId: string,
    snapshot?: DockerAttemptSnapshot,
  ): Promise<CapturedOutput | null>
  persistTerminalObserved(attemptId: string, receipt: DockerProcessReceipt): Promise<void>
  persistReceipt(attemptId: string, receipt: DockerProcessReceipt): Promise<void>
  persistCleanup(attemptId: string, containerId: string | null): Promise<void>
  persistTaskWorldObservation(
    attemptId: string,
    observation: TaskWorldAttemptObservation,
  ): Promise<void>
  readTaskWorldObservation(attemptId: string): Promise<TaskWorldAttemptObservation | null>
  reserveRecovery(attemptId: string): Promise<"reserved" | "existing">
  releaseRecovery(attemptId: string): Promise<void>
}>

export type DockerAttemptStoreTestOptions = Readonly<{
  /** @internal Test-only fault boundary after immutable release publication. */
  afterRecoveryReleasePublished?: () => void | Promise<void>
  /** @internal Test-only interleaving after a recovery lock is published. */
  afterRecoveryReserved?: (attemptId: string) => void | Promise<void>
  /** @internal Test-only crash boundary after 00 reservation publication but before owner scope. */
  afterReservationPublishedBeforeOwnerScope?: () => void | Promise<void>
  /** @internal Test-only fault boundary before capturing the initialized namespace. */
  afterNamespaceEnsured?: () => void | Promise<void>
  /** @internal Test-only fault boundary between operation admission and its I/O. */
  afterNamespaceChecked?: () => void | Promise<void>
  /** @internal Test-only fault boundary after a known v5 gateway snapshot is read. */
  afterGatewaySnapshotRead?: () => void | Promise<void>
}>

export type DockerAttemptReader = Pick<
  DockerAttemptStore,
  | "inspect"
  | "inspectTaskWorldPiLive"
  | "readTaskWorldObservation"
  | "readCalibrationOutput"
  | "readTaskWorldPiObservation"
  | "readTaskWorldPiCandidateOutput"
  | "projectScopeId"
> &
  Readonly<{
    inspectEvidence(attemptId: string): Promise<DockerEvidenceRead<DockerAttemptSnapshot>>
    inspectPiLiveEvidence(attemptId: string): Promise<DockerEvidenceRead<DockerPiLiveSnapshot>>
    validateAndConsumePatchSealEvidence(
      attemptId: string,
      evidence:
        | DockerEvidenceRead<DockerAttemptSnapshot>
        | DockerEvidenceRead<DockerPiLiveSnapshot>,
    ): void
    readTaskWorldPiGatewayExchange(
      attemptId: string,
      known?: DockerAttemptSnapshot,
    ): Promise<TaskWorldPiGatewayExchangeReading>
  }>

/** Validates one completed recovery generation without acquiring or releasing ownership. */
export function verifyDockerRecoveryPair(
  reservation: unknown,
  release: unknown,
  generation: number,
): void {
  const recovery = recoveryOwner(reservation, generation)
  if (recovery === null || !validRecoveryRelease(release, generation, recovery.owner))
    throw new TypeError("DOCKER_RECOVERY_PAIR_INVALID")
}

export async function createDockerAttemptStore(
  projectRoot: string,
  options: DockerAttemptStoreTestOptions = {},
): Promise<DockerAttemptStore> {
  return (await openDockerAttemptStore(projectRoot, true, options)).store
}

const FOLDER_CHANGED_MESSAGES: ReadonlySet<string> = new Set([
  "DIRECTORY_CHANGED",
  "DIRECTORY_REPLACED",
  "DOCKER_ATTEMPT_DIRECTORY_CHANGED",
  "DOCKER_ATTEMPT_NAMESPACE_CHANGED",
])

/**
 * Whether an attempt lookup failed because a folder on its path moved or was replaced meanwhile. A
 * new lookup can then succeed. A store or reader that is already open keeps its first namespace, so
 * this is advice for a caller that opens a new one, not a case of `storageFailureMayClear`.
 */
export function dockerAttemptLookupChanged(cause: unknown): boolean {
  if (cause instanceof ProjectError) {
    if (cause.code === "LOOKUP_PATH_CHANGED") return true
    // Lost or replaced after it was observed. A missing project folder is a wrong path instead.
    if (cause.code !== "PATH_INVALID" || cause.context["artifact"] === "project_root") return false
    return isMissing(cause.cause) || dockerAttemptLookupChanged(cause.cause)
  }
  return cause instanceof Error && FOLDER_CHANGED_MESSAGES.has(cause.message)
}

/**
 * Reports whether an existing attempt directory retains any state without creating store data. A
 * directory that comes back while it is looked for throws a retryable error, not `false`.
 */
export async function hasDockerAttemptState(
  projectRoot: string,
  attemptId: string,
): Promise<boolean> {
  if (!isSafeDockerAttemptId(attemptId)) throw new TypeError("DOCKER_ATTEMPT_ID_INVALID")
  const relative = `.goppi/docker-attempts/${attemptId}`
  const observed = await resolveOptionalProjectDirectoryWithIdentity(projectRoot, relative)
  if (observed === undefined) {
    await assertStillMissing(join(projectRoot, relative), attemptId)
    return false
  }
  return readObservedProjectDirectory(observed, relative, async (entries) => {
    for await (const _entry of entries) return true
    return false
  })
}

type DockerAttemptSnapshotOrigin = Readonly<{
  projectRoot: string
  namespaceIdentity: PrivateEntryIdentity | undefined
  attemptId: string
  readerSession: object
  valueDigest: string
}>

/** The exact journal namespace incarnation that each verified snapshot came from. */
const issuedSnapshots = new WeakMap<DockerAttemptSnapshot, DockerAttemptSnapshotOrigin>()
const issuedEvidenceReads = new WeakMap<
  object,
  Readonly<{
    projectRoot: string
    projectScopeId: string
    attemptId: string
    readerSession: object
    snapshotDigest: string
  }>
>()
const consumedPatchSealEvidenceReads = new WeakSet<object>()

function dockerProjectScopeId(projectRoot: string): string {
  return createHash("sha256").update(projectRoot, "utf8").digest("hex").slice(0, 16)
}

function consumeIssuedPatchSealEvidenceAtCanonicalRoot(
  projectRoot: string,
  attemptId: string,
  evidence: DockerEvidenceRead<DockerAttemptSnapshot> | DockerEvidenceRead<DockerPiLiveSnapshot>,
  readerSession?: object,
): void {
  const projectScopeId = dockerProjectScopeId(projectRoot)
  const origin = issuedEvidenceReads.get(evidence)
  if (
    origin === undefined ||
    origin.projectRoot !== projectRoot ||
    origin.projectScopeId !== projectScopeId ||
    origin.attemptId !== attemptId ||
    (readerSession !== undefined && origin.readerSession !== readerSession) ||
    evidence[dockerEvidenceReadBrand] !== true ||
    evidence.attempt_id !== attemptId ||
    evidence.project_scope_id !== projectScopeId ||
    evidence.snapshot_digest !== origin.snapshotDigest ||
    evidence.snapshot_digest !==
      dockerEvidenceSnapshotDigest({
        attemptId: evidence.attempt_id,
        projectScopeId: evidence.project_scope_id,
        namespaceIdentity: evidence.namespace_identity,
        recordDigests: evidence.record_digests,
      }) ||
    consumedPatchSealEvidenceReads.has(evidence)
  )
    throw new TypeError("DOCKER_PATCH_SEAL_EVIDENCE_INVALID")
  consumedPatchSealEvidenceReads.add(evidence)
}

/** `known` when `inspect` returned it for this attempt, project root and namespace incarnation. */
function issuedSnapshot(
  projectRoot: string,
  namespaceIdentity: PrivateEntryIdentity | undefined,
  attemptId: string,
  readerSession: object,
  known: DockerAttemptSnapshot,
): DockerAttemptSnapshot {
  const origin = issuedSnapshots.get(known)
  if (
    origin?.projectRoot !== projectRoot ||
    origin.attemptId !== attemptId ||
    origin.readerSession !== readerSession ||
    origin.namespaceIdentity?.dev !== namespaceIdentity?.dev ||
    origin.namespaceIdentity?.ino !== namespaceIdentity?.ino ||
    known.reservation.attempt_id !== attemptId
  )
    throw new TypeError("DOCKER_ATTEMPT_SNAPSHOT_INVALID")
  return known
}

/** Whether a read was refused because its snapshot came from another reader session or attempt. */
export function dockerSnapshotRefused(cause: unknown): boolean {
  if (!(cause instanceof TypeError)) return false
  if (cause.message === "DOCKER_ATTEMPT_SNAPSHOT_INVALID") return true
  return (
    cause.message === "DOCKER_CALIBRATION_OUTPUT_ATTEMPT_INVALID" &&
    cause.cause instanceof TypeError &&
    cause.cause.message === "DOCKER_ATTEMPT_SNAPSHOT_INVALID"
  )
}

function dockerAttemptSnapshotValueDigest(snapshot: DockerAttemptSnapshot): string {
  return calculateLengthPrefixedSha256([
    "goppi:docker-attempt-snapshot-value:v1",
    canonicalJson(snapshot),
  ])
}

/** Validates existing Docker journal and receipt bindings without creating state. No HMAC is used. */
export async function openDockerAttemptReader(
  projectRoot: string,
  options: DockerAttemptStoreTestOptions = {},
): Promise<DockerAttemptReader> {
  const { store, root, namespaceIdentity, readerSession, inspectEvidence, inspectPiLiveEvidence } =
    await openDockerAttemptStore(projectRoot, false, options)
  const validateAndConsumePatchSealEvidence = (
    attemptId: string,
    evidence: DockerEvidenceRead<DockerAttemptSnapshot> | DockerEvidenceRead<DockerPiLiveSnapshot>,
  ): void => consumeIssuedPatchSealEvidenceAtCanonicalRoot(root, attemptId, evidence, readerSession)
  const readTaskWorldPiGatewayExchange = async (
    attemptId: string,
    known?: DockerAttemptSnapshot,
  ): Promise<TaskWorldPiGatewayExchangeReading> => {
    if (!isSafeDockerAttemptId(attemptId)) throw new TypeError("DOCKER_ATTEMPT_ID_INVALID")
    try {
      let snapshot: DockerAttemptSnapshot | null
      if (known !== undefined) {
        const knownOrigin = issuedSnapshots.get(known)
        issuedSnapshot(root, namespaceIdentity, attemptId, readerSession, known)
        snapshot = await store.inspect(attemptId)
        const currentOrigin = snapshot === null ? undefined : issuedSnapshots.get(snapshot)
        if (currentOrigin?.valueDigest !== knownOrigin?.valueDigest) return { kind: "invalid" }
      } else {
        const live = await store.inspectTaskWorldPiLive(attemptId).catch((cause: unknown) => {
          if (cause instanceof TypeError && cause.message === "DOCKER_RESERVATION_PROFILE_MISMATCH")
            return "other" as const
          throw cause
        })
        if (live === null) return { kind: "not_recorded" }
        // A v6 live exchange (47) is read as its journal sealed it, against the live ledger (46).
        if (live !== "other") {
          const exchange = live.journal.exchange
          if (exchange === null) return { kind: "pending", missing: "exchange" }
          if (live.receipt === null) return { kind: "pending", missing: "receipt" }
          return exchange.status === "collected"
            ? { kind: "collected", record: exchange }
            : { kind: "unavailable", record: exchange }
        }
        snapshot = await store.inspect(attemptId)
      }
      if (snapshot === null) return { kind: "not_recorded" }
      if (options.afterGatewaySnapshotRead !== undefined) {
        const issuedDigest = issuedSnapshots.get(snapshot)?.valueDigest
        await options.afterGatewaySnapshotRead()
        const current = await store.inspect(attemptId)
        if (current === null || issuedSnapshots.get(current)?.valueDigest !== issuedDigest)
          return { kind: "invalid" }
        snapshot = current
      }
      if (
        snapshot.reservation.schema !== "goppi.docker_attempt_reservation.v5" ||
        snapshot.reservation.request.profile !== "pi_socket_v2"
      )
        return { kind: "not_recorded" }
      const exchange = snapshot.pod?.exchange
      if (exchange === null || exchange === undefined)
        return { kind: "pending", missing: "exchange" }
      if (snapshot.pod?.ledger?.schema !== "goppi.task_world_pi_gateway_ledger.v2")
        return { kind: "pending", missing: "ledger" }
      if (snapshot.receipt === null) return { kind: "pending", missing: "receipt" }
      return exchange.status === "collected"
        ? { kind: "collected", record: exchange }
        : { kind: "unavailable", record: exchange }
    } catch (cause) {
      if (storageFailureMayClear(cause)) throw cause
      return { kind: "invalid" }
    }
  }
  return Object.freeze({
    projectScopeId: store.projectScopeId,
    inspect: store.inspect,
    inspectTaskWorldPiLive: store.inspectTaskWorldPiLive,
    inspectEvidence,
    inspectPiLiveEvidence,
    validateAndConsumePatchSealEvidence,
    readTaskWorldObservation: store.readTaskWorldObservation,
    readCalibrationOutput: store.readCalibrationOutput,
    readTaskWorldPiObservation: store.readTaskWorldPiObservation,
    readTaskWorldPiCandidateOutput: store.readTaskWorldPiCandidateOutput,
    readTaskWorldPiGatewayExchange,
  })
}

/**
 * Consumes one exact Docker-issued evidence wrapper for patch-seal verification. It binds the
 * caller's canonical project root and attempt to the issuance record without rereading attempt
 * paths or trusting a reader method supplied by the caller.
 */
export async function consumeIssuedPatchSealEvidence(
  projectRoot: string,
  attemptId: string,
  evidence: DockerEvidenceRead<DockerAttemptSnapshot> | DockerEvidenceRead<DockerPiLiveSnapshot>,
): Promise<void> {
  let root: string
  try {
    root = await canonicalProjectRoot(projectRoot)
  } catch (cause) {
    throw new TypeError("DOCKER_PATCH_SEAL_EVIDENCE_INVALID", { cause })
  }
  consumeIssuedPatchSealEvidenceAtCanonicalRoot(root, attemptId, evidence)
}

async function openDockerAttemptStore(
  projectRoot: string,
  initialize: boolean,
  options: DockerAttemptStoreTestOptions = {},
): Promise<
  Readonly<{
    store: DockerAttemptStore
    root: string
    namespaceIdentity: PrivateEntryIdentity | undefined
    readerSession: object
    inspectEvidence(attemptId: string): Promise<DockerEvidenceRead<DockerAttemptSnapshot>>
    inspectPiLiveEvidence(attemptId: string): Promise<DockerEvidenceRead<DockerPiLiveSnapshot>>
  }>
> {
  const root = await canonicalProjectRoot(projectRoot)
  const namespace = ".goppi/docker-attempts"
  const beforeEnsure = await resolveOptionalProjectDirectoryWithIdentity(root, namespace)
  if (initialize) await ensurePrivateProjectDirectory(root, namespace)
  await options.afterNamespaceEnsured?.()
  const observedNamespace = await resolveOptionalProjectDirectoryWithIdentity(root, namespace)
  if (
    (initialize && observedNamespace === undefined) ||
    (beforeEnsure === undefined && !initialize && observedNamespace !== undefined) ||
    (beforeEnsure !== undefined &&
      (observedNamespace === undefined ||
        observedNamespace.identity.dev !== beforeEnsure.identity.dev ||
        observedNamespace.identity.ino !== beforeEnsure.identity.ino))
  )
    throw new TypeError("DOCKER_ATTEMPT_NAMESPACE_CHANGED")
  if (observedNamespace !== undefined) {
    const verified = await verifyPrivateDirectory(observedNamespace.path, "docker-attempts")
    if (
      verified.dev !== observedNamespace.identity.dev ||
      verified.ino !== observedNamespace.identity.ino
    )
      throw new TypeError("DOCKER_ATTEMPT_NAMESPACE_CHANGED")
  }
  const projectScopeId = dockerProjectScopeId(root)
  const readerSession = Object.freeze({})
  const owner = Object.freeze({
    pid: process.pid,
    hostname: PROCESS_HOST,
    instance_id: randomUUID(),
  })
  const ownedRecoveryGenerations = new Map<string, { generation: number; active: boolean }>()
  const existingAttemptParent = { parent: "require_existing" } as const
  async function assertNamespaceIdentity(): Promise<void> {
    const current = await resolveOptionalProjectDirectoryWithIdentity(root, namespace)
    if (observedNamespace === undefined) {
      if (current !== undefined) throw new TypeError("DOCKER_ATTEMPT_NAMESPACE_CHANGED")
      return
    }
    if (
      current === undefined ||
      current.identity.dev !== observedNamespace.identity.dev ||
      current.identity.ino !== observedNamespace.identity.ino
    )
      throw new TypeError("DOCKER_ATTEMPT_NAMESPACE_CHANGED")
    const verified = await verifyPrivateDirectory(current.path, "docker-attempts")
    if (
      verified.dev !== observedNamespace.identity.dev ||
      verified.ino !== observedNamespace.identity.ino
    )
      throw new TypeError("DOCKER_ATTEMPT_NAMESPACE_CHANGED")
  }

  async function withBoundNamespace<T>(action: () => Promise<T>): Promise<T> {
    await assertNamespaceIdentity()
    await options.afterNamespaceChecked?.()
    const result = await action()
    await assertNamespaceIdentity()
    return result
  }

  /** A lookup whose "no such record" still holds after its last namespace check. */
  async function lookUpAttempt<T>(
    attemptId: string,
    action: () => Promise<T>,
    absent: (found: T) => boolean = (found) => found === null,
    artifact = "00-reserved.json",
  ): Promise<T> {
    const found = await withBoundNamespace(action)
    if (absent(found))
      await assertStillMissing(join(root, relative(attemptId, artifact)), attemptId)
    return found
  }

  const relative = (attemptId: string, artifact: string): string =>
    `.goppi/docker-attempts/${attemptId}/${artifact}`

  async function readReservationEnvelope(
    attemptId: string,
    capture?: DockerEvidenceCapture,
  ): Promise<DockerReservationEnvelope | null> {
    const reservationPath = relative(attemptId, "00-reserved.json")
    const reservationText = await readOptionalText(projectRoot, reservationPath, undefined, capture)
    if (reservationText === null) return null
    const reservationValue = JSON.parse(reservationText) as unknown
    if (reservationText !== `${canonicalJson(reservationValue)}\n`)
      throw new TypeError("DOCKER_STATE_NOT_CANONICAL")
    const envelope = verifyReservationEnvelope(reservationValue, attemptId, projectScopeId)
    const ownerScope = await readOwnerScopeRecord(
      attemptId,
      envelope.reservation,
      createHash("sha256").update(reservationText, "utf8").digest("hex"),
      capture,
    )
    return Object.freeze({
      ...envelope,
      ownerPidNamespaceIdentity: ownerScope.pidNamespaceIdentity,
      ownerScopeVerified: ownerScope.verified,
    })
  }

  async function receiptArtifactPresent(attemptId: string): Promise<boolean> {
    if (!isSafeDockerAttemptId(attemptId)) throw new TypeError("DOCKER_ATTEMPT_ID_INVALID")
    return projectFileExists(projectRoot, relative(attemptId, "receipt.json"))
  }

  async function readOwnerScopeRecord(
    attemptId: string,
    reservation: Readonly<{ owner: Readonly<{ instance_id: string }> }>,
    reservationRecordSha256: string,
    capture?: DockerEvidenceCapture,
  ): Promise<DockerOwnerScopeRead> {
    const artifact = relative(attemptId, DOCKER_OWNER_SCOPE_ARTIFACT)
    let text: string | null
    try {
      text = await readOptionalText(projectRoot, artifact, undefined, capture)
    } catch (cause) {
      if (capture !== undefined) dockerEvidenceArtifactFailure(capture, artifact, cause)
      return { verified: false, pidNamespaceIdentity: null }
    }
    if (text === null) return { verified: false, pidNamespaceIdentity: null }
    try {
      const value = JSON.parse(text) as unknown
      if (text !== `${canonicalJson(value)}\n`) throw new TypeError("DOCKER_STATE_NOT_CANONICAL")
      const record = verifyDockerOwnerScopeRecord(
        value,
        attemptId,
        reservation.owner.instance_id,
        reservationRecordSha256,
      )
      return { verified: true, pidNamespaceIdentity: record.pid_namespace_identity }
    } catch {
      markDockerEvidencePath(capture, artifact, "invalid")
      return { verified: false, pidNamespaceIdentity: null }
    }
  }

  async function inspect(
    attemptId: string,
    known?: DockerAttemptSnapshot,
  ): Promise<DockerAttemptSnapshot | null> {
    if (!isSafeDockerAttemptId(attemptId)) throw new TypeError("DOCKER_ATTEMPT_ID_INVALID")
    if (known !== undefined)
      return issuedSnapshot(root, observedNamespace?.identity, attemptId, readerSession, known)
    const snapshot = await readAttemptSnapshot(attemptId)
    if (snapshot !== null)
      issuedSnapshots.set(snapshot, {
        projectRoot: root,
        namespaceIdentity: observedNamespace?.identity,
        attemptId,
        readerSession,
        valueDigest: dockerAttemptSnapshotValueDigest(snapshot),
      })
    return snapshot
  }

  async function observeAttemptDirectoryIdentity(
    attemptId: string,
  ): Promise<PrivateEntryIdentity | undefined> {
    const relativeAttempt = `.goppi/docker-attempts/${attemptId}`
    const observed = await resolveOptionalProjectDirectoryWithIdentity(root, relativeAttempt)
    if (observed === undefined) return undefined
    const verified = await verifyPrivateDirectory(observed.path, attemptId)
    if (verified.dev !== observed.identity.dev || verified.ino !== observed.identity.ino)
      throw new TypeError("DOCKER_ATTEMPT_DIRECTORY_CHANGED")
    return observed.identity
  }

  function samePrivateIdentity(
    left: PrivateEntryIdentity | undefined,
    right: PrivateEntryIdentity | undefined,
  ): boolean {
    return left?.dev === right?.dev && left?.ino === right?.ino
  }

  function makeEvidenceRead<T>(
    attemptId: string,
    value: T | null,
    capture: DockerEvidenceCapture,
    attemptIdentity: PrivateEntryIdentity | undefined,
  ): DockerEvidenceRead<T> {
    const namespaceIdentity = dockerEvidenceNamespaceIdentity(
      observedNamespace?.identity,
      attemptIdentity,
    )
    const recordDigests = dockerEvidenceRecordDigests(capture)
    const artifacts = Object.freeze({
      ...emptyDockerEvidenceArtifacts(),
      ...capture.artifacts,
    }) as DockerEvidenceArtifacts
    const snapshotDigest = dockerEvidenceSnapshotDigest({
      attemptId,
      projectScopeId,
      namespaceIdentity,
      recordDigests,
    })
    const common = {
      [dockerEvidenceReadBrand]: true as const,
      attempt_id: attemptId,
      project_scope_id: projectScopeId,
      snapshot_digest: snapshotDigest,
      namespace_identity: namespaceIdentity,
      record_digests: recordDigests,
      artifacts,
    }
    const read: DockerEvidenceRead<T> =
      value === null
        ? Object.freeze({ kind: "absent", ...common, value: null })
        : Object.freeze({
            kind: "present",
            ...common,
            value: freezeDockerEvidenceValue(value),
          })
    issuedEvidenceReads.set(read, {
      projectRoot: root,
      projectScopeId,
      attemptId,
      readerSession,
      snapshotDigest,
    })
    return read
  }

  async function inspectEvidence(
    attemptId: string,
  ): Promise<DockerEvidenceRead<DockerAttemptSnapshot>> {
    if (!isSafeDockerAttemptId(attemptId)) throw new TypeError("DOCKER_ATTEMPT_ID_INVALID")
    const before = await observeAttemptDirectoryIdentity(attemptId)
    const capture: DockerEvidenceCapture = { records: new Map(), artifacts: {} }
    const snapshot = await readAttemptSnapshot(attemptId, capture)
    if (snapshot !== null) {
      issuedSnapshots.set(snapshot, {
        projectRoot: root,
        namespaceIdentity: observedNamespace?.identity,
        attemptId,
        readerSession,
        valueDigest: dockerAttemptSnapshotValueDigest(snapshot),
      })
      if (
        snapshot.reservation.schema === "goppi.docker_attempt_reservation.v4" &&
        capture.artifacts.calibration_output === undefined
      )
        await captureCalibrationOutput(attemptId, snapshot.reservation, capture)
      await captureAttemptArtifacts(attemptId, snapshot, capture)
    }
    const after = await observeAttemptDirectoryIdentity(attemptId)
    if (!samePrivateIdentity(before, after)) throw new TypeError("DOCKER_ATTEMPT_DIRECTORY_CHANGED")
    return makeEvidenceRead(attemptId, snapshot, capture, after)
  }

  async function inspectPiLiveEvidence(
    attemptId: string,
  ): Promise<DockerEvidenceRead<DockerPiLiveSnapshot>> {
    if (!isSafeDockerAttemptId(attemptId)) throw new TypeError("DOCKER_ATTEMPT_ID_INVALID")
    const before = await observeAttemptDirectoryIdentity(attemptId)
    const capture: DockerEvidenceCapture = { records: new Map(), artifacts: {} }
    const snapshot = await inspectTaskWorldPiLive(attemptId, capture)
    const after = await observeAttemptDirectoryIdentity(attemptId)
    if (!samePrivateIdentity(before, after)) throw new TypeError("DOCKER_ATTEMPT_DIRECTORY_CHANGED")
    return makeEvidenceRead(attemptId, snapshot, capture, after)
  }

  async function captureAttemptArtifacts(
    attemptId: string,
    snapshot: DockerAttemptSnapshot,
    capture: DockerEvidenceCapture,
  ): Promise<void> {
    if (snapshot.reservation.schema === "goppi.docker_attempt_reservation.v3") {
      const path = relative(attemptId, "60-task-world-observation.json")
      try {
        const value = await readOptionalJson(
          projectRoot,
          path,
          TASK_WORLD_OBSERVATION_MAX_BYTES,
          capture,
        )
        if (value === null) {
          capture.artifacts.task_world_observation = evidenceArtifact(capture, path, null)
        } else {
          const observation = verifyTaskWorldAttemptObservation(value)
          verifyTaskWorldObservationBinding(observation, snapshot, attemptId)
          capture.artifacts.task_world_observation = evidenceArtifact(capture, path, observation)
        }
      } catch (cause) {
        const failure = dockerEvidenceArtifactFailure(capture, path, cause)
        capture.artifacts.task_world_observation = evidenceArtifact(capture, path, null, failure)
      }
    }
    if (snapshot.reservation.schema === "goppi.docker_attempt_reservation.v5") {
      const observationPath = relative(attemptId, "60-task-world-pi-observation.json")
      try {
        const value = await readOptionalJson(
          projectRoot,
          observationPath,
          PI_OBSERVATION_MAX_BYTES,
          capture,
        )
        if (value === null) {
          capture.artifacts.task_world_pi_observation = evidenceArtifact(
            capture,
            observationPath,
            null,
          )
        } else {
          const observation = verifyTaskWorldPiAttemptObservation(value, snapshot)
          capture.artifacts.task_world_pi_observation = evidenceArtifact(
            capture,
            observationPath,
            observation,
          )
        }
      } catch (cause) {
        const failure = dockerEvidenceArtifactFailure(capture, observationPath, cause)
        capture.artifacts.task_world_pi_observation = evidenceArtifact(
          capture,
          observationPath,
          null,
          failure,
        )
      }
      if (capture.artifacts.pi_candidate_output === undefined)
        await captureTaskWorldPiCandidateOutput(attemptId, snapshot, capture)
    }
  }

  async function captureCalibrationOutput(
    attemptId: string,
    reservation: DockerReservationV4,
    capture: DockerEvidenceCapture,
  ): Promise<void> {
    const path = relative(attemptId, "25-calibration-output.json")
    try {
      const output = await readStoredCalibrationOutput(attemptId, reservation, capture)
      capture.artifacts.calibration_output = evidenceArtifact(capture, path, output)
    } catch (cause) {
      if (storageFailureMayClear(cause)) throw cause
      const failure = dockerEvidenceArtifactFailure(capture, path, cause)
      capture.artifacts.calibration_output = evidenceArtifact(capture, path, null, failure)
    }
  }

  async function captureTaskWorldPiCandidateOutput(
    attemptId: string,
    snapshot: DockerAttemptSnapshot,
    capture: DockerEvidenceCapture,
  ): Promise<void> {
    if (snapshot.reservation.schema !== "goppi.docker_attempt_reservation.v5") return
    const path = relative(attemptId, PI_CANDIDATE_OUTPUT)
    try {
      const text = await readOptionalText(
        projectRoot,
        path,
        taskWorldPiCandidateOutputMaxBytes(
          snapshot.reservation.request.limits.candidate.output_bytes,
        ),
        capture,
      )
      if (text === null) {
        capture.artifacts.pi_candidate_output = evidenceArtifact(capture, path, null)
        return
      }
      const candidate = verifyTaskWorldPiCandidateOutput(
        text,
        snapshot.reservation,
        snapshot.container,
      )
      const vouched = await readVouchedOutput(snapshot.receipt, async () => candidate)
      const reading: TaskWorldPiCandidateOutputReading =
        vouched.kind === "vouched"
          ? vouched.record.output === null
            ? {
                kind: "withheld",
                reason: vouched.record.withheld ?? "scan_failed",
                content_digest: vouched.record.content_digest,
              }
            : {
                kind: "recorded",
                output: vouched.record.output,
                content_digest: vouched.record.content_digest,
                ...vouched.record.index,
              }
          : vouched.kind === "unvouched"
            ? { kind: "not_vouched" }
            : vouched.kind === "not_recorded"
              ? { kind: "not_recorded" }
              : { kind: "invalid" }
      capture.artifacts.pi_candidate_output = evidenceArtifact(capture, path, reading)
    } catch (cause) {
      const failure = dockerEvidenceArtifactFailure(capture, path, cause)
      capture.artifacts.pi_candidate_output = evidenceArtifact(capture, path, null, failure)
    }
  }

  async function readAttemptSnapshot(
    attemptId: string,
    capture?: DockerEvidenceCapture,
  ): Promise<DockerAttemptSnapshot | null> {
    const verifiedReservation = await readReservationEnvelope(attemptId, capture)
    if (verifiedReservation === null) return null
    const reservation = verifiedReservation.reservation
    const createIntents: DockerContainerCreateIntent[] = []
    // Each ordinal is read once; an intent after a missing one, or past the last, is invalid.
    let gap = false
    for (let ordinal = 1; ordinal <= DOCKER_CONTAINER_CREATE_INTENTS_MAX + 1; ordinal += 1) {
      const value = await readOptionalJson(
        projectRoot,
        relative(attemptId, containerCreateIntentArtifact(ordinal)),
        undefined,
        capture,
      )
      if (value === null) {
        gap = true
        continue
      }
      if (gap || ordinal > DOCKER_CONTAINER_CREATE_INTENTS_MAX)
        throw new TypeError("DOCKER_CONTAINER_CREATE_INTENT_INVALID")
      createIntents.push(
        verifyDockerContainerCreateIntent(
          value,
          verifiedReservation,
          ordinal as DockerContainerCreateIntent["ordinal"],
        ),
      )
    }
    if (createIntents.length > 0 && reservation.schema !== "goppi.docker_attempt_reservation.v1")
      throw new TypeError("DOCKER_CONTAINER_CREATE_INTENT_INVALID")
    const containerValue = await readOptionalJson(
      projectRoot,
      relative(attemptId, "10-container-created.json"),
      undefined,
      capture,
    )
    const container =
      containerValue === null ? null : verifyContainerCheckpoint(containerValue, reservation)
    const createOutcomeValue = await readOptionalJson(
      projectRoot,
      relative(attemptId, containerCreateOutcomeArtifact()),
      undefined,
      capture,
    )
    const containerCreateOutcome =
      createOutcomeValue === null
        ? null
        : verifyDockerContainerCreateOutcome(
            createOutcomeValue,
            verifiedReservation,
            createIntents,
            container,
          )
    const mountValue = await readOptionalJson(
      projectRoot,
      relative(attemptId, "15-mount-checked.json"),
      undefined,
      capture,
    )
    const mountCheck =
      mountValue === null ? null : verifyMountCheckpoint(mountValue, reservation, container)
    const startValue = await readOptionalJson(
      projectRoot,
      relative(attemptId, "20-start-intended.json"),
      undefined,
      capture,
    )
    if (startValue !== null) verifyStartIntent(startValue, reservation)
    const startIntended = startValue !== null
    const unstartedValue = await readOptionalJson(
      projectRoot,
      relative(attemptId, "27-unstarted-cause.json"),
      undefined,
      capture,
    )
    if (unstartedValue !== null) {
      if (reservation.schema !== "goppi.docker_attempt_reservation.v1")
        throw new TypeError("DOCKER_UNSTARTED_CAUSE_INVALID")
      verifyUnstartedCause(unstartedValue, startIntended)
    }
    const unrecordedValue = await readOptionalJson(
      projectRoot,
      relative(attemptId, "28-unstarted-cause-unrecorded.json"),
      undefined,
      capture,
    )
    if (unrecordedValue !== null) {
      if (reservation.schema !== "goppi.docker_attempt_reservation.v1")
        throw new TypeError("DOCKER_UNSTARTED_CAUSE_UNRECORDED_INVALID")
      verifyUnstartedCauseUnrecorded(unrecordedValue)
    }
    const runObservedValue = await readOptionalJson(
      projectRoot,
      relative(attemptId, "22-run-observed.json"),
      undefined,
      capture,
    )
    const runObserved =
      runObservedValue === null
        ? null
        : verifyRunObserved(runObservedValue, verifiedReservation, container, attemptId)
    if (
      runObserved !== null &&
      !dockerJournalRequiresRunObservation(verifiedReservation.journalProfile)
    )
      throw new TypeError("DOCKER_RUN_OBSERVATION_INVALID")
    if (runObserved?.writer_kind === "recovery_owner") {
      const generation = runObserved.recovery_generation
      if (generation === undefined) throw new TypeError("DOCKER_RUN_OBSERVATION_INVALID")
      const generationName = String(generation).padStart(8, "0")
      const recovery = await readOptionalJson(
        projectRoot,
        relative(attemptId, `recovery-${generationName}-reserved.json`),
        undefined,
        capture,
      )
      const recoveryOwnerValue = recoveryOwner(recovery, generation)
      const release = await readOptionalJson(
        projectRoot,
        relative(attemptId, `recovery-${generationName}-released.json`),
        undefined,
        capture,
      )
      if (
        recoveryOwnerValue?.owner.instance_id !== runObserved.writer_owner_instance_id ||
        recoveryReservationDigest(recovery) !== runObserved.recovery_reservation_digest ||
        (release !== null &&
          (recoveryOwnerValue === null ||
            !validRecoveryRelease(release, generation, recoveryOwnerValue.owner)))
      )
        throw new TypeError("DOCKER_RUN_OBSERVATION_INVALID")
    }
    const terminalValue = await readOptionalJson(
      projectRoot,
      relative(attemptId, "30-terminal-observed.json"),
      undefined,
      capture,
    )
    const terminalObserved =
      terminalValue === null ? null : verifyTerminalObserved(terminalValue, reservation, container)
    const receiptValue = await readOptionalJson(
      projectRoot,
      relative(attemptId, "receipt.json"),
      undefined,
      capture,
    )
    const receipt = receiptValue === null ? null : verifyDockerProcessReceipt(receiptValue)
    if (receipt !== null) verifyReceiptBinding(receipt, reservation, container)
    const receiptPersistedValue = await readOptionalJson(
      projectRoot,
      relative(attemptId, "40-receipt-persisted.json"),
      undefined,
      capture,
    )
    const receiptPersisted = receiptPersistedValue !== null
    if (receiptPersistedValue !== null) verifyReceiptPersisted(receiptPersistedValue, receipt)
    const inputCheckValue = await readOptionalJson(
      projectRoot,
      relative(attemptId, "60-calibration-input-checked.json"),
      undefined,
      capture,
    )
    const calibrationInputCheck =
      inputCheckValue === null
        ? null
        : verifyTaskWorldCalibrationInputCheck(inputCheckValue, reservation, mountCheck, receipt)
    // Only the new v4 profiles can retain a pre-mount unknown receipt. Historical profiles
    // remain read-only under their original mount rule.
    const preMountUnknown =
      reservation.schema === "goppi.docker_attempt_reservation.v4" &&
      [terminalObserved, receipt].some((record) => record !== null) &&
      [terminalObserved, receipt].every(
        (record) =>
          record === null ||
          permitsPreMountUnknown(
            record,
            verifiedReservation.journalProfile,
            startIntended,
            runObserved,
          ),
      )
    if (
      (reservation.schema === "goppi.docker_attempt_reservation.v3" ||
        reservation.schema === "goppi.docker_attempt_reservation.v4" ||
        reservation.schema === "goppi.docker_attempt_reservation.v5") &&
      mountCheck === null &&
      (startIntended ||
        (!preMountUnknown &&
          ((terminalObserved !== null &&
            terminalObserved.termination_reason !== "interrupted_before_start") ||
            (receipt !== null && receipt.termination_reason !== "interrupted_before_start"))))
    )
      throw new TypeError("DOCKER_MOUNT_CHECK_REQUIRED")
    const cleanupValue = await readOptionalJson(
      projectRoot,
      relative(attemptId, "50-container-cleaned.json"),
      undefined,
      capture,
    )
    if (cleanupValue !== null) verifyCleanupMarker(cleanupValue, container)
    const cleanup = cleanupValue === null ? "pending" : "removed"
    if (dockerJournalRequiresRunObservation(verifiedReservation.journalProfile)) {
      const outputPath = relative(attemptId, "25-calibration-output.json")
      let outputPresent: boolean
      if (capture === undefined) {
        outputPresent = await projectFileExists(projectRoot, outputPath)
      } else if (reservation.schema === "goppi.docker_attempt_reservation.v4") {
        try {
          const output = await readStoredCalibrationOutput(attemptId, reservation, capture)
          outputPresent = output !== null
          capture.artifacts.calibration_output = evidenceArtifact(capture, outputPath, output)
        } catch (cause) {
          if (storageFailureMayClear(cause)) throw cause
          markDockerEvidencePath(capture, outputPath, "invalid")
          capture.artifacts.calibration_output = evidenceArtifact(
            capture,
            outputPath,
            null,
            "invalid",
          )
          outputPresent = true
        }
      } else {
        outputPresent =
          (await readOptionalText(
            projectRoot,
            outputPath,
            CALIBRATION_OUTPUT_MAX_BYTES,
            capture,
          )) !== null
      }
      const laterPresent =
        outputPresent ||
        terminalObserved !== null ||
        receipt !== null ||
        receiptPersisted ||
        cleanupValue !== null ||
        calibrationInputCheck !== null
      if (
        (laterPresent && runObserved === null) ||
        (runObserved !== null &&
          !startIntended &&
          runObserved.state === "started" &&
          runObserved.basis === "docker_start_event")
      )
        throw new TypeError("DOCKER_RUN_OBSERVATION_ORDER_INVALID")
    }
    if (reservation.schema !== "goppi.docker_attempt_reservation.v5")
      return Object.freeze({
        reservation,
        ownerPidNamespaceIdentity: verifiedReservation.ownerPidNamespaceIdentity ?? null,
        ownerScopeVerified: verifiedReservation.ownerScopeVerified === true,
        daemonBinding: verifiedReservation.daemonBinding,
        journalProfile: verifiedReservation.journalProfile,
        reservationEnvelopeDigest: verifiedReservation.reservationEnvelopeDigest,
        containerCreateIntents: Object.freeze(createIntents),
        containerCreateOutcome,
        container,
        mountCheck,
        calibrationInputCheck,
        startIntended,
        runObserved,
        terminalObserved,
        receipt,
        cleanup,
      })
    const pod = await readTaskWorldPiPod(attemptId, reservation, cleanupValue !== null, capture)
    if (
      verifiedReservation.daemonBinding !== null &&
      (pod.gatewayTerminal?.schema === "goppi.task_world_pi_gateway_terminal.v1" ||
        pod.gatewayCleanup?.schema === "goppi.task_world_pi_gateway_cleaned.v1")
    )
      throw new TypeError("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
    if (pod.ledger?.schema === "goppi.task_world_pi_gateway_ledger.v2")
      await verifyTaskWorldPiLedgerCitations(
        attemptId,
        { reservation, pod, startIntended, terminalObserved, container, receipt },
        pod.ledger,
        capture,
      )
    if (pod.exchange?.status === "collected" && pod.ledger !== null)
      verifyTaskWorldPiExchangeLedgerRelation(
        reservation,
        pod.exchange,
        pod.ledger,
        pod.gatewayTerminal,
      )
    verifyTaskWorldPiJournalOrder(reservation, pod, {
      container,
      mountCheck,
      startIntended,
      terminalObserved,
      receipt,
    })
    return Object.freeze({
      reservation,
      ownerPidNamespaceIdentity: verifiedReservation.ownerPidNamespaceIdentity ?? null,
      ownerScopeVerified: verifiedReservation.ownerScopeVerified === true,
      daemonBinding: verifiedReservation.daemonBinding,
      journalProfile: verifiedReservation.journalProfile,
      reservationEnvelopeDigest: verifiedReservation.reservationEnvelopeDigest,
      containerCreateIntents: Object.freeze(createIntents),
      containerCreateOutcome,
      container,
      mountCheck,
      calibrationInputCheck,
      startIntended,
      runObserved,
      terminalObserved,
      receipt,
      cleanup:
        cleanupValue === null || pod.gatewayCleanup === null || pod.volumeRemoval === null
          ? "pending"
          : pod.volumeRemoval.state === "retained_for_operator"
            ? "retained_for_operator"
            : "removed",
      pod,
    })
  }

  async function readTaskWorldPiPod(
    attemptId: string,
    reservation: DockerReservationV5,
    candidateCleaned: boolean,
    capture?: DockerEvidenceCapture,
  ): Promise<TaskWorldPiPodJournal> {
    const read = async <T>(
      artifact: string,
      verify: (value: unknown, reservation: DockerReservationV5) => T,
      maxBytes?: number,
    ): Promise<T | null> => {
      const value = await readOptionalJson(
        projectRoot,
        relative(attemptId, artifact),
        maxBytes,
        capture,
      )
      return value === null ? null : verify(value, reservation)
    }
    return Object.freeze({
      volume: await read("05-volume-created.json", verifyPiVolumeCreated),
      gateway: await read("07-gateway-created.json", verifyPiGatewayCreated),
      gatewayCheck: await read("08-gateway-checked.json", verifyPiGatewayCheck),
      gatewayStartIntent: await read("09-gateway-start-intended.json", verifyPiGatewayStartIntent),
      precreateCheck: await read("12-precreate-checked.json", verifyTaskWorldPiPrecreateCheck),
      gatewayTerminal: await read("45-gateway-terminal.json", verifyPiGatewayTerminal),
      exchange: await read(
        "47-gateway-exchange.json",
        verifyPiExchangeRecord,
        TASK_WORLD_PI_EXCHANGE_TRANSPORT_MAX_BYTES,
      ),
      ledger: await read(
        "46-gateway-ledger.json",
        verifyPiLedgerRecord,
        PI_LEDGER_RECORD_MAX_BYTES,
      ),
      gatewayCleanup: await read("51-gateway-cleaned.json", verifyPiGatewayCleanup),
      candidateOwnership: await read("49-candidate-ownership.json", verifyPiCandidateOwnership),
      volumeRemoval: await read("52-volume-removed.json", verifyPiVolumeRemoval),
      candidateCleaned,
    })
  }

  /**
   * For v5 only, checks a shared candidate record (10, 30, receipt, 50) against the journal
   * order before it is written. v1-v4 writes are unchanged: a non-v5 or unreadable reservation
   * returns without validation, exactly as those writes behaved before v5.
   */
  async function verifyTaskWorldPiCandidateWrite(
    attemptId: string,
    change: Readonly<{
      container?: DockerContainerCheckpoint
      terminalObserved?: DockerProcessReceipt
      receipt?: DockerProcessReceipt
      cleanupContainerId?: string | null
    }>,
  ): Promise<void> {
    const snapshot = await inspect(attemptId)
    if (snapshot?.reservation.schema !== "goppi.docker_attempt_reservation.v5") return
    if (snapshot?.reservation.schema !== "goppi.docker_attempt_reservation.v5" || !snapshot.pod)
      throw new TypeError("DOCKER_TASK_WORLD_PI_JOURNAL_ORDER_INVALID")
    const reservation = snapshot.reservation
    const container =
      change.container === undefined
        ? snapshot.container
        : verifyContainerCheckpoint(change.container, reservation)
    const terminalObserved = change.terminalObserved ?? snapshot.terminalObserved
    const receipt = change.receipt ?? snapshot.receipt
    for (const value of [terminalObserved, receipt])
      if (value !== null)
        verifyReceiptBinding(verifyDockerProcessReceipt(value), reservation, container)
    if (change.cleanupContainerId !== undefined)
      verifyCleanupMarker(
        { schema: "goppi.docker_container_cleaned.v1", container_id: change.cleanupContainerId },
        container,
      )
    verifyTaskWorldPiJournalOrder(
      reservation,
      {
        ...snapshot.pod,
        candidateCleaned: snapshot.pod.candidateCleaned || change.cleanupContainerId !== undefined,
      },
      {
        container,
        mountCheck: snapshot.mountCheck,
        startIntended: snapshot.startIntended,
        terminalObserved,
        receipt,
      },
    )
  }

  async function readTaskWorldPiObservation(
    attemptId: string,
  ): Promise<TaskWorldPiAttemptObservation | null> {
    if (!isSafeDockerAttemptId(attemptId)) throw new TypeError("DOCKER_ATTEMPT_ID_INVALID")
    const snapshot = await inspect(attemptId)
    if (snapshot?.reservation.schema !== "goppi.docker_attempt_reservation.v5") return null
    const value = await readOptionalJson(
      projectRoot,
      relative(attemptId, "60-task-world-pi-observation.json"),
      PI_OBSERVATION_MAX_BYTES,
    )
    if (value === null) return null
    return verifyTaskWorldPiAttemptObservation(value, snapshot)
  }

  async function verifyTaskWorldPiLedgerCitations(
    attemptId: string,
    // Exactly what a citation is checked against. The caller builds this before the whole
    // snapshot exists, so a field left out here fails the type check instead of reading as absent.
    snapshot: Readonly<{
      reservation: DockerReservationV5
      pod?: DockerAttemptSnapshot["pod"]
      startIntended: boolean
      terminalObserved: DockerAttemptSnapshot["terminalObserved"]
      container: DockerAttemptSnapshot["container"]
      receipt: DockerAttemptSnapshot["receipt"]
    }>,
    ledger: TaskWorldPiLedgerRecordV2,
    capture?: DockerEvidenceCapture,
  ): Promise<TaskWorldPiCandidateOutputReading> {
    const exchange = snapshot.pod?.exchange
    if (
      exchange === null ||
      exchange === undefined ||
      ledger.exchange.status !== exchange.status ||
      ledger.exchange.reason !== exchange.reason ||
      ledger.exchange.content_digest !== exchange.content_digest
    )
      throw new TypeError("DOCKER_TASK_WORLD_PI_JOURNAL_ORDER_INVALID")
    if (exchange.status === "collected")
      verifyTaskWorldPiExchangeLedgerRelation(
        snapshot.reservation,
        exchange,
        ledger,
        snapshot.pod?.gatewayTerminal ?? null,
      )
    const citation = ledger.candidate_output
    const outputPath = relative(attemptId, PI_CANDIDATE_OUTPUT)
    const text = await readOptionalText(
      projectRoot,
      outputPath,
      taskWorldPiCandidateOutputMaxBytes(
        snapshot.reservation.request.limits.candidate.output_bytes,
      ),
      capture,
    )
    if (citation.state === "missing") {
      const justified =
        text === null &&
        (citation.reason === "candidate_not_started"
          ? !snapshot.startIntended
          : snapshot.startIntended &&
            snapshot.terminalObserved !== null &&
            !snapshot.terminalObserved.output_available)
      if (!justified) throw new TypeError("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
      const unavailable: TaskWorldPiCandidateOutputReading = { kind: "not_available" }
      if (capture !== undefined)
        capture.artifacts.pi_candidate_output = evidenceArtifact(capture, outputPath, null)
      return unavailable
    }
    if (text === null) throw new TypeError("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
    const candidate = verifyTaskWorldPiCandidateOutput(
      text,
      snapshot.reservation,
      snapshot.container,
    )
    if (
      candidate.content_digest !== citation.content_digest ||
      (citation.state === "recorded") !== (candidate.output !== null)
    )
      throw new TypeError("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
    const vouched = await readVouchedOutput(snapshot.receipt, async () => candidate)
    const reading: TaskWorldPiCandidateOutputReading =
      vouched.kind === "vouched"
        ? vouched.record.output === null
          ? {
              kind: "withheld",
              reason: vouched.record.withheld ?? "scan_failed",
              content_digest: vouched.record.content_digest,
            }
          : {
              kind: "recorded",
              output: vouched.record.output,
              content_digest: vouched.record.content_digest,
              ...vouched.record.index,
            }
        : vouched.kind === "unvouched"
          ? { kind: "not_vouched" }
          : vouched.kind === "not_recorded"
            ? { kind: "not_recorded" }
            : { kind: "invalid" }
    if (capture !== undefined)
      capture.artifacts.pi_candidate_output = evidenceArtifact(capture, outputPath, reading)
    return reading
  }

  async function readTaskWorldObservation(
    attemptId: string,
  ): Promise<TaskWorldAttemptObservation | null> {
    if (!isSafeDockerAttemptId(attemptId)) throw new TypeError("DOCKER_ATTEMPT_ID_INVALID")
    const value = await readOptionalJson(
      projectRoot,
      relative(attemptId, "60-task-world-observation.json"),
      TASK_WORLD_OBSERVATION_MAX_BYTES,
    )
    if (value === null) return null
    const observation = verifyTaskWorldAttemptObservation(value)
    verifyTaskWorldObservationBinding(observation, await inspect(attemptId), attemptId)
    return observation
  }

  /** A stored `25` record as bytes, whichever version wrote it, or null when there is none. */
  async function readStoredCalibrationOutput(
    attemptId: string,
    reservation: DockerReservationV4,
    capture?: DockerEvidenceCapture,
  ): Promise<CapturedOutput | null> {
    const value = await readOptionalJson(
      projectRoot,
      relative(attemptId, "25-calibration-output.json"),
      CALIBRATION_OUTPUT_MAX_BYTES,
      capture,
    )
    if (value === null) return null
    const output = storedCalibrationOutput(value, reservation.request.limits.output_bytes)
    if (output === null) throw new TypeError("DOCKER_CALIBRATION_OUTPUT_INVALID")
    return output
  }

  async function readCalibrationOutput(
    attemptId: string,
    known?: DockerAttemptSnapshot,
  ): Promise<CapturedOutput | null> {
    if (!isSafeDockerAttemptId(attemptId)) throw new TypeError("DOCKER_ATTEMPT_ID_INVALID")
    let snapshot: DockerAttemptSnapshot | null
    if (known === undefined) {
      snapshot = await inspect(attemptId)
    } else {
      try {
        snapshot = issuedSnapshot(
          root,
          observedNamespace?.identity,
          attemptId,
          readerSession,
          known,
        )
      } catch (cause) {
        throw new TypeError("DOCKER_CALIBRATION_OUTPUT_ATTEMPT_INVALID", { cause })
      }
    }
    if (snapshot === null) return null
    const reservation = snapshot.reservation
    if (
      reservation.schema !== "goppi.docker_attempt_reservation.v4" ||
      reservation.request.attempt_id !== attemptId
    )
      throw new TypeError("DOCKER_CALIBRATION_OUTPUT_ATTEMPT_INVALID")
    const read = await readVouchedOutput(snapshot.receipt, async () => {
      const output = await readStoredCalibrationOutput(attemptId, reservation)
      return output === null
        ? null
        : {
            stdout_digest: output.stdout.digest("stdout"),
            stderr_digest: output.stderr.digest("stderr"),
            output,
          }
    })
    if (read.kind === "unvouched") return null
    if (read.kind !== "vouched") throw new TypeError("DOCKER_CALIBRATION_OUTPUT_RECEIPT_MISMATCH")
    return read.record.output
  }

  async function readTaskWorldPiCandidateOutput(
    attemptId: string,
  ): Promise<TaskWorldPiCandidateOutputReading> {
    if (!isSafeDockerAttemptId(attemptId)) throw new TypeError("DOCKER_ATTEMPT_ID_INVALID")
    try {
      // A v6 live candidate keeps its streams in the same `25` record with the same meaning.
      const live = await inspectTaskWorldPiLiveOrOther(attemptId)
      if (live === null) return { kind: "not_available" }
      const snapshot = live === "other" ? await inspect(attemptId) : null
      if (live === "other" && snapshot === null) return { kind: "not_available" }
      if (
        snapshot !== null &&
        snapshot.reservation.schema !== "goppi.docker_attempt_reservation.v5"
      )
        return { kind: "invalid" }
      const source =
        live !== "other"
          ? {
              receipt: live.receipt,
              reservation: candidateOutputReservation(live.reservation),
              container: live.journal.candidate,
            }
          : snapshot?.reservation.schema === "goppi.docker_attempt_reservation.v5"
            ? {
                receipt: snapshot.receipt,
                reservation: snapshot.reservation,
                container: snapshot.container,
              }
            : null
      if (source === null) return { kind: "invalid" }
      const read = await readVouchedOutput(source.receipt, async () => {
        const text = await readOptionalText(
          projectRoot,
          relative(attemptId, PI_CANDIDATE_OUTPUT),
          taskWorldPiCandidateOutputMaxBytes(
            source.reservation.request.limits.candidate.output_bytes,
          ),
        )
        return text === null
          ? null
          : verifyTaskWorldPiCandidateOutput(text, source.reservation, source.container)
      })
      if (read.kind === "vouched") {
        const { output, index, withheld, content_digest } = read.record
        return output === null
          ? { kind: "withheld", reason: withheld ?? "scan_failed", content_digest }
          : { kind: "recorded", output, content_digest, ...index }
      }
      if (read.kind !== "unvouched")
        return { kind: read.kind === "not_recorded" ? "not_recorded" : "invalid" }
      const stored = await projectFileExists(projectRoot, relative(attemptId, PI_CANDIDATE_OUTPUT))
      return { kind: stored ? "not_vouched" : "not_available" }
    } catch (cause) {
      // Records that fail verification are a verdict; only a failure that may clear is thrown.
      if (storageFailureMayClear(cause)) throw cause
      return { kind: "invalid" }
    }
  }

  /** The v6 journal of an attempt, null without one, or `other` for a v1-v5 journal. */
  async function inspectTaskWorldPiLiveOrOther(
    attemptId: string,
  ): Promise<DockerPiLiveSnapshot | "other" | null> {
    try {
      return await inspectTaskWorldPiLive(attemptId)
    } catch (cause) {
      if (cause instanceof TypeError && cause.message === "DOCKER_RESERVATION_PROFILE_MISMATCH")
        return "other"
      throw cause
    }
  }

  async function readTaskWorldPiCandidateOutputCitation(
    attemptId: string,
  ): Promise<Exclude<TaskWorldPiCandidateOutputCitation, { state: "missing" }> | null> {
    if (!isSafeDockerAttemptId(attemptId)) throw new TypeError("DOCKER_ATTEMPT_ID_INVALID")
    const snapshot = await inspect(attemptId)
    if (snapshot?.reservation.schema !== "goppi.docker_attempt_reservation.v5")
      throw new TypeError("DOCKER_TASK_WORLD_PI_CANDIDATE_OUTPUT_INVALID")
    const text = await readOptionalText(
      projectRoot,
      relative(attemptId, PI_CANDIDATE_OUTPUT),
      taskWorldPiCandidateOutputMaxBytes(
        snapshot.reservation.request.limits.candidate.output_bytes,
      ),
    )
    if (text === null) return null
    const record = verifyTaskWorldPiCandidateOutput(text, snapshot.reservation, snapshot.container)
    return Object.freeze({
      artifact: "25-candidate-output.json",
      state: record.output === null ? "withheld" : "recorded",
      content_digest: record.content_digest,
    })
  }

  /** Every recovery generation of the attempt is released: none holds the journal. */
  async function recoveriesReleased(attemptId: string): Promise<boolean> {
    for (let generation = 0; generation < 4_096; generation += 1) {
      const generationName = String(generation).padStart(8, "0")
      const recovery = await readOptionalJson(
        projectRoot,
        relative(attemptId, `recovery-${generationName}-reserved.json`),
      )
      if (recovery === null) return true
      const recoveryOwnerValue = recoveryOwner(recovery, generation)
      if (recoveryOwnerValue === null) return false
      const release = await readOptionalJson(
        projectRoot,
        relative(attemptId, `recovery-${generationName}-released.json`),
      )
      if (!validRecoveryRelease(release, generation, recoveryOwnerValue.owner)) return false
    }
    return false
  }

  function readGatewayReconciliation(attemptId: string, state: LiveGatewayReconciliation) {
    return readOptionalText(
      projectRoot,
      relative(attemptId, LIVE_GATEWAY_RECONCILIATION_ARTIFACTS[state]),
      256,
    )
  }

  async function inspectTaskWorldPiLive(
    attemptId: string,
    capture?: DockerEvidenceCapture,
  ): Promise<DockerPiLiveSnapshot | null> {
    if (!isSafeDockerAttemptId(attemptId)) throw new TypeError("DOCKER_ATTEMPT_ID_INVALID")
    const reservationText = await readOptionalText(
      projectRoot,
      relative(attemptId, "00-reserved.json"),
      undefined,
      capture,
    )
    if (reservationText === null) return null
    const envelope = JSON.parse(reservationText) as unknown
    if (reservationText !== `${canonicalJson(envelope)}\n`)
      throw new TypeError("DOCKER_STATE_NOT_CANONICAL")
    if (!isRecord(envelope) || envelope["schema"] !== "goppi.docker_attempt_reservation_bound.v3")
      throw new TypeError("DOCKER_RESERVATION_PROFILE_MISMATCH")
    const verified = verifyDockerBoundReservationV3(envelope, {
      attemptId,
      projectScopeId,
      containerName: dockerContainerName(projectScopeId, attemptId),
    })
    const ownerScope = await readOwnerScopeRecord(
      attemptId,
      verified.reservation,
      createHash("sha256").update(reservationText, "utf8").digest("hex"),
      capture,
    )
    const records: Partial<Record<TaskWorldPiLiveRecordKey, unknown>> = {}
    for (const [key, artifact] of Object.entries(TASK_WORLD_PI_LIVE_RECORD_ARTIFACTS))
      records[key as TaskWorldPiLiveRecordKey] = await readOptionalJson(
        projectRoot,
        relative(attemptId, artifact),
        key === "exchange"
          ? TASK_WORLD_PI_LIVE_EXCHANGE_MAX_BYTES
          : key === "ledger"
            ? TASK_WORLD_PI_LIVE_LEDGER_MAX_BYTES
            : undefined,
        capture,
      )
    const terminal = records.terminal
    if (terminal !== null && terminal !== undefined) {
      if (
        !isRecord(terminal) ||
        terminal["schema"] !== "goppi.docker_terminal_observed.v1" ||
        Object.keys(terminal).length !== 2
      )
        throw new TypeError("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
    }
    const candidateOutputText = await readOptionalText(
      projectRoot,
      relative(attemptId, TASK_WORLD_PI_LIVE_CANDIDATE_OUTPUT),
      taskWorldPiCandidateOutputMaxBytes(
        verified.reservation.request.limits.candidate.output_bytes,
      ),
      capture,
    )
    const receiptValue = await readOptionalJson(
      projectRoot,
      relative(attemptId, "receipt.json"),
      undefined,
      capture,
    )
    const receiptPersistedValue = await readOptionalJson(
      projectRoot,
      relative(attemptId, "40-receipt-persisted.json"),
      undefined,
      capture,
    )
    const verifiedJournal = verifyTaskWorldPiLiveJournal(verified.reservation, {
      records,
      candidateOutputText,
      receipt: receiptValue,
      receiptPersisted: receiptPersistedValue,
    })
    // The operational records guide cleanup only. Keep them outside the captured evidence.
    const { journal } = verifiedJournal
    const checkCreate =
      journal.workspaceSeeded?.status === "seeded" &&
      journal.gatewayCreated?.container_id == null &&
      journal.gatewayCleaned === null
    const gatewayCreateUnconfirmed =
      checkCreate &&
      (await readGatewayReconciliation(attemptId, "create_unconfirmed").catch(() => "")) !== null
    // A legacy outcome_unconfirmed record could include an Engine refusal. Require positive
    // evidence of rejection before treating a missing gateway as settled in recovery.
    const gatewayCreateRejected =
      checkCreate &&
      !gatewayCreateUnconfirmed &&
      (await readGatewayReconciliation(attemptId, "create_rejected").catch(() => null)) ===
        `${canonicalJson(liveGatewayReconciliationRecord("create_rejected"))}\n`
    const state: DockerPiLiveSnapshot = {
      reservation: verified.reservation,
      daemonBinding: verified.daemonBinding,
      reservationEnvelopeDigest: verified.envelopeDigest,
      ownerPidNamespaceIdentity: ownerScope.pidNamespaceIdentity,
      ownerScopeVerified: ownerScope.verified,
      ...verifiedJournal,
      ...(gatewayCreateUnconfirmed ? { gatewayCreateUnconfirmed: true } : {}),
      ...(gatewayCreateRejected ? { gatewayCreateRejected: true } : {}),
    }
    const gatewayRecoveryMissing =
      state.receipt !== null &&
      taskWorldPiLiveGatewayCreateUnresolved(state) &&
      (await readGatewayReconciliation(attemptId, "recovery_missing").catch(() => null)) ===
        `${canonicalJson(liveGatewayReconciliationRecord("recovery_missing"))}\n`
    const snapshot = Object.freeze({
      ...state,
      ...(gatewayRecoveryMissing ? { gatewayRecoveryMissing: true as const } : {}),
    })
    if (capture !== undefined) {
      const outputPath = relative(attemptId, TASK_WORLD_PI_LIVE_CANDIDATE_OUTPUT)
      if (candidateOutputText === null) {
        capture.artifacts.pi_candidate_output = evidenceArtifact(capture, outputPath, null)
      } else {
        const candidateOutput = verifyTaskWorldPiCandidateOutput(
          candidateOutputText,
          candidateOutputReservation(verified.reservation),
          snapshot.journal.candidate,
        )
        const vouched = await readVouchedOutput(snapshot.receipt, async () => candidateOutput)
        const reading: TaskWorldPiCandidateOutputReading =
          vouched.kind === "vouched"
            ? vouched.record.output === null
              ? {
                  kind: "withheld",
                  reason: vouched.record.withheld ?? "scan_failed",
                  content_digest: vouched.record.content_digest,
                }
              : {
                  kind: "recorded",
                  output: vouched.record.output,
                  content_digest: vouched.record.content_digest,
                  ...vouched.record.index,
                }
            : vouched.kind === "unvouched"
              ? { kind: "not_vouched" }
              : vouched.kind === "not_recorded"
                ? { kind: "not_recorded" }
                : { kind: "invalid" }
        capture.artifacts.pi_candidate_output = evidenceArtifact(capture, outputPath, reading)
      }
    }
    return snapshot
  }

  /**
   * The one publication path for every reservation schema, after its schema-specific check:
   * `00-reserved.json` is published once, and a concurrent writer reads the existing journal.
   */
  async function publishReservation<R extends DockerReservation>(
    reservation: R,
    daemonBinding?: DockerDaemonBinding,
    publishGuard?: DockerReservationPublishGuard,
  ): Promise<
    | Readonly<{ kind: "reserved"; reservation: R }>
    | Readonly<{ kind: "existing"; snapshot: DockerAttemptSnapshot }>
  > {
    const attemptId = reservation.attempt_id
    if (process.platform === "linux" && PROCESS_PID_NAMESPACE_IDENTITY === null)
      throw new TypeError("DOCKER_OWNER_SCOPE_UNAVAILABLE")
    await ensurePrivateProjectDirectory(projectRoot, `.goppi/docker-attempts/${attemptId}`)
    await assertNamespaceIdentity()
    const target = await resolveProjectArtifactPath(
      projectRoot,
      relative(attemptId, "00-reserved.json"),
    )
    const record =
      daemonBinding === undefined
        ? reservation
        : reservation.schema === "goppi.docker_attempt_reservation.v4"
          ? sealV4BoundReservation(reservation, daemonBinding)
          : sealBoundReservation(reservation, daemonBinding)
    if (publishGuard !== undefined && !(await publishGuard()))
      throw new TypeError("DOCKER_DAEMON_BINDING_MISMATCH")
    const reservationText = `${canonicalJson(record)}\n`
    const state = await publishPrivateFileNoReplace({
      target,
      artifact: "00-reserved.json",
      content: reservationText,
    })
    if (state === "created") {
      await options.afterReservationPublishedBeforeOwnerScope?.()
      const ownerScope = sealDockerOwnerScopeRecord({
        attempt_id: attemptId,
        owner_instance_id: reservation.owner.instance_id,
        reservation_record_sha256: createHash("sha256")
          .update(reservationText, "utf8")
          .digest("hex"),
        pid_namespace_identity: PROCESS_PID_NAMESPACE_IDENTITY,
      })
      await writeImmutableProjectJson(
        projectRoot,
        relative(attemptId, DOCKER_OWNER_SCOPE_ARTIFACT),
        ownerScope,
        existingAttemptParent,
      )
      const snapshot = await inspect(attemptId)
      if (
        snapshot === null ||
        !ownerScopeMatchesCurrent({
          verified: snapshot.ownerScopeVerified === true,
          pidNamespaceIdentity: snapshot.ownerPidNamespaceIdentity ?? null,
        })
      )
        throw new TypeError("DOCKER_OWNER_SCOPE_PUBLICATION_INVALID")
      return { kind: "reserved", reservation }
    }
    const snapshot = await inspect(attemptId)
    if (snapshot === null) throw new TypeError("DOCKER_RESERVATION_DISAPPEARED")
    return { kind: "existing", snapshot }
  }

  const operations: DockerAttemptStore = Object.freeze({
    owner,
    projectScopeId,
    reserve: async (input, daemonBinding, publishGuard) => {
      const reservation: DockerReservationV1 = Object.freeze({
        schema: "goppi.docker_attempt_reservation.v1",
        ...input,
        owner,
      })
      return publishReservation(reservation, daemonBinding, publishGuard)
    },
    reserveTaskWorld: async (input, daemonBinding, publishGuard) => {
      requireBoundTaskWorldRequest(validateTaskWorldDockerRequestV3(input.request), input)
      const reservation: DockerReservationV3 = Object.freeze({
        schema: "goppi.docker_attempt_reservation.v3",
        ...input,
        owner,
      })
      return publishReservation(reservation, daemonBinding, publishGuard)
    },
    reserveTaskWorldCalibration: async (input, daemonBinding, publishGuard) => {
      requireBoundTaskWorldRequest(validateTaskWorldDockerRequestV4(input.request), input)
      const reservation: DockerReservationV4 = Object.freeze({
        schema: "goppi.docker_attempt_reservation.v4",
        ...input,
        owner,
      })
      return publishReservation(reservation, daemonBinding, publishGuard)
    },
    reserveTaskWorldPi: async (input, daemonBinding, publishGuard) => {
      const reservation: DockerReservationV5 = Object.freeze({
        schema: "goppi.docker_attempt_reservation.v5",
        ...input,
        owner,
      })
      // The same verifier guards the published bytes and every later read of them.
      verifyReservation(
        JSON.parse(canonicalJson(reservation)) as unknown,
        input.attempt_id,
        projectScopeId,
      )
      return publishReservation(reservation, daemonBinding, publishGuard)
    },
    inspect,
    readReservationEnvelope,
    receiptArtifactPresent,
    confirmFirstMutation: async (attemptId, expectedReservation, expectedBinding) => {
      const snapshot = await inspect(attemptId)
      if (
        snapshot === null ||
        !ownerScopeMatchesCurrent({
          verified: snapshot.ownerScopeVerified === true,
          pidNamespaceIdentity: snapshot.ownerPidNamespaceIdentity ?? null,
        }) ||
        canonicalJson(snapshot.reservation) !== canonicalJson(expectedReservation) ||
        canonicalJson(snapshot.daemonBinding) !== canonicalJson(expectedBinding) ||
        snapshot.container !== null ||
        snapshot.mountCheck !== null ||
        snapshot.calibrationInputCheck !== null ||
        snapshot.startIntended ||
        snapshot.runObserved !== null ||
        snapshot.terminalObserved !== null ||
        snapshot.receipt !== null ||
        snapshot.cleanup !== "pending" ||
        (snapshot.pod !== undefined &&
          (snapshot.pod.volume !== null ||
            snapshot.pod.gateway !== null ||
            snapshot.pod.gatewayCheck !== null ||
            snapshot.pod.gatewayStartIntent !== null ||
            snapshot.pod.precreateCheck !== null ||
            snapshot.pod.gatewayTerminal !== null ||
            snapshot.pod.exchange !== null ||
            snapshot.pod.ledger !== null ||
            snapshot.pod.gatewayCleanup !== null ||
            snapshot.pod.candidateOwnership !== null ||
            snapshot.pod.volumeRemoval !== null ||
            snapshot.pod.candidateCleaned))
      )
        return false
      return recoveriesReleased(attemptId)
    },
    reserveTaskWorldPiLive: async (input, daemonBinding, publishGuard) => {
      if (process.platform === "linux" && PROCESS_PID_NAMESPACE_IDENTITY === null)
        throw new TypeError("DOCKER_OWNER_SCOPE_UNAVAILABLE")
      const reservation: DockerReservationV6 = Object.freeze({
        schema: "goppi.docker_attempt_reservation.v6",
        ...input,
        owner,
        names: taskWorldPiLiveNames(dockerContainerName(projectScopeId, input.attempt_id)),
      })
      const record = sealDockerBoundReservationV3(reservation, daemonBinding)
      // The same verifier guards the published bytes and every later read of them.
      verifyDockerBoundReservationV3(JSON.parse(canonicalJson(record)) as unknown, {
        attemptId: input.attempt_id,
        projectScopeId,
        containerName: reservation.names.candidate,
      })
      verifyDaemonBinding(daemonBinding)
      const attemptId = input.attempt_id
      await ensurePrivateProjectDirectory(projectRoot, `.goppi/docker-attempts/${attemptId}`)
      await assertNamespaceIdentity()
      const target = await resolveProjectArtifactPath(
        projectRoot,
        relative(attemptId, "00-reserved.json"),
      )
      if (!(await publishGuard())) throw new TypeError("DOCKER_DAEMON_BINDING_MISMATCH")
      const reservationText = `${canonicalJson(record)}\n`
      const state = await publishPrivateFileNoReplace({
        target,
        artifact: "00-reserved.json",
        content: reservationText,
      })
      if (state === "created") {
        await options.afterReservationPublishedBeforeOwnerScope?.()
        const ownerScope = sealDockerOwnerScopeRecord({
          attempt_id: attemptId,
          owner_instance_id: reservation.owner.instance_id,
          reservation_record_sha256: createHash("sha256")
            .update(reservationText, "utf8")
            .digest("hex"),
          pid_namespace_identity: PROCESS_PID_NAMESPACE_IDENTITY,
        })
        await writeImmutableProjectJson(
          projectRoot,
          relative(attemptId, DOCKER_OWNER_SCOPE_ARTIFACT),
          ownerScope,
          existingAttemptParent,
        )
        const snapshot = await inspectTaskWorldPiLive(attemptId)
        if (
          snapshot === null ||
          !ownerScopeMatchesCurrent({
            verified: snapshot.ownerScopeVerified === true,
            pidNamespaceIdentity: snapshot.ownerPidNamespaceIdentity ?? null,
          })
        )
          throw new TypeError("DOCKER_OWNER_SCOPE_PUBLICATION_INVALID")
        return { kind: "reserved", reservation }
      }
      try {
        const snapshot = await inspectTaskWorldPiLive(attemptId)
        if (snapshot === null) throw new TypeError("DOCKER_RESERVATION_DISAPPEARED")
        return { kind: "existing", snapshot }
      } catch (cause) {
        if (cause instanceof TypeError && cause.message === "DOCKER_RESERVATION_PROFILE_MISMATCH")
          return { kind: "foreign" }
        throw cause
      }
    },
    inspectTaskWorldPiLive,
    confirmTaskWorldPiLiveFirstMutation: async (attemptId, reservation, daemonBinding) => {
      const snapshot = await inspectTaskWorldPiLive(attemptId)
      if (
        snapshot === null ||
        !ownerScopeMatchesCurrent({
          verified: snapshot.ownerScopeVerified === true,
          pidNamespaceIdentity: snapshot.ownerPidNamespaceIdentity ?? null,
        }) ||
        canonicalJson(snapshot.reservation) !== canonicalJson(reservation) ||
        canonicalJson(snapshot.daemonBinding) !== canonicalJson(daemonBinding) ||
        snapshot.receipt !== null ||
        Object.values(snapshot.journal).some((record) => record !== null)
      )
        return false
      return recoveriesReleased(attemptId)
    },
    persistTaskWorldPiLiveRecord: async (attemptId, key, record) => {
      const snapshot = await inspectTaskWorldPiLive(attemptId)
      if (snapshot === null) throw new TypeError("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
      const admitted = admitTaskWorldPiLiveRecord(snapshot, key, record)
      await writeImmutableProjectJson(
        projectRoot,
        relative(attemptId, TASK_WORLD_PI_LIVE_RECORD_ARTIFACTS[key]),
        key === "terminal"
          ? { schema: "goppi.docker_terminal_observed.v1", receipt: admitted }
          : admitted,
        existingAttemptParent,
      )
    },
    persistTaskWorldPiLiveGatewayReconciliation: async (attemptId, state) => {
      const snapshot = await inspectTaskWorldPiLive(attemptId)
      const admissible =
        snapshot !== null &&
        (state === "recovery_missing"
          ? snapshot.receipt !== null &&
            snapshot.journal.gatewayTerminal?.state === "missing" &&
            taskWorldPiLiveGatewayCreateUnresolved(snapshot)
          : snapshot.journal.workspaceSeeded?.status === "seeded" &&
            snapshot.journal.gatewayCreated === null &&
            snapshot.journal.terminal === null)
      if (!admissible) throw new TypeError("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
      if (state === "recovery_missing" && snapshot.gatewayRecoveryMissing) return
      await writeImmutableProjectJson(
        projectRoot,
        relative(attemptId, LIVE_GATEWAY_RECONCILIATION_ARTIFACTS[state]),
        liveGatewayReconciliationRecord(state),
        existingAttemptParent,
      )
    },
    persistTaskWorldPiLiveCandidateOutput: async (attemptId, record) => {
      const snapshot = await inspectTaskWorldPiLive(attemptId)
      // The streams follow the start intent and precede the terminal record that vouches for them.
      if (
        snapshot === null ||
        snapshot.journal.startIntent === null ||
        snapshot.journal.terminal !== null ||
        snapshot.journal.candidateOutput !== null
      )
        throw new TypeError("DOCKER_TASK_WORLD_PI_JOURNAL_ORDER_INVALID")
      const text = serializeTaskWorldPiCandidateOutput(record)
      verifyTaskWorldPiCandidateOutput(
        text,
        candidateOutputReservation(snapshot.reservation),
        snapshot.journal.candidate,
      )
      await writeImmutableProjectText(
        projectRoot,
        relative(attemptId, TASK_WORLD_PI_LIVE_CANDIDATE_OUTPUT),
        text,
        existingAttemptParent,
      )
    },
    persistTaskWorldPiLiveReceipt: async (attemptId, receipt) => {
      let writableReceipt: DockerProcessReceipt
      try {
        writableReceipt = verifyDockerProcessReceipt(receipt)
      } catch {
        throw new TypeError("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
      }
      const snapshot = await inspectTaskWorldPiLive(attemptId)
      if (
        snapshot === null ||
        snapshot.receipt !== null ||
        !taskWorldPiLiveReceiptReady(snapshot.journal) ||
        canonicalJson(snapshot.journal.terminal) !== canonicalJson(writableReceipt)
      )
        throw new TypeError("DOCKER_TASK_WORLD_PI_JOURNAL_ORDER_INVALID")
      await writeImmutableProjectJson(
        projectRoot,
        relative(attemptId, "receipt.json"),
        writableReceipt,
        existingAttemptParent,
      )
      await assertNamespaceIdentity()
      await writeImmutableProjectJson(
        projectRoot,
        relative(attemptId, "40-receipt-persisted.json"),
        {
          schema: "goppi.docker_receipt_persisted.v1",
          receipt_digest: writableReceipt.content_digest,
        },
        existingAttemptParent,
      )
    },
    persistContainerCreateIntent: async (attemptId) => {
      const snapshot = await inspect(attemptId)
      const reservation = snapshot?.reservation
      if (
        snapshot === null ||
        reservation?.schema !== "goppi.docker_attempt_reservation.v1" ||
        snapshot.daemonBinding === null ||
        snapshot.reservationEnvelopeDigest === null ||
        snapshot.container !== null ||
        snapshot.startIntended ||
        snapshot.terminalObserved !== null ||
        snapshot.receipt !== null
      )
        throw new TypeError("DOCKER_CONTAINER_CREATE_INTENT_INVALID")
      const ordinal = snapshot.containerCreateIntents.length + 1
      if (ordinal > DOCKER_CONTAINER_CREATE_INTENTS_WRITE_MAX)
        throw new TypeError("DOCKER_CONTAINER_CREATE_INTENT_EXHAUSTED")
      const payload = {
        schema: "goppi.docker_container_create_intent.v1" as const,
        attempt_id: attemptId,
        request_digest: reservation.request_digest,
        owner_instance_id: reservation.owner.instance_id,
        reservation_envelope_digest: snapshot.reservationEnvelopeDigest,
        daemon_binding: snapshot.daemonBinding,
        ordinal: ordinal as DockerContainerCreateIntent["ordinal"],
      }
      const publication = await writeImmutableProjectJson(
        projectRoot,
        relative(attemptId, containerCreateIntentArtifact(ordinal)),
        sealDockerContainerCreateIntent(payload),
        existingAttemptParent,
      )
      if (publication !== "created") throw new TypeError("DOCKER_CONTAINER_CREATE_INTENT_EXHAUSTED")
    },
    persistContainerCreateOutcome: async (attemptId, outcome) => {
      const snapshot = await inspect(attemptId)
      const reservation = snapshot?.reservation
      if (
        snapshot === null ||
        reservation?.schema !== "goppi.docker_attempt_reservation.v1" ||
        snapshot.daemonBinding === null ||
        snapshot.reservationEnvelopeDigest === null ||
        (snapshot.container !== null && snapshot.container.container_id !== outcome.container_id) ||
        snapshot.containerCreateOutcome !== null ||
        snapshot.terminalObserved !== null ||
        snapshot.receipt !== null ||
        snapshot.containerCreateIntents.length !== 1 ||
        (outcome.calls !== 1 && outcome.calls !== null) ||
        (outcome.calls === null && !outcome.adopted)
      )
        throw new TypeError("DOCKER_CONTAINER_CREATE_OUTCOME_INVALID")
      const record = sealDockerContainerCreateOutcome({
        schema: "goppi.docker_container_create_outcome.v1",
        attempt_id: attemptId,
        request_digest: reservation.request_digest,
        owner_instance_id: reservation.owner.instance_id,
        reservation_envelope_digest: snapshot.reservationEnvelopeDigest,
        daemon_binding: snapshot.daemonBinding,
        container_id: outcome.container_id,
        calls: outcome.calls,
        adopted: outcome.adopted,
      })
      verifyDockerContainerCreateOutcome(
        record,
        {
          reservation,
          daemonBinding: snapshot.daemonBinding,
          journalProfile: snapshot.journalProfile,
          reservationEnvelopeDigest: snapshot.reservationEnvelopeDigest,
        },
        snapshot.containerCreateIntents,
        null,
      )
      await writeImmutableProjectJson(
        projectRoot,
        relative(attemptId, containerCreateOutcomeArtifact()),
        record,
        existingAttemptParent,
      )
      const published = await readOptionalJson(
        projectRoot,
        relative(attemptId, containerCreateOutcomeArtifact()),
      )
      if (
        published === null ||
        canonicalJson(
          verifyDockerContainerCreateOutcome(
            published,
            {
              reservation,
              daemonBinding: snapshot.daemonBinding,
              journalProfile: snapshot.journalProfile,
              reservationEnvelopeDigest: snapshot.reservationEnvelopeDigest,
            },
            snapshot.containerCreateIntents,
            null,
          ),
        ) !== canonicalJson(record)
      )
        throw new TypeError("DOCKER_CONTAINER_CREATE_OUTCOME_PUBLICATION_UNAVAILABLE")
    },
    persistContainer: async (attemptId, checkpoint) => {
      const snapshot = await inspect(attemptId)
      if (snapshot !== null && hasAmbiguousCreateHistory(snapshot))
        throw new TypeError("DOCKER_CREATE_HISTORY_READ_ONLY")
      if (
        snapshot?.reservation.schema === "goppi.docker_attempt_reservation.v1" &&
        (snapshot.containerCreateIntents.length !== 0 ||
          snapshot.containerCreateOutcome !== null) &&
        (snapshot.containerCreateOutcome === null ||
          snapshot.containerCreateOutcome.calls === 2 ||
          snapshot.containerCreateOutcome.container_id !== checkpoint.container_id)
      )
        throw new TypeError("DOCKER_CONTAINER_CREATE_OUTCOME_REQUIRED")
      await verifyTaskWorldPiCandidateWrite(attemptId, { container: checkpoint })
      await writeImmutableProjectJson(
        projectRoot,
        relative(attemptId, "10-container-created.json"),
        checkpoint,
        existingAttemptParent,
      )
    },
    persistMountCheck: async (attemptId, checkpoint) => {
      const snapshot = await inspect(attemptId)
      if (
        snapshot?.reservation.schema !== "goppi.docker_attempt_reservation.v3" &&
        snapshot?.reservation.schema !== "goppi.docker_attempt_reservation.v4" &&
        snapshot?.reservation.schema !== "goppi.docker_attempt_reservation.v5"
      )
        throw new TypeError("DOCKER_MOUNT_CHECK_INVALID")
      verifyMountCheckpoint(checkpoint, snapshot.reservation, snapshot.container)
      await writeImmutableProjectJson(
        projectRoot,
        relative(attemptId, "15-mount-checked.json"),
        checkpoint,
        existingAttemptParent,
      )
    },
    persistCalibrationInputCheck: async (input) => {
      const snapshot = await inspect(input.attempt_id)
      if (snapshot === null) throw new TypeError("DOCKER_CALIBRATION_INPUT_CHECK_INVALID")
      requireRunObservationBeforeLaterWrite(snapshot)
      verifyTaskWorldCalibrationInputCheck(
        input,
        snapshot.reservation,
        snapshot.mountCheck,
        snapshot.receipt,
      )
      await writeImmutableProjectJson(
        projectRoot,
        relative(input.attempt_id, "60-calibration-input-checked.json"),
        input,
        existingAttemptParent,
      )
    },
    persistStartIntent: async (attemptId) => {
      const snapshot = await inspect(attemptId)
      if (snapshot !== null && hasAmbiguousCreateHistory(snapshot))
        throw new TypeError("DOCKER_CREATE_HISTORY_READ_ONLY")
      if (
        (snapshot?.reservation.schema === "goppi.docker_attempt_reservation.v3" ||
          snapshot?.reservation.schema === "goppi.docker_attempt_reservation.v4" ||
          snapshot?.reservation.schema === "goppi.docker_attempt_reservation.v5") &&
        snapshot.mountCheck === null
      )
        throw new TypeError("DOCKER_MOUNT_CHECK_REQUIRED")
      if (
        snapshot?.reservation.schema === "goppi.docker_attempt_reservation.v5" &&
        (snapshot.receipt !== null || snapshot.terminalObserved !== null)
      )
        throw new TypeError("DOCKER_TASK_WORLD_PI_JOURNAL_ORDER_INVALID")
      await writeImmutableProjectJson(
        projectRoot,
        relative(attemptId, "20-start-intended.json"),
        {
          schema: "goppi.docker_start_intended.v1",
          owner_instance_id: owner.instance_id,
        },
        existingAttemptParent,
      )
    },
    persistUnstartedCause: async (attemptId, cause) => {
      const snapshot = await inspect(attemptId)
      requireUnstartedCauseOrder(snapshot)
      verifyUnstartedCause(cause, snapshot.startIntended)
      await writeImmutableProjectJson(
        projectRoot,
        relative(attemptId, "27-unstarted-cause.json"),
        cause,
        existingAttemptParent,
      )
    },
    persistUnstartedCauseUnrecorded: async (attemptId, mark) => {
      requireUnstartedCauseOrder(await inspect(attemptId))
      verifyUnstartedCauseUnrecorded(mark)
      await writeImmutableProjectJson(
        projectRoot,
        relative(attemptId, "28-unstarted-cause-unrecorded.json"),
        mark,
        existingAttemptParent,
      )
    },
    persistRunObserved: async (attemptId, state) => {
      const snapshot = await inspect(attemptId)
      if (
        snapshot === null ||
        !dockerJournalRequiresRunObservation(snapshot.journalProfile) ||
        snapshot.reservationEnvelopeDigest === null ||
        snapshot.reservation.schema !== "goppi.docker_attempt_reservation.v4" ||
        snapshot.reservation.request.operation !== "task_world_attempt_acceptance"
      )
        throw new TypeError("DOCKER_RUN_OBSERVATION_INVALID")
      const ids =
        snapshot.container === null
          ? { container_id: null, image_id: null }
          : {
              container_id: snapshot.container.container_id,
              image_id: snapshot.container.image_id,
            }
      if (state.state === "started" && ids.container_id === null)
        throw new TypeError("DOCKER_RUN_OBSERVATION_INVALID")
      let writer:
        | Readonly<{
            writer_kind: "reservation_owner"
            writer_owner_instance_id: string
          }>
        | Readonly<{
            writer_kind: "recovery_owner"
            writer_owner_instance_id: string
            recovery_generation: number
            recovery_reservation_digest: string
          }>
      if (snapshot.reservation.owner.instance_id === owner.instance_id) {
        writer = {
          writer_kind: "reservation_owner",
          writer_owner_instance_id: owner.instance_id,
        }
      } else {
        const owned = ownedRecoveryGenerations.get(attemptId)
        if (owned === undefined || !owned.active)
          throw new TypeError("DOCKER_RECOVERY_RESERVATION_NOT_OWNED")
        const generationName = String(owned.generation).padStart(8, "0")
        const recovery = await readOptionalJson(
          projectRoot,
          relative(attemptId, `recovery-${generationName}-reserved.json`),
        )
        const recoveryOwnerValue = recoveryOwner(recovery, owned.generation)
        const release = await readOptionalJson(
          projectRoot,
          relative(attemptId, `recovery-${generationName}-released.json`),
        )
        if (recoveryOwnerValue?.owner.instance_id !== owner.instance_id || release !== null)
          throw new TypeError("DOCKER_RECOVERY_RESERVATION_NOT_OWNED")
        writer = {
          writer_kind: "recovery_owner",
          writer_owner_instance_id: owner.instance_id,
          recovery_generation: owned.generation,
          recovery_reservation_digest: recoveryReservationDigest(recovery),
        }
      }
      const record = sealRunObserved({
        attempt_id: attemptId,
        request_digest: snapshot.reservation.request_digest,
        reservation_envelope_digest: snapshot.reservationEnvelopeDigest,
        ...ids,
        ...writer,
        ...state,
      })
      verifyRunObserved(
        record,
        {
          reservation: snapshot.reservation,
          daemonBinding: snapshot.daemonBinding,
          journalProfile: snapshot.journalProfile,
          reservationEnvelopeDigest: snapshot.reservationEnvelopeDigest,
        },
        snapshot.container,
        attemptId,
      )
      await writeImmutableProjectJson(
        projectRoot,
        relative(attemptId, "22-run-observed.json"),
        record,
        existingAttemptParent,
      )
    },
    persistCalibrationOutput: async (attemptId, { stdout, stderr }) => {
      const snapshot = await inspect(attemptId)
      if (
        snapshot?.reservation.schema !== "goppi.docker_attempt_reservation.v4" ||
        !snapshot.startIntended ||
        stdout.byteLength + stderr.byteLength > snapshot.reservation.request.limits.output_bytes
      )
        throw new TypeError("DOCKER_CALIBRATION_OUTPUT_INVALID")
      requireRunObservationBeforeLaterWrite(snapshot)
      await writeImmutableProjectJson(
        projectRoot,
        relative(attemptId, "25-calibration-output.json"),
        {
          schema: "goppi.task_world_calibration_output.v2",
          stdout_base64: stdout.base64(),
          stderr_base64: stderr.base64(),
          stdout_digest: stdout.digest("stdout"),
          stderr_digest: stderr.digest("stderr"),
        },
        existingAttemptParent,
      )
      const stored = await readStoredCalibrationOutput(attemptId, snapshot.reservation)
      if (
        stored?.stdout.digest("stdout") !== stdout.digest("stdout") ||
        stored.stderr.digest("stderr") !== stderr.digest("stderr")
      )
        throw new TypeError("DOCKER_CALIBRATION_OUTPUT_PUBLICATION_INVALID")
    },
    readCalibrationOutput,
    persistTerminalObserved: async (attemptId, receipt) => {
      const snapshot = await inspect(attemptId)
      const writableReceipt = receiptForAttemptWrite(receipt, snapshot)
      if (snapshot !== null) requireRunObservationBeforeLaterWrite(snapshot)
      await verifyTaskWorldPiCandidateWrite(attemptId, { terminalObserved: writableReceipt })
      await writeImmutableProjectJson(
        projectRoot,
        relative(attemptId, "30-terminal-observed.json"),
        {
          schema: "goppi.docker_terminal_observed.v1",
          receipt: writableReceipt,
        },
        existingAttemptParent,
      )
    },
    persistReceipt: async (attemptId, receipt) => {
      const snapshot = await inspect(attemptId)
      const writableReceipt = receiptForAttemptWrite(receipt, snapshot)
      if (snapshot !== null) requireRunObservationBeforeLaterWrite(snapshot)
      await verifyTaskWorldPiCandidateWrite(attemptId, { receipt: writableReceipt })
      await writeImmutableProjectJson(
        projectRoot,
        relative(attemptId, "receipt.json"),
        writableReceipt,
        existingAttemptParent,
      )
      await assertNamespaceIdentity()
      await writeImmutableProjectJson(
        projectRoot,
        relative(attemptId, "40-receipt-persisted.json"),
        {
          schema: "goppi.docker_receipt_persisted.v1",
          receipt_digest: writableReceipt.content_digest,
        },
        existingAttemptParent,
      )
    },
    persistCleanup: async (attemptId, containerId) => {
      const snapshot = await inspect(attemptId)
      if (snapshot !== null && hasAmbiguousCreateHistory(snapshot))
        throw new TypeError("DOCKER_CREATE_HISTORY_READ_ONLY")
      if (snapshot !== null) requireRunObservationBeforeLaterWrite(snapshot)
      await verifyTaskWorldPiCandidateWrite(attemptId, { cleanupContainerId: containerId })
      await writeImmutableProjectJson(
        projectRoot,
        relative(attemptId, "50-container-cleaned.json"),
        {
          schema: "goppi.docker_container_cleaned.v1",
          container_id: containerId,
        },
        existingAttemptParent,
      )
    },
    persistTaskWorldObservation: async (attemptId, input) => {
      if (!isSafeDockerAttemptId(attemptId)) throw new TypeError("DOCKER_ATTEMPT_ID_INVALID")
      const observation = verifyTaskWorldAttemptObservation(input)
      verifyTaskWorldObservationBinding(observation, await inspect(attemptId), attemptId)
      await writeImmutableProjectJson(
        projectRoot,
        relative(attemptId, "60-task-world-observation.json"),
        observation,
        existingAttemptParent,
      )
      const stored = await readTaskWorldObservation(attemptId)
      if (stored?.content_digest !== observation.content_digest)
        throw new TypeError("TASK_WORLD_OBSERVATION_PUBLICATION_UNAVAILABLE")
    },
    readTaskWorldObservation,
    persistTaskWorldPiRecord: async (attemptId, record) => {
      const snapshot = await inspect(attemptId)
      if (snapshot?.reservation.schema !== "goppi.docker_attempt_reservation.v5" || !snapshot.pod)
        throw new TypeError("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
      if (
        snapshot.daemonBinding !== null &&
        (record.schema === "goppi.task_world_pi_gateway_terminal.v1" ||
          record.schema === "goppi.task_world_pi_gateway_cleaned.v1")
      )
        throw new TypeError("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
      const slot = PI_RECORD_SLOTS[record.schema]
      if (slot === undefined) throw new TypeError("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
      const verified = slot.verify(record, snapshot.reservation)
      if (verified.schema === "goppi.task_world_pi_gateway_ledger.v2")
        await verifyTaskWorldPiLedgerCitations(
          attemptId,
          snapshot as DockerAttemptSnapshot & Readonly<{ reservation: DockerReservationV5 }>,
          verified,
        )
      const pod: TaskWorldPiPodJournal = { ...snapshot.pod, [slot.field]: verified }
      verifyTaskWorldPiJournalOrder(snapshot.reservation, pod, {
        container: snapshot.container,
        mountCheck: snapshot.mountCheck,
        startIntended: snapshot.startIntended,
        terminalObserved: snapshot.terminalObserved,
        receipt: snapshot.receipt,
      })
      await writeImmutableProjectJson(
        projectRoot,
        relative(attemptId, slot.artifact),
        verified,
        existingAttemptParent,
      )
    },
    persistTaskWorldPiObservation: async (attemptId, input) => {
      const snapshot = await inspect(attemptId)
      if (snapshot?.reservation.schema !== "goppi.docker_attempt_reservation.v5")
        throw new TypeError("TASK_WORLD_PI_OBSERVATION_INVALID")
      if (
        isRecord(input) &&
        input["schema"] === "goppi.task_world_pi_attempt_observation.v1" &&
        Array.isArray(input["changes"]) &&
        input["changes"].length > TASK_WORLD_RESULT_PATH_LIMIT
      )
        throw new TypeError("TASK_WORLD_PI_OBSERVATION_INVALID")
      const observation = verifyTaskWorldPiAttemptObservation(input, snapshot)
      await writeImmutableProjectJson(
        projectRoot,
        relative(attemptId, "60-task-world-pi-observation.json"),
        observation,
        existingAttemptParent,
      )
      const stored = await readTaskWorldPiObservation(attemptId)
      if (stored?.content_digest !== observation.content_digest)
        throw new TypeError("TASK_WORLD_PI_OBSERVATION_PUBLICATION_UNAVAILABLE")
    },
    readTaskWorldPiObservation,
    persistTaskWorldPiCandidateOutput: async (attemptId, record) => {
      const snapshot = await inspect(attemptId)
      const reservation = snapshot?.reservation
      if (snapshot === null || reservation?.schema !== "goppi.docker_attempt_reservation.v5")
        throw new TypeError("DOCKER_TASK_WORLD_PI_CANDIDATE_OUTPUT_INVALID")
      // The streams follow the start intent and precede the terminal record that vouches for them.
      if (
        !snapshot.startIntended ||
        snapshot.terminalObserved !== null ||
        snapshot.receipt !== null
      )
        throw new TypeError("DOCKER_TASK_WORLD_PI_JOURNAL_ORDER_INVALID")
      // The one text is checked as every later read checks it, its size included, and written.
      const text = serializeTaskWorldPiCandidateOutput(record)
      verifyTaskWorldPiCandidateOutput(text, reservation, snapshot.container)
      await writeImmutableProjectText(
        projectRoot,
        relative(attemptId, PI_CANDIDATE_OUTPUT),
        text,
        existingAttemptParent,
      )
    },
    readTaskWorldPiCandidateOutput,
    readTaskWorldPiCandidateOutputCitation,
    reserveRecovery: async (attemptId) => {
      // A v6 journal has its own reader; v1-v5 journals keep the attempt reader and create history.
      const live = await inspectTaskWorldPiLiveOrOther(attemptId)
      const other = live === "other" ? await inspect(attemptId) : null
      const snapshot = live === "other" ? other : live
      if (
        snapshot === null ||
        !ownerScopeMatchesCurrent({
          verified: snapshot.ownerScopeVerified === true,
          pidNamespaceIdentity: snapshot.ownerPidNamespaceIdentity ?? null,
        })
      )
        throw new TypeError("DOCKER_OWNER_SCOPE_READ_ONLY")
      if (other !== null && hasAmbiguousCreateHistory(other))
        throw new TypeError("DOCKER_CREATE_HISTORY_READ_ONLY")
      const owned = ownedRecoveryGenerations.get(attemptId)
      if (owned !== undefined) {
        if (owned.active) return "existing"
        const generationName = String(owned.generation).padStart(8, "0")
        const release = await readOptionalJson(
          projectRoot,
          relative(attemptId, `recovery-${generationName}-released.json`),
        )
        if (release === null) {
          owned.active = true
          return "reserved"
        }
        if (!validRecoveryRelease(release, owned.generation, owner))
          throw new TypeError("DOCKER_RECOVERY_RELEASE_INVALID")
        ownedRecoveryGenerations.delete(attemptId)
      }
      for (let generation = 0; generation < 4_096; generation += 1) {
        const generationName = String(generation).padStart(8, "0")
        const reservationPath = relative(attemptId, `recovery-${generationName}-reserved.json`)
        const releasePath = relative(attemptId, `recovery-${generationName}-released.json`)
        const existing = await readOptionalJson(projectRoot, reservationPath)
        if (existing !== null) {
          const existingRecoveryOwner = recoveryOwner(existing, generation)
          if (existingRecoveryOwner === null) return "existing"
          const released = await readOptionalJson(projectRoot, releasePath)
          // An unreleased generation is taken over only where recovery may change the journal.
          if (
            !validRecoveryRelease(released, generation, existingRecoveryOwner.owner) &&
            dockerRecoveryAuthority(
              existingRecoveryOwner.owner,
              true,
              PROCESS_HOST,
              existingRecoveryOwner.pidNamespaceIdentity,
            ).kind !== "authorized"
          )
            return "existing"
          continue
        }
        if (process.platform === "linux" && PROCESS_PID_NAMESPACE_IDENTITY === null)
          throw new TypeError("DOCKER_OWNER_SCOPE_UNAVAILABLE")
        const reservation = {
          schema: "goppi.docker_recovery_reservation.v2",
          generation,
          owner,
          pid_namespace_identity: PROCESS_PID_NAMESPACE_IDENTITY,
        }
        const target = await resolveProjectArtifactPath(projectRoot, reservationPath)
        await ensureIgnoreFile(projectRoot, reservationPath)
        const state = await publishPrivateFileNoReplace({
          target,
          artifact: `recovery-${generationName}-reserved.json`,
          content: `${canonicalJson(reservation)}\n`,
        })
        if (state === "existing") return "existing"
        ownedRecoveryGenerations.set(attemptId, { generation, active: true })
        await options.afterRecoveryReserved?.(attemptId)
        return "reserved"
      }
      return "existing"
    },
    releaseRecovery: async (attemptId) => {
      const owned = ownedRecoveryGenerations.get(attemptId)
      if (owned === undefined || !owned.active)
        throw new TypeError("DOCKER_RECOVERY_RESERVATION_NOT_OWNED")
      const generationName = String(owned.generation).padStart(8, "0")
      try {
        await writeImmutableProjectJson(
          projectRoot,
          relative(attemptId, `recovery-${generationName}-released.json`),
          {
            schema: "goppi.docker_recovery_release.v1",
            generation: owned.generation,
            owner_instance_id: owner.instance_id,
          },
          existingAttemptParent,
        )
        await options.afterRecoveryReleasePublished?.()
        ownedRecoveryGenerations.delete(attemptId)
      } catch (cause) {
        owned.active = false
        throw cause
      }
    },
  })

  // Only the identity-checked entry points escape the store owner.
  const guarded: DockerAttemptStore = Object.freeze({
    owner,
    projectScopeId,
    reserve: (input, daemonBinding, publishGuard) =>
      withBoundNamespace(() => operations.reserve(input, daemonBinding, publishGuard)),
    reserveTaskWorld: (input, daemonBinding, publishGuard) =>
      withBoundNamespace(() => operations.reserveTaskWorld(input, daemonBinding, publishGuard)),
    reserveTaskWorldCalibration: (input, daemonBinding, publishGuard) =>
      withBoundNamespace(() =>
        operations.reserveTaskWorldCalibration(input, daemonBinding, publishGuard),
      ),
    reserveTaskWorldPi: (input, daemonBinding, publishGuard) =>
      withBoundNamespace(() => operations.reserveTaskWorldPi(input, daemonBinding, publishGuard)),
    reserveTaskWorldPiLive: (input, daemonBinding, publishGuard) =>
      withBoundNamespace(() =>
        operations.reserveTaskWorldPiLive(input, daemonBinding, publishGuard),
      ),
    inspectTaskWorldPiLive: (attemptId) =>
      lookUpAttempt(attemptId, () => operations.inspectTaskWorldPiLive(attemptId)),
    confirmTaskWorldPiLiveFirstMutation: (attemptId, reservation, daemonBinding) =>
      withBoundNamespace(() =>
        operations.confirmTaskWorldPiLiveFirstMutation(attemptId, reservation, daemonBinding),
      ),
    persistTaskWorldPiLiveRecord: (attemptId, key, record) =>
      withBoundNamespace(() => operations.persistTaskWorldPiLiveRecord(attemptId, key, record)),
    persistTaskWorldPiLiveGatewayReconciliation: (attemptId, state) =>
      withBoundNamespace(() =>
        operations.persistTaskWorldPiLiveGatewayReconciliation(attemptId, state),
      ),
    persistTaskWorldPiLiveCandidateOutput: (attemptId, record) =>
      withBoundNamespace(() => operations.persistTaskWorldPiLiveCandidateOutput(attemptId, record)),
    persistTaskWorldPiLiveReceipt: (attemptId, receipt) =>
      withBoundNamespace(() => operations.persistTaskWorldPiLiveReceipt(attemptId, receipt)),
    inspect: (attemptId, known) =>
      lookUpAttempt(attemptId, () => operations.inspect(attemptId, known)),
    readReservationEnvelope: (attemptId) =>
      lookUpAttempt(attemptId, () => operations.readReservationEnvelope(attemptId)),
    receiptArtifactPresent: (attemptId) =>
      withBoundNamespace(() => operations.receiptArtifactPresent(attemptId)),
    confirmFirstMutation: (attemptId, reservation, daemonBinding) =>
      withBoundNamespace(() =>
        operations.confirmFirstMutation(attemptId, reservation, daemonBinding),
      ),
    persistContainer: (attemptId, checkpoint) =>
      withBoundNamespace(() => operations.persistContainer(attemptId, checkpoint)),
    persistContainerCreateIntent: (attemptId) =>
      withBoundNamespace(() => operations.persistContainerCreateIntent(attemptId)),
    persistContainerCreateOutcome: (attemptId, outcome) =>
      withBoundNamespace(() => operations.persistContainerCreateOutcome(attemptId, outcome)),
    persistMountCheck: (attemptId, checkpoint) =>
      withBoundNamespace(() => operations.persistMountCheck(attemptId, checkpoint)),
    persistCalibrationInputCheck: (input) =>
      withBoundNamespace(() => operations.persistCalibrationInputCheck(input)),
    persistStartIntent: (attemptId) =>
      withBoundNamespace(() => operations.persistStartIntent(attemptId)),
    persistUnstartedCause: (attemptId, cause) =>
      withBoundNamespace(() => operations.persistUnstartedCause(attemptId, cause)),
    persistUnstartedCauseUnrecorded: (attemptId, mark) =>
      withBoundNamespace(() => operations.persistUnstartedCauseUnrecorded(attemptId, mark)),
    persistRunObserved: (attemptId, state) =>
      withBoundNamespace(() => operations.persistRunObserved(attemptId, state)),
    persistCalibrationOutput: (attemptId, output) =>
      withBoundNamespace(() => operations.persistCalibrationOutput(attemptId, output)),
    readCalibrationOutput: (attemptId, snapshot) =>
      withBoundNamespace(() => operations.readCalibrationOutput(attemptId, snapshot)),
    persistTerminalObserved: (attemptId, receipt) =>
      withBoundNamespace(() => operations.persistTerminalObserved(attemptId, receipt)),
    persistReceipt: (attemptId, receipt) =>
      withBoundNamespace(() => operations.persistReceipt(attemptId, receipt)),
    persistCleanup: (attemptId, containerId) =>
      withBoundNamespace(() => operations.persistCleanup(attemptId, containerId)),
    persistTaskWorldObservation: (attemptId, observation) =>
      withBoundNamespace(() => operations.persistTaskWorldObservation(attemptId, observation)),
    readTaskWorldObservation: (attemptId) =>
      lookUpAttempt(
        attemptId,
        () => operations.readTaskWorldObservation(attemptId),
        undefined,
        "60-task-world-observation.json",
      ),
    persistTaskWorldPiRecord: (attemptId, record) =>
      withBoundNamespace(() => operations.persistTaskWorldPiRecord(attemptId, record)),
    persistTaskWorldPiObservation: (attemptId, observation) =>
      withBoundNamespace(() => operations.persistTaskWorldPiObservation(attemptId, observation)),
    readTaskWorldPiObservation: (attemptId) =>
      withBoundNamespace(() => operations.readTaskWorldPiObservation(attemptId)),
    persistTaskWorldPiCandidateOutput: (attemptId, record) =>
      withBoundNamespace(() => operations.persistTaskWorldPiCandidateOutput(attemptId, record)),
    readTaskWorldPiCandidateOutput: (attemptId) =>
      withBoundNamespace(() => operations.readTaskWorldPiCandidateOutput(attemptId)),
    readTaskWorldPiCandidateOutputCitation: (attemptId) =>
      withBoundNamespace(() => operations.readTaskWorldPiCandidateOutputCitation(attemptId)),
    reserveRecovery: (attemptId) => withBoundNamespace(() => operations.reserveRecovery(attemptId)),
    releaseRecovery: (attemptId) => withBoundNamespace(() => operations.releaseRecovery(attemptId)),
  })
  return Object.freeze({
    store: guarded,
    root,
    namespaceIdentity: observedNamespace?.identity,
    readerSession,
    inspectEvidence: (attemptId) =>
      lookUpAttempt(
        attemptId,
        () => inspectEvidence(attemptId),
        ({ kind }) => kind === "absent",
      ),
    inspectPiLiveEvidence: (attemptId) =>
      lookUpAttempt(
        attemptId,
        () => inspectPiLiveEvidence(attemptId),
        ({ kind }) => kind === "absent",
      ),
  })
}

export function dockerContainerName(projectScopeId: string, attemptId: string): string {
  return `goppi-${projectScopeId}-${createHash("sha256").update(attemptId, "utf8").digest("hex").slice(0, 16)}`
}

/**
 * The one settlement rule the view gate and recovery share: a journal with a receipt that
 * recovery has nothing left to do for. A v1-v4 attempt settles once its container cleanup is
 * recorded; a v5 pod (`pod` given) once its cleanup is final and its `60` delta is stored or can
 * never be derived.
 */
export function dockerAttemptSettled(
  journal: Pick<DockerAttemptSnapshot, "receipt" | "cleanup">,
  pod?: Readonly<{ observed: boolean; derivable: boolean }>,
): boolean {
  if (journal.receipt === null) return false
  if (pod === undefined) return journal.cleanup === "removed"
  return journal.cleanup !== "pending" && (pod.observed || !pod.derivable)
}

/**
 * The one rule for whether a concluded v4 run's journal still needs its input check. A run never
 * started (`interrupted_before_start`) has nothing to check, and one recovered without its terminal
 * observation (`outcome_unknown_after_start`) has no output or end to check it against, so neither
 * waits for one; every other run is concluded only with its check.
 */
export function inputCheckExpected(
  receipt: Pick<DockerProcessReceipt, "termination_reason">,
): boolean {
  return (
    receipt.termination_reason !== "interrupted_before_start" &&
    receipt.termination_reason !== "outcome_unknown_after_start"
  )
}

/**
 * The one input check status of a v4 run, which its first owner and a resumed run both record:
 * sources that no longer match the request come first, then the fixed loader's marker, and without
 * it the receipt tells a completed exit-0 run (`marker_missing`) from any other (`input_unverified`).
 * Stored output that fails its receipt's vouching (`output_unreadable`) shows no marker either way,
 * so it leaves the input unverified.
 */
export function calibrationInputStatus(
  receipt: Pick<DockerProcessReceipt, "termination_reason" | "exit_code">,
  marker: "matches_request" | "unavailable" | "output_unreadable",
  sourceError: "WORKSPACE_SOURCE_INVALID" | "TEST_SOURCE_INVALID" | null,
): TaskWorldCalibrationInputCheck["status"] {
  if (sourceError === "WORKSPACE_SOURCE_INVALID") return "workspace_changed"
  if (sourceError === "TEST_SOURCE_INVALID") return "test_changed"
  if (marker === "matches_request") return "matches_request"
  return marker === "unavailable" &&
    receipt.termination_reason === "completed" &&
    receipt.exit_code === 0
    ? "marker_missing"
    : "input_unverified"
}

export type DockerRecoveryAuthority =
  | Readonly<{ kind: "authorized" }>
  | Readonly<{
      kind: "read_only"
      reason: "other_host" | "owner_alive"
      recorded_hostname: string
    }>

/**
 * Whether recovery may change a journal its recorded owner left: only on the recorded host and,
 * with `requireOwnerGone`, only while no process holds the recorded owner PID
 * (`observeDockerOwner`). Otherwise it names why, with the recorded host name, and the journal is
 * only read.
 */
export function dockerRecoveryAuthority(
  recorded: DockerOwner,
  requireOwnerGone: boolean,
  thisHost: string = PROCESS_HOST,
  recordedPidNamespaceIdentity: string | null | undefined = null,
  ownerScopeVerified = true,
  observationOptions: DockerOwnerObservationOptions = {},
): DockerRecoveryAuthority {
  const owner = observeDockerOwner(
    recorded,
    thisHost,
    recordedPidNamespaceIdentity,
    observationOptions,
  )
  if (owner.host === "other_host")
    return { kind: "read_only", reason: "other_host", recorded_hostname: recorded.hostname }
  if (!ownerScopeVerified || owner.pid_namespace === "unconfirmed")
    return { kind: "read_only", reason: "owner_alive", recorded_hostname: recorded.hostname }
  if (requireOwnerGone && owner.pid_present)
    return { kind: "read_only", reason: "owner_alive", recorded_hostname: recorded.hostname }
  return { kind: "authorized" }
}

/**
 * Recovery may use a current v5 journal only while its immutable reservation envelope is exactly
 * the one inspected before lock acquisition. Later receipt, cleanup and terminal records select
 * the current branch and therefore are intentionally outside this comparison.
 */
export function dockerRecoveryIdentityMatches(
  expected: DockerAttemptSnapshot,
  current: DockerReservationEnvelope | null,
): boolean {
  return (
    expected.reservation.schema === "goppi.docker_attempt_reservation.v5" &&
    current?.reservation.schema === "goppi.docker_attempt_reservation.v5" &&
    canonicalJson(current.reservation) === canonicalJson(expected.reservation) &&
    current.reservationEnvelopeDigest === expected.reservationEnvelopeDigest &&
    canonicalJson(current.daemonBinding) === canonicalJson(expected.daemonBinding)
  )
}

/** Where a recorded owner ran, seen from this host, and whether a process holds its PID here. */
export type DockerOwnerObservation = Readonly<{
  host: "this_host" | "other_host"
  /** A process with the recorded PID exists on this host; it is not proof it is the owner. */
  pid_present: boolean
  pid_namespace: "verified" | "unconfirmed" | "not_applicable"
}>

/** @internal Optional inputs keep owner-scope decisions deterministic in cross-platform tests. */
export type DockerOwnerObservationOptions = Readonly<{
  platform?: NodeJS.Platform
  currentPidNamespaceIdentity?: string | null
  pidExists?: (pid: number) => boolean
}>

export function classifyDockerPidNamespace(
  recorded: string | null | undefined,
  current: string | null,
  platform: NodeJS.Platform = process.platform,
): DockerOwnerObservation["pid_namespace"] {
  if (platform !== "linux") return "not_applicable"
  return recorded !== undefined && recorded !== null && current !== null && recorded === current
    ? "verified"
    : "unconfirmed"
}

/**
 * The one judgment of a recorded owner, shared by recovery, its lock and the view: the same host
 * only by the recorded name, and present only while a process holds the recorded PID (POSIX
 * `kill(pid, 0)` succeeds, or fails with EPERM for a process this user may not signal; ESRCH means
 * none). Another host's processes cannot be observed.
 */
export function observeDockerOwner(
  recorded: DockerOwner,
  thisHost: string = PROCESS_HOST,
  recordedPidNamespaceIdentity: string | null | undefined = null,
  options: DockerOwnerObservationOptions = {},
): DockerOwnerObservation {
  if (recorded.hostname !== thisHost)
    return { host: "other_host", pid_present: false, pid_namespace: "unconfirmed" }
  const platform = options.platform ?? process.platform
  const currentPidNamespaceIdentity =
    options.currentPidNamespaceIdentity === undefined
      ? PROCESS_PID_NAMESPACE_IDENTITY
      : options.currentPidNamespaceIdentity
  const pidNamespace = classifyDockerPidNamespace(
    recordedPidNamespaceIdentity,
    currentPidNamespaceIdentity,
    platform,
  )
  if (pidNamespace === "unconfirmed")
    return { host: "this_host", pid_present: true, pid_namespace: pidNamespace }
  return {
    host: "this_host",
    pid_present: (options.pidExists ?? dockerOwnerPidExists)(recorded.pid),
    pid_namespace: pidNamespace,
  }
}

function dockerOwnerPidExists(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (cause) {
    const code = typeof cause === "object" && cause !== null && "code" in cause ? cause.code : null
    return code !== "ESRCH"
  }
}

/**
 * A `25` record's streams as bytes: v2 holds their canonical base64, and v1, written before the
 * streams were kept as bytes, their text, whose exact UTF-8 bytes they were. Null when it is
 * neither, holds more than the run's raw cap, or its digests name other bytes.
 */
function storedCalibrationOutput(value: unknown, rawLimit: number): CapturedOutput | null {
  if (!isRecord(value)) return null
  const v1 = value["schema"] === "goppi.task_world_calibration_output.v1"
  if (!v1 && value["schema"] !== "goppi.task_world_calibration_output.v2") return null
  const [stdoutKey, stderrKey] = v1 ? ["stdout", "stderr"] : ["stdout_base64", "stderr_base64"]
  const stream = (text: unknown): CapturedStream | null =>
    !v1
      ? CapturedStream.ofBase64(text)
      : typeof text === "string"
        ? CapturedStream.ofExactText(text)
        : null
  const stdout = stream(value[stdoutKey])
  const stderr = stream(value[stderrKey])
  return stdout !== null &&
    stderr !== null &&
    stdout.byteLength + stderr.byteLength <= rawLimit &&
    Object.keys(value).sort().join(",") ===
      ["schema", stderrKey, "stderr_digest", stdoutKey, "stdout_digest"].sort().join(",") &&
    value["stdout_digest"] === stdout.digest("stdout") &&
    value["stderr_digest"] === stderr.digest("stderr")
    ? { stdout, stderr }
    : null
}

/**
 * The one judgment of a run's stored streams, a v4 test's (`25-calibration-output.json`) and a v5
 * candidate's (`25-candidate-output.json`) alike: a stored record is the run's output only when its
 * receipt vouches for output and names the record's bytes by its two digests. A record no receipt
 * vouches for is not read (`unvouched`); a vouched one that is not stored is `not_recorded`, and one
 * naming other bytes is `mismatch`. A stored record that fails its own verification throws.
 */
async function readVouchedOutput<
  R extends Readonly<{ stdout_digest: string; stderr_digest: string }>,
>(
  receipt: DockerProcessReceipt | null,
  readStored: () => Promise<R | null>,
): Promise<
  | Readonly<{ kind: "vouched"; record: R }>
  | Readonly<{ kind: "unvouched" | "not_recorded" | "mismatch" }>
> {
  if (receipt?.output_available !== true) return { kind: "unvouched" }
  const record = await readStored()
  if (record === null) return { kind: "not_recorded" }
  return record.stdout_digest === receipt.stdout_digest &&
    record.stderr_digest === receipt.stderr_digest
    ? { kind: "vouched", record }
    : { kind: "mismatch" }
}

async function readOptionalJson(
  root: string,
  relative: string,
  maxBytes?: number,
  capture?: DockerEvidenceCapture,
): Promise<unknown | null> {
  const text = await readOptionalText(root, relative, maxBytes, capture)
  if (text === null) return null
  const value = JSON.parse(text) as unknown
  if (text !== `${canonicalJson(value)}\n`) throw new TypeError("DOCKER_STATE_NOT_CANONICAL")
  return value
}

async function readOptionalText(
  root: string,
  relative: string,
  maxBytes?: number,
  capture?: DockerEvidenceCapture,
): Promise<string | null> {
  try {
    const text = await readProjectFile(root, relative, maxBytes === undefined ? {} : { maxBytes })
    captureDockerEvidenceText(capture, relative, text)
    return text
  } catch (cause) {
    if (isMissing(cause)) {
      captureDockerEvidenceText(capture, relative, null)
      return null
    }
    if (capture !== undefined) {
      const previous = capture.records.get(relative)
      capture.records.set(relative, {
        state: "unreadable",
        sha256: previous?.sha256 ?? null,
      })
    }
    throw cause
  }
}

function verifyTaskWorldObservationBinding(
  observation: TaskWorldAttemptObservation,
  snapshot: DockerAttemptSnapshot | null,
  attemptId: string,
): void {
  const result = observation.fixture_result
  if (
    snapshot?.reservation.schema !== "goppi.docker_attempt_reservation.v3" ||
    snapshot.mountCheck === null ||
    snapshot.receipt === null ||
    snapshot.cleanup !== "removed" ||
    snapshot.receipt.termination_reason !== "completed" ||
    snapshot.receipt.exit_code !== 0 ||
    observation.attempt_id !== attemptId ||
    observation.request_digest !== snapshot.reservation.request_digest ||
    result.mount_check_digest !== snapshot.mountCheck.content_digest ||
    result.process_receipt_digest !== snapshot.receipt.content_digest ||
    result.materialize_receipt_digest !==
      snapshot.reservation.request.workspace.materialize_receipt_digest ||
    result.exposure_digest !== snapshot.reservation.request.workspace.exposure_digest ||
    result.delta.base_tree_oid !== snapshot.reservation.request.workspace.base_tree_oid ||
    result.delta.agent_draft_digest !== snapshot.reservation.request.workspace.agent_draft_digest ||
    result.delta.workspace_path !== snapshot.reservation.request.workspace.canonical_path ||
    result.delta.base_file_count !== snapshot.reservation.request.workspace.base_files.length ||
    canonicalJson(observation.workspace_identity_before) !==
      canonicalJson(snapshot.reservation.request.workspace.identity)
  )
    throw new TypeError("TASK_WORLD_OBSERVATION_JOURNAL_BINDING_INVALID")
  verifyTaskWorldDeltaAgainstBaseFiles(
    result.delta,
    snapshot.reservation.request.workspace.base_files,
  )
}

/** A v3/v4 write checks only its request binding; each read runs the full `verifyReservation`. */
function requireBoundTaskWorldRequest(
  validated:
    | Readonly<{
        ok: true
        request: Readonly<{ attempt_id: string; image_repo_digest: string }>
        requestDigest: string
      }>
    | Readonly<{ ok: false }>,
  input: Readonly<{ attempt_id: string; request_digest: string; image_repo_digest: string }>,
): void {
  if (
    !validated.ok ||
    validated.requestDigest !== input.request_digest ||
    validated.request.attempt_id !== input.attempt_id ||
    validated.request.image_repo_digest !== input.image_repo_digest
  )
    throw new TypeError("DOCKER_RESERVATION_INVALID")
}

function sealBoundReservation(
  reservation: DockerReservation,
  daemonBinding: DockerDaemonBinding,
): DockerBoundReservation {
  verifyDaemonBinding(daemonBinding)
  const payload = {
    schema: "goppi.docker_attempt_reservation_bound.v1" as const,
    reservation,
    daemon_binding: daemonBinding,
  }
  return Object.freeze({
    ...payload,
    content_digest: calculateLengthPrefixedSha256([
      "goppi:docker-attempt-reservation-bound:v1",
      canonicalJson(payload),
    ]),
  })
}

function sealV4BoundReservation(
  reservation: DockerReservationV4,
  daemonBinding: DockerDaemonBinding,
): DockerBoundReservationV2 {
  verifyDaemonBinding(daemonBinding)
  const payload = {
    schema: "goppi.docker_attempt_reservation_bound.v2" as const,
    reservation,
    daemon_binding: daemonBinding,
    journal_profile:
      reservation.request.operation === "task_world_attempt_acceptance"
        ? TASK_WORLD_ATTEMPT_RUN_OBSERVATION_PROFILE_V2
        : TASK_WORLD_CALIBRATION_PRE_MOUNT_PROFILE,
  }
  return Object.freeze({
    ...payload,
    content_digest: calculateLengthPrefixedSha256([
      "goppi:docker-attempt-reservation-bound:v2",
      canonicalJson(payload),
    ]),
  })
}

function sealDockerOwnerScopeRecord(
  input: Omit<DockerOwnerScopeRecord, "schema" | "content_digest">,
): DockerOwnerScopeRecord {
  const payload = {
    schema: "goppi.docker_owner_pid_namespace.v1" as const,
    ...input,
  }
  return Object.freeze({
    ...payload,
    content_digest: calculateLengthPrefixedSha256([
      "goppi:docker-owner-pid-namespace:v1",
      canonicalJson(payload),
    ]),
  })
}

function verifyDockerOwnerScopeRecord(
  input: unknown,
  attemptId: string,
  ownerInstanceId: string,
  reservationRecordSha256: string,
): DockerOwnerScopeRecord {
  if (
    !isRecord(input) ||
    Object.keys(input).length !== 6 ||
    input["schema"] !== "goppi.docker_owner_pid_namespace.v1" ||
    input["attempt_id"] !== attemptId ||
    input["owner_instance_id"] !== ownerInstanceId ||
    input["reservation_record_sha256"] !== reservationRecordSha256 ||
    (input["pid_namespace_identity"] !== null &&
      (typeof input["pid_namespace_identity"] !== "string" ||
        input["pid_namespace_identity"].length === 0 ||
        input["pid_namespace_identity"].length > 128))
  )
    throw new TypeError("DOCKER_OWNER_SCOPE_INVALID")
  const { content_digest: contentDigest, ...payload } = input
  if (
    typeof contentDigest !== "string" ||
    contentDigest !==
      calculateLengthPrefixedSha256(["goppi:docker-owner-pid-namespace:v1", canonicalJson(payload)])
  )
    throw new TypeError("DOCKER_OWNER_SCOPE_INVALID")
  return Object.freeze(input as DockerOwnerScopeRecord)
}

function verifyReservationEnvelope(
  input: unknown,
  attemptId: string,
  projectScopeId: string,
): Readonly<{
  reservation: DockerReservation
  daemonBinding: DockerDaemonBinding | null
  journalProfile: DockerJournalProfile | null
  reservationEnvelopeDigest: string | null
}> {
  if (!isRecord(input))
    return {
      reservation: verifyReservation(input, attemptId, projectScopeId),
      daemonBinding: null,
      journalProfile: null,
      reservationEnvelopeDigest: null,
    }
  if (input["schema"] === "goppi.docker_attempt_reservation_bound.v2") {
    if (
      Object.keys(input).length !== 5 ||
      !["schema", "reservation", "daemon_binding", "journal_profile", "content_digest"].every(
        (key) => key in input,
      ) ||
      (input["journal_profile"] !== TASK_WORLD_ATTEMPT_RUN_OBSERVATION_PROFILE &&
        input["journal_profile"] !== TASK_WORLD_ATTEMPT_RUN_OBSERVATION_PROFILE_V2 &&
        input["journal_profile"] !== TASK_WORLD_CALIBRATION_PRE_MOUNT_PROFILE)
    )
      throw new TypeError("DOCKER_RESERVATION_INVALID")
    const binding = input["daemon_binding"]
    verifyDaemonBinding(binding)
    const payload = {
      schema: input["schema"],
      reservation: input["reservation"],
      daemon_binding: binding,
      journal_profile: input["journal_profile"],
    }
    const expected = calculateLengthPrefixedSha256([
      "goppi:docker-attempt-reservation-bound:v2",
      canonicalJson(payload),
    ])
    if (input["content_digest"] !== expected) throw new TypeError("DOCKER_RESERVATION_INVALID")
    const reservation = verifyReservation(input["reservation"], attemptId, projectScopeId)
    if (
      reservation.schema !== "goppi.docker_attempt_reservation.v4" ||
      (input["journal_profile"] === TASK_WORLD_CALIBRATION_PRE_MOUNT_PROFILE
        ? reservation.request.operation !== "task_world_acceptance_calibration"
        : reservation.request.operation !== "task_world_attempt_acceptance")
    )
      throw new TypeError("DOCKER_RESERVATION_INVALID")
    return Object.freeze({
      reservation,
      daemonBinding: Object.freeze({ ...binding }),
      journalProfile: input["journal_profile"] as DockerJournalProfile,
      reservationEnvelopeDigest: expected,
    })
  }
  if (input["schema"] !== "goppi.docker_attempt_reservation_bound.v1")
    return {
      reservation: verifyReservation(input, attemptId, projectScopeId),
      daemonBinding: null,
      journalProfile: null,
      reservationEnvelopeDigest: null,
    }
  if (
    Object.keys(input).length !== 4 ||
    !["schema", "reservation", "daemon_binding", "content_digest"].every((key) => key in input)
  )
    throw new TypeError("DOCKER_RESERVATION_INVALID")
  const binding = input["daemon_binding"]
  verifyDaemonBinding(binding)
  const payload = {
    schema: input["schema"],
    reservation: input["reservation"],
    daemon_binding: binding,
  }
  const expected = calculateLengthPrefixedSha256([
    "goppi:docker-attempt-reservation-bound:v1",
    canonicalJson(payload),
  ])
  if (input["content_digest"] !== expected) throw new TypeError("DOCKER_RESERVATION_INVALID")
  return Object.freeze({
    reservation: verifyReservation(input["reservation"], attemptId, projectScopeId),
    daemonBinding: Object.freeze({ ...binding }),
    journalProfile: null,
    reservationEnvelopeDigest: expected,
  })
}

function verifyDaemonBinding(input: unknown): asserts input is DockerDaemonBinding {
  if (
    !isRecord(input) ||
    Object.keys(input).length !== 2 ||
    !isDockerDaemonIdentifier(input["context_name"], DOCKER_CONTEXT_NAME_MAX_LENGTH) ||
    !isDockerDaemonIdentifier(input["engine_id"], DOCKER_ENGINE_ID_MAX_LENGTH)
  )
    throw new TypeError("DOCKER_RESERVATION_INVALID")
}

function verifyReservation(
  input: unknown,
  attemptId: string,
  projectScopeId: string,
): DockerReservation {
  if (!isRecord(input)) throw new TypeError("DOCKER_RESERVATION_INVALID")
  const owner = input["owner"]
  const isV3 = input["schema"] === "goppi.docker_attempt_reservation.v3"
  const isV4 = input["schema"] === "goppi.docker_attempt_reservation.v4"
  const isV5 = input["schema"] === "goppi.docker_attempt_reservation.v5"
  if (
    !isRecord(owner) ||
    (input["schema"] !== "goppi.docker_attempt_reservation.v1" && !isV3 && !isV4 && !isV5) ||
    input["attempt_id"] !== attemptId ||
    input["project_scope_id"] !== projectScopeId ||
    typeof input["request_digest"] !== "string" ||
    !/^sha256:[a-f0-9]{64}$/.test(input["request_digest"]) ||
    typeof input["image_repo_digest"] !== "string" ||
    !/@sha256:[a-f0-9]{64}$/.test(input["image_repo_digest"]) ||
    typeof input["image_id"] !== "string" ||
    !/^sha256:[a-f0-9]{64}$/.test(input["image_id"]) ||
    input["platform"] !== "linux" ||
    typeof input["architecture"] !== "string" ||
    typeof input["container_name"] !== "string" ||
    typeof owner["pid"] !== "number" ||
    !Number.isSafeInteger(owner["pid"]) ||
    owner["pid"] <= 0 ||
    typeof owner["hostname"] !== "string" ||
    typeof owner["instance_id"] !== "string"
  )
    throw new TypeError("DOCKER_RESERVATION_INVALID")
  if (isV3 || isV4) {
    if (
      Object.keys(input).length !== 11 ||
      !Object.keys(input).every((key) => RESERVATION_V3_KEYS.has(key))
    )
      throw new TypeError("DOCKER_RESERVATION_INVALID")
    const validated = isV3
      ? validateTaskWorldDockerRequestV3(input["request"])
      : validateTaskWorldDockerRequestV4(input["request"])
    if (
      !validated.ok ||
      validated.requestDigest !== input["request_digest"] ||
      validated.request.attempt_id !== attemptId ||
      validated.request.image_repo_digest !== input["image_repo_digest"]
    )
      throw new TypeError("DOCKER_RESERVATION_INVALID")
  }
  if (isV5) verifyTaskWorldPiReservationFields(input, attemptId, projectScopeId)
  return Object.freeze(input as DockerReservation)
}

function verifyTaskWorldPiReservationFields(
  input: Record<string, unknown>,
  attemptId: string,
  projectScopeId: string,
): void {
  const gateway = input["gateway"]
  const validated = validateTaskWorldPiDockerRequestV5(input["request"])
  const name = dockerContainerName(projectScopeId, attemptId)
  if (
    Object.keys(input).length !== 14 ||
    !Object.keys(input).every((key) => RESERVATION_V5_KEYS.has(key)) ||
    !validated.ok ||
    validated.requestDigest !== input["request_digest"] ||
    validated.request.attempt_id !== attemptId ||
    validated.request.candidate.image_repo_digest !== input["image_repo_digest"] ||
    input["container_name"] !== name ||
    input["volume_name"] !== `${name}-sock` ||
    input["collector_name"] !== `${name}-collector` ||
    !isRecord(gateway) ||
    Object.keys(gateway).length !== 3 ||
    gateway["image_repo_digest"] !== validated.request.gateway.image_repo_digest ||
    typeof gateway["image_id"] !== "string" ||
    !/^sha256:[a-f0-9]{64}$/.test(gateway["image_id"]) ||
    gateway["container_name"] !== `${name}-gateway`
  )
    throw new TypeError("DOCKER_RESERVATION_INVALID")
}

export function sealTaskWorldCalibrationMountCheckpoint(
  payload: Omit<TaskWorldCalibrationMountCheckpoint, "content_digest">,
): TaskWorldCalibrationMountCheckpoint {
  return Object.freeze({
    ...payload,
    content_digest: calculateLengthPrefixedSha256([
      "goppi:task-world-calibration-mount-checked:v1",
      canonicalJson(payload),
    ]),
  })
}

export function sealTaskWorldCalibrationInputCheck(
  payload: Omit<TaskWorldCalibrationInputCheck, "content_digest">,
): TaskWorldCalibrationInputCheck {
  return Object.freeze({
    ...payload,
    content_digest: calculateLengthPrefixedSha256([
      "goppi:task-world-calibration-input-check:v1",
      canonicalJson(payload),
    ]),
  })
}

function verifyTaskWorldCalibrationInputCheck(
  input: unknown,
  reservation: DockerReservation,
  mountCheck: DockerAttemptSnapshot["mountCheck"],
  receipt: DockerProcessReceipt | null,
): TaskWorldCalibrationInputCheck {
  if (
    reservation.schema !== "goppi.docker_attempt_reservation.v4" ||
    mountCheck?.schema !== "goppi.task_world_calibration_mount_checked.v1" ||
    receipt === null ||
    !isRecord(input) ||
    Object.keys(input).length !== 7 ||
    !Object.keys(input).every((key) => CALIBRATION_INPUT_CHECK_KEYS.has(key))
  )
    throw new TypeError("DOCKER_CALIBRATION_INPUT_CHECK_INVALID")
  const { content_digest: contentDigest, ...payload } = input
  if (
    input["schema"] !== "goppi.task_world_calibration_input_check.v1" ||
    input["attempt_id"] !== reservation.attempt_id ||
    input["request_digest"] !== reservation.request_digest ||
    input["mount_check_digest"] !== mountCheck.content_digest ||
    input["receipt_digest"] !== receipt.content_digest ||
    !CALIBRATION_INPUT_CHECK_STATUSES.has(String(input["status"])) ||
    contentDigest !==
      calculateLengthPrefixedSha256([
        "goppi:task-world-calibration-input-check:v1",
        canonicalJson(payload),
      ])
  )
    throw new TypeError("DOCKER_CALIBRATION_INPUT_CHECK_INVALID")
  return Object.freeze(input as TaskWorldCalibrationInputCheck)
}

function verifyMountCheckpoint(
  input: unknown,
  reservation: DockerReservation,
  container: DockerContainerCheckpoint | null,
): TaskWorldMountCheckpoint | TaskWorldCalibrationMountCheckpoint | TaskWorldPiMountCheckpoint {
  if (reservation.schema === "goppi.docker_attempt_reservation.v5")
    return verifyTaskWorldPiMountCheckpoint(input, reservation, container)
  return reservation.schema === "goppi.docker_attempt_reservation.v4"
    ? verifyTaskWorldCalibrationMountCheckpoint(input, reservation, container)
    : verifyTaskWorldMountCheckpoint(input, reservation, container)
}

function verifyTaskWorldCalibrationMountCheckpoint(
  input: unknown,
  reservation: DockerReservationV4,
  container: DockerContainerCheckpoint | null,
): TaskWorldCalibrationMountCheckpoint {
  if (
    container === null ||
    !isRecord(input) ||
    Object.keys(input).length !== 16 ||
    !Object.keys(input).every((key) => MOUNT_CHECK_V4_KEYS.has(key))
  )
    throw new TypeError("DOCKER_MOUNT_CHECK_INVALID")
  const { content_digest: contentDigest, ...payload } = input
  if (
    input["schema"] !== "goppi.task_world_calibration_mount_checked.v1" ||
    input["container_id"] !== container.container_id ||
    input["workspace_source"] !== reservation.request.workspace.canonical_path ||
    input["workspace_target"] !== "/work" ||
    input["workspace_rw"] !== false ||
    input["test_source"] !== reservation.request.test.canonical_path ||
    input["test_target"] !== reservation.request.test.target ||
    input["test_rw"] !== false ||
    input["git_tmpfs"] !== "ro,nosuid,nodev,size=1048576,mode=0555" ||
    input["user"] !== "65532:65532" ||
    input["network"] !== "none" ||
    input["readonly_rootfs"] !== true ||
    input["memory_bytes"] !== reservation.request.limits.memory_bytes ||
    input["nano_cpus"] !== reservation.request.limits.cpu_count * 1_000_000_000 ||
    input["pids"] !== reservation.request.limits.pids ||
    contentDigest !==
      calculateLengthPrefixedSha256([
        "goppi:task-world-calibration-mount-checked:v1",
        canonicalJson(payload),
      ])
  )
    throw new TypeError("DOCKER_MOUNT_CHECK_INVALID")
  return Object.freeze(input as TaskWorldCalibrationMountCheckpoint)
}

export function sealTaskWorldMountCheckpoint(
  payload: Omit<TaskWorldMountCheckpoint, "content_digest">,
): TaskWorldMountCheckpoint {
  return Object.freeze({
    ...payload,
    content_digest: calculateLengthPrefixedSha256([
      "goppi:task-world-mount-checked:v1",
      canonicalJson(payload),
    ]),
  })
}

function verifyTaskWorldMountCheckpoint(
  input: unknown,
  reservation: DockerReservation,
  container: DockerContainerCheckpoint | null,
): TaskWorldMountCheckpoint {
  if (
    reservation.schema !== "goppi.docker_attempt_reservation.v3" ||
    container === null ||
    !isRecord(input) ||
    Object.keys(input).length !== 13 ||
    !Object.keys(input).every((key) => MOUNT_CHECK_KEYS.has(key))
  )
    throw new TypeError("DOCKER_MOUNT_CHECK_INVALID")
  const { content_digest: contentDigest, ...payload } = input
  if (
    input["schema"] !== "goppi.task_world_mount_checked.v1" ||
    input["container_id"] !== container.container_id ||
    input["source"] !== reservation.request.workspace.canonical_path ||
    input["target"] !== "/work" ||
    input["rw"] !== true ||
    input["git_tmpfs"] !== "ro,nosuid,nodev,size=1048576,mode=0555" ||
    input["user"] !==
      dockerContainerUserText(
        reservation.request.user,
        requestDockerUserNamespace(reservation.request),
      ) ||
    input["network"] !== "none" ||
    input["readonly_rootfs"] !== true ||
    input["memory_bytes"] !== reservation.request.limits.memory_bytes ||
    input["nano_cpus"] !== reservation.request.limits.cpu_count * 1_000_000_000 ||
    input["pids"] !== reservation.request.limits.pids ||
    contentDigest !==
      calculateLengthPrefixedSha256(["goppi:task-world-mount-checked:v1", canonicalJson(payload)])
  )
    throw new TypeError("DOCKER_MOUNT_CHECK_INVALID")
  return Object.freeze(input as TaskWorldMountCheckpoint)
}

const RESERVATION_V3_KEYS = new Set([
  "schema",
  "attempt_id",
  "request_digest",
  "image_repo_digest",
  "image_id",
  "platform",
  "architecture",
  "container_name",
  "project_scope_id",
  "owner",
  "request",
])
const MOUNT_CHECK_KEYS = new Set([
  "schema",
  "container_id",
  "source",
  "target",
  "rw",
  "git_tmpfs",
  "user",
  "network",
  "readonly_rootfs",
  "memory_bytes",
  "nano_cpus",
  "pids",
  "content_digest",
])
const MOUNT_CHECK_V4_KEYS = new Set([
  "schema",
  "container_id",
  "workspace_source",
  "workspace_target",
  "workspace_rw",
  "test_source",
  "test_target",
  "test_rw",
  "git_tmpfs",
  "user",
  "network",
  "readonly_rootfs",
  "memory_bytes",
  "nano_cpus",
  "pids",
  "content_digest",
])
const CALIBRATION_INPUT_CHECK_KEYS = new Set([
  "schema",
  "attempt_id",
  "request_digest",
  "mount_check_digest",
  "receipt_digest",
  "status",
  "content_digest",
])
const CALIBRATION_INPUT_CHECK_STATUSES = new Set([
  "matches_request",
  "workspace_changed",
  "test_changed",
  "marker_missing",
  "input_unverified",
])

function verifyContainerCheckpoint(
  input: unknown,
  reservation: DockerReservation,
): DockerContainerCheckpoint {
  if (
    !isRecord(input) ||
    input["schema"] !== "goppi.docker_container_created.v1" ||
    typeof input["container_id"] !== "string" ||
    !/^[a-f0-9]{12,64}$/.test(input["container_id"]) ||
    input["container_name"] !== reservation.container_name ||
    input["image_id"] !== reservation.image_id
  )
    throw new TypeError("DOCKER_CONTAINER_CHECKPOINT_INVALID")
  return Object.freeze(input as DockerContainerCheckpoint)
}

function containerCreateIntentArtifact(ordinal: number): string {
  return `05-container-create-intent-${String(ordinal).padStart(8, "0")}.json`
}

function sealDockerContainerCreateIntent(
  payload: Omit<DockerContainerCreateIntent, "content_digest">,
): DockerContainerCreateIntent {
  return Object.freeze({
    ...payload,
    content_digest: calculateLengthPrefixedSha256([
      "goppi:docker-container-create-intent:v1",
      canonicalJson(payload),
    ]),
  })
}

function verifyDockerContainerCreateIntent(
  input: unknown,
  envelope: DockerReservationEnvelope,
  ordinal: DockerContainerCreateIntent["ordinal"],
): DockerContainerCreateIntent {
  const keys = new Set([
    "schema",
    "attempt_id",
    "request_digest",
    "owner_instance_id",
    "reservation_envelope_digest",
    "daemon_binding",
    "ordinal",
    "content_digest",
  ])
  if (
    !isRecord(input) ||
    Object.keys(input).length !== keys.size ||
    !Object.keys(input).every((key) => keys.has(key))
  )
    throw new TypeError("DOCKER_CONTAINER_CREATE_INTENT_INVALID")
  const { content_digest: contentDigest, ...payload } = input
  if (
    envelope.reservation.schema !== "goppi.docker_attempt_reservation.v1" ||
    envelope.daemonBinding === null ||
    envelope.reservationEnvelopeDigest === null ||
    input["schema"] !== "goppi.docker_container_create_intent.v1" ||
    input["attempt_id"] !== envelope.reservation.attempt_id ||
    input["request_digest"] !== envelope.reservation.request_digest ||
    input["owner_instance_id"] !== envelope.reservation.owner.instance_id ||
    input["reservation_envelope_digest"] !== envelope.reservationEnvelopeDigest ||
    !isRecord(input["daemon_binding"]) ||
    canonicalJson(input["daemon_binding"]) !== canonicalJson(envelope.daemonBinding) ||
    input["ordinal"] !== ordinal ||
    typeof contentDigest !== "string" ||
    contentDigest !==
      sealDockerContainerCreateIntent(
        payload as Omit<DockerContainerCreateIntent, "content_digest">,
      ).content_digest
  )
    throw new TypeError("DOCKER_CONTAINER_CREATE_INTENT_INVALID")
  return Object.freeze(input as DockerContainerCreateIntent)
}

function containerCreateOutcomeArtifact(): string {
  return "06-container-create-outcome.json"
}

function sealDockerContainerCreateOutcome(
  payload: Omit<DockerContainerCreateOutcome, "content_digest">,
): DockerContainerCreateOutcome {
  return Object.freeze({
    ...payload,
    content_digest: calculateLengthPrefixedSha256([
      "goppi:docker-container-create-outcome:v1",
      canonicalJson(payload),
    ]),
  })
}

function verifyDockerContainerCreateOutcome(
  input: unknown,
  envelope: DockerReservationEnvelope,
  intents: readonly DockerContainerCreateIntent[],
  container: DockerContainerCheckpoint | null,
): DockerContainerCreateOutcome {
  const keys = new Set([
    "schema",
    "attempt_id",
    "request_digest",
    "owner_instance_id",
    "reservation_envelope_digest",
    "daemon_binding",
    "container_id",
    "calls",
    "adopted",
    "content_digest",
  ])
  if (
    !isRecord(input) ||
    Object.keys(input).length !== keys.size ||
    !Object.keys(input).every((key) => keys.has(key))
  )
    throw new TypeError("DOCKER_CONTAINER_CREATE_OUTCOME_INVALID")
  const { content_digest: contentDigest, ...payload } = input
  const callCount = input["calls"]
  const intentCountMatches =
    (callCount === 1 && intents.length === 1) ||
    (callCount === 2 && intents.length === 2) ||
    (callCount === null && intents.length > 0)
  if (
    envelope.reservation.schema !== "goppi.docker_attempt_reservation.v1" ||
    envelope.daemonBinding === null ||
    envelope.reservationEnvelopeDigest === null ||
    input["schema"] !== "goppi.docker_container_create_outcome.v1" ||
    input["attempt_id"] !== envelope.reservation.attempt_id ||
    input["request_digest"] !== envelope.reservation.request_digest ||
    input["owner_instance_id"] !== envelope.reservation.owner.instance_id ||
    input["reservation_envelope_digest"] !== envelope.reservationEnvelopeDigest ||
    !isRecord(input["daemon_binding"]) ||
    canonicalJson(input["daemon_binding"]) !== canonicalJson(envelope.daemonBinding) ||
    typeof input["container_id"] !== "string" ||
    !/^[a-f0-9]{12,64}$/.test(input["container_id"]) ||
    !intentCountMatches ||
    typeof input["adopted"] !== "boolean" ||
    (callCount === null && !input["adopted"]) ||
    (container !== null && input["container_id"] !== container.container_id) ||
    typeof contentDigest !== "string" ||
    contentDigest !==
      sealDockerContainerCreateOutcome(
        payload as Omit<DockerContainerCreateOutcome, "content_digest">,
      ).content_digest
  )
    throw new TypeError("DOCKER_CONTAINER_CREATE_OUTCOME_INVALID")
  return Object.freeze(input as DockerContainerCreateOutcome)
}

function verifyTerminalObserved(
  input: unknown,
  reservation: DockerReservation,
  container: DockerContainerCheckpoint | null,
): DockerProcessReceipt {
  if (!isRecord(input) || input["schema"] !== "goppi.docker_terminal_observed.v1")
    throw new TypeError("DOCKER_TERMINAL_OBSERVATION_INVALID")
  const receipt = verifyDockerProcessReceipt(input["receipt"])
  verifyReceiptBinding(receipt, reservation, container)
  return receipt
}

function verifyStartIntent(input: unknown, reservation: DockerReservation): void {
  if (
    !isRecord(input) ||
    Object.keys(input).length !== 2 ||
    input["schema"] !== "goppi.docker_start_intended.v1" ||
    input["owner_instance_id"] !== reservation.owner.instance_id
  )
    throw new TypeError("DOCKER_START_INTENT_INVALID")
}

/** `27` and `28` belong to a v1/v2 attempt and precede its terminal record. */
function requireUnstartedCauseOrder(
  snapshot: DockerAttemptSnapshot | null,
): asserts snapshot is DockerAttemptSnapshot {
  if (
    snapshot === null ||
    snapshot.reservation.schema !== "goppi.docker_attempt_reservation.v1" ||
    snapshot.terminalObserved !== null ||
    snapshot.receipt !== null
  )
    throw new TypeError("DOCKER_UNSTARTED_CAUSE_ORDER_INVALID")
}

const UNSTARTED_STEPS: Readonly<Record<string, DockerUnstartedCause["step"]>> = {
  container_missing: "look",
  inspect_unavailable: "look",
  creation_time_unknown: "look",
  caller_stopped: "event_watch",
  watcher_ended_before_create: "event_watch",
  create_event_not_seen: "event_watch",
  watcher_reported_first: "event_watch",
  start_not_reported: "attached_start",
}
const UNSTARTED_EVENTS: readonly unknown[] = ["start", "die", "destroy", "ended"]

/**
 * An attached-start cause follows a start intent and a look's cause precedes one; the watcher can
 * withhold the start either side of the intent, which is journaled right before the start. A CLI end
 * belongs to the watcher that ended or the attached start; `code` is the look's unavailable code or
 * a spawn error's, and `exit_code` a completed call's.
 */
function verifyUnstartedCause(input: unknown, startIntended: boolean): void {
  if (
    !isRecord(input) ||
    Object.keys(input).length !== 7 ||
    input["schema"] !== "goppi.docker_unstarted_cause.v1" ||
    typeof input["reason"] !== "string" ||
    !(DOCKER_UNSTARTED_REASONS as readonly string[]).includes(input["reason"]) ||
    input["step"] !== UNSTARTED_STEPS[input["reason"]]
  )
    throw new TypeError("DOCKER_UNSTARTED_CAUSE_INVALID")
  const { reason, step, event, cli_end: cliEnd, exit_code: exitCode, code } = input
  const watcherEnded =
    reason === "watcher_ended_before_create" ||
    (reason === "watcher_reported_first" && event === "ended")
  if (
    (step === "attached_start" && !startIntended) ||
    (step === "look" && startIntended) ||
    (event === null) !== (reason !== "watcher_reported_first") ||
    (event !== null && !UNSTARTED_EVENTS.includes(event)) ||
    (cliEnd === null
      ? reason === "start_not_reported"
      : !(DOCKER_CLI_ENDS as readonly unknown[]).includes(cliEnd) ||
        !(watcherEnded || reason === "start_not_reported")) ||
    (exitCode === null) !== (cliEnd !== "completed") ||
    (exitCode !== null && !Number.isSafeInteger(exitCode)) ||
    (code === null) !== (reason !== "inspect_unavailable" && cliEnd !== "spawn_error") ||
    (code !== null && (typeof code !== "string" || !DOCKER_UNSTARTED_CODE.test(code)))
  )
    throw new TypeError("DOCKER_UNSTARTED_CAUSE_INVALID")
}

function verifyUnstartedCauseUnrecorded(input: unknown): void {
  if (
    !isRecord(input) ||
    Object.keys(input).length !== 4 ||
    input["schema"] !== "goppi.docker_unstarted_cause_unrecorded.v1" ||
    typeof input["reason"] !== "string" ||
    !(DOCKER_UNSTARTED_REASONS as readonly string[]).includes(input["reason"]) ||
    input["step"] !== UNSTARTED_STEPS[input["reason"]] ||
    typeof input["code"] !== "string" ||
    !DOCKER_UNSTARTED_CODE.test(input["code"])
  )
    throw new TypeError("DOCKER_UNSTARTED_CAUSE_UNRECORDED_INVALID")
}

function requireRunObservationBeforeLaterWrite(snapshot: DockerAttemptSnapshot): void {
  if (dockerJournalRequiresRunObservation(snapshot.journalProfile) && snapshot.runObserved === null)
    throw new TypeError("DOCKER_RUN_OBSERVATION_ORDER_INVALID")
}

const RUN_OBSERVED_LIVE_KEYS = new Set([
  "schema",
  "attempt_id",
  "request_digest",
  "reservation_envelope_digest",
  "container_id",
  "image_id",
  "writer_kind",
  "writer_owner_instance_id",
  "state",
  "basis",
  "content_digest",
])
const RUN_OBSERVED_RECOVERY_KEYS = new Set([
  ...RUN_OBSERVED_LIVE_KEYS,
  "recovery_generation",
  "recovery_reservation_digest",
])

function sealRunObserved(
  input: Omit<DockerRunObserved, "schema" | "content_digest">,
): DockerRunObserved {
  const payload = { schema: "goppi.docker_run_observed.v1" as const, ...input }
  return Object.freeze({
    ...payload,
    content_digest: calculateLengthPrefixedSha256([
      "goppi:docker-run-observed:v1",
      canonicalJson(payload),
    ]),
  })
}

function verifyRunObserved(
  input: unknown,
  envelope: Readonly<{
    reservation: DockerReservation
    daemonBinding: DockerDaemonBinding | null
    journalProfile: DockerJournalProfile | null
    reservationEnvelopeDigest: string | null
  }>,
  container: DockerContainerCheckpoint | null,
  attemptId: string,
): DockerRunObserved {
  if (
    !isRecord(input) ||
    input["schema"] !== "goppi.docker_run_observed.v1" ||
    !dockerJournalRequiresRunObservation(envelope.journalProfile) ||
    envelope.reservationEnvelopeDigest === null ||
    input["attempt_id"] !== attemptId ||
    input["request_digest"] !== envelope.reservation.request_digest ||
    input["reservation_envelope_digest"] !== envelope.reservationEnvelopeDigest ||
    typeof input["writer_owner_instance_id"] !== "string"
  )
    throw new TypeError("DOCKER_RUN_OBSERVATION_INVALID")
  const writerKind = input["writer_kind"]
  const keys = Object.keys(input)
  if (writerKind === "reservation_owner") {
    if (
      keys.length !== RUN_OBSERVED_LIVE_KEYS.size ||
      !keys.every((key) => RUN_OBSERVED_LIVE_KEYS.has(key)) ||
      input["writer_owner_instance_id"] !== envelope.reservation.owner.instance_id
    )
      throw new TypeError("DOCKER_RUN_OBSERVATION_INVALID")
  } else if (writerKind === "recovery_owner") {
    if (
      keys.length !== RUN_OBSERVED_RECOVERY_KEYS.size ||
      !keys.every((key) => RUN_OBSERVED_RECOVERY_KEYS.has(key)) ||
      typeof input["recovery_generation"] !== "number" ||
      !Number.isSafeInteger(input["recovery_generation"]) ||
      input["recovery_generation"] < 0 ||
      input["recovery_generation"] > 4_095 ||
      typeof input["recovery_reservation_digest"] !== "string" ||
      !DIGEST.test(input["recovery_reservation_digest"])
    )
      throw new TypeError("DOCKER_RUN_OBSERVATION_INVALID")
  } else throw new TypeError("DOCKER_RUN_OBSERVATION_INVALID")
  const expectedContainerId = container?.container_id ?? null
  const expectedImageId = container?.image_id ?? null
  if (
    input["container_id"] !== expectedContainerId ||
    input["image_id"] !== expectedImageId ||
    (input["container_id"] === null) !== (input["image_id"] === null)
  )
    throw new TypeError("DOCKER_RUN_OBSERVATION_INVALID")
  const state = input["state"]
  const basis = input["basis"]
  const validState =
    (state === "started" &&
      expectedContainerId !== null &&
      (basis === "docker_start_event" || basis === "container_state_started")) ||
    (state === "closed_without_start" &&
      (basis === "start_not_issued_and_absent" || basis === "start_failed_and_absent")) ||
    (state === "unknown" && basis === "start_status_unresolved")
  if (!validState) throw new TypeError("DOCKER_RUN_OBSERVATION_INVALID")
  const payload = { ...input }
  delete payload["content_digest"]
  if (
    input["content_digest"] !==
    calculateLengthPrefixedSha256(["goppi:docker-run-observed:v1", canonicalJson(payload)])
  )
    throw new TypeError("DOCKER_RUN_OBSERVATION_INVALID")
  return Object.freeze(input as DockerRunObserved)
}

function verifyCleanupMarker(input: unknown, container: DockerContainerCheckpoint | null): void {
  if (
    !isRecord(input) ||
    Object.keys(input).length !== 2 ||
    input["schema"] !== "goppi.docker_container_cleaned.v1" ||
    (container === null
      ? input["container_id"] !== null &&
        (typeof input["container_id"] !== "string" ||
          !/^[a-f0-9]{12,64}$/.test(input["container_id"]))
      : input["container_id"] !== container.container_id)
  )
    throw new TypeError("DOCKER_CLEANUP_MARKER_INVALID")
}

function verifyReceiptPersisted(input: unknown, receipt: DockerProcessReceipt | null): void {
  if (
    !isRecord(input) ||
    Object.keys(input).length !== 2 ||
    input["schema"] !== "goppi.docker_receipt_persisted.v1" ||
    receipt === null ||
    input["receipt_digest"] !== receipt.content_digest
  )
    throw new TypeError("DOCKER_RECEIPT_PERSISTED_INVALID")
}

function verifyReceiptBinding(
  receipt: DockerProcessReceipt,
  reservation: DockerReservation,
  container: DockerContainerCheckpoint | null,
): void {
  if (
    receipt.attempt_id !== reservation.attempt_id ||
    receipt.request_digest !== reservation.request_digest ||
    receipt.image_repo_digest !== reservation.image_repo_digest ||
    receipt.image_id !== reservation.image_id ||
    receipt.platform !== reservation.platform ||
    receipt.architecture !== reservation.architecture ||
    receipt.container_id !== (container?.container_id ?? null)
  )
    throw new TypeError("DOCKER_RECEIPT_BINDING_INVALID")
}

function receiptForAttemptWrite(
  input: DockerProcessReceipt,
  snapshot: DockerAttemptSnapshot | null,
): DockerProcessReceipt {
  if (snapshot === null) throw new TypeError("DOCKER_RECEIPT_WRITE_INVALID")
  if (hasAmbiguousCreateHistory(snapshot)) throw new TypeError("DOCKER_RECEIPT_WRITE_INVALID")
  const receipt = verifyDockerProcessReceipt(input)
  verifyReceiptBinding(receipt, snapshot.reservation, snapshot.container)
  if (
    (snapshot.reservation.schema === "goppi.docker_attempt_reservation.v3" ||
      snapshot.reservation.schema === "goppi.docker_attempt_reservation.v4" ||
      snapshot.reservation.schema === "goppi.docker_attempt_reservation.v5") &&
    snapshot.mountCheck === null &&
    receipt.termination_reason !== "interrupted_before_start" &&
    !(
      snapshot.reservation.schema === "goppi.docker_attempt_reservation.v4" &&
      permitsPreMountUnknown(
        receipt,
        snapshot.journalProfile,
        snapshot.startIntended,
        snapshot.runObserved,
      )
    )
  )
    throw new TypeError("DOCKER_MOUNT_CHECK_REQUIRED")
  return receipt
}

function permitsPreMountUnknown(
  receipt: DockerProcessReceipt,
  profile: DockerJournalProfile | null,
  startIntended: boolean,
  runObserved: DockerRunObserved | null,
): boolean {
  return (
    dockerJournalAllowsPreMountUnknown(profile) &&
    !startIntended &&
    (dockerJournalRequiresRunObservation(profile)
      ? runObserved !== null && runObserved.state !== "closed_without_start"
      : runObserved === null) &&
    receipt.termination_reason === "outcome_unknown_after_start" &&
    !receipt.output_available &&
    receipt.stdout_digest === null &&
    receipt.stderr_digest === null
  )
}

/** A verified new-profile v4 snapshot whose pre-mount unknown is final without an input check. */
export function dockerSnapshotHasFinalPreMountUnknown(snapshot: DockerAttemptSnapshot): boolean {
  return (
    snapshot.reservation.schema === "goppi.docker_attempt_reservation.v4" &&
    snapshot.mountCheck === null &&
    snapshot.receipt !== null &&
    permitsPreMountUnknown(
      snapshot.receipt,
      snapshot.journalProfile,
      snapshot.startIntended,
      snapshot.runObserved,
    )
  )
}

function hasAmbiguousCreateHistory(snapshot: DockerAttemptSnapshot): boolean {
  return snapshot.containerCreateOutcome?.calls === 2 || snapshot.containerCreateIntents.length > 1
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function recoveryOwner(input: unknown, generation: number): DockerRecoveryOwner | null {
  if (
    !isRecord(input) ||
    (input["schema"] !== "goppi.docker_recovery_reservation.v1" &&
      input["schema"] !== "goppi.docker_recovery_reservation.v2") ||
    input["generation"] !== generation ||
    !isRecord(input["owner"])
  )
    return null
  const v2 = input["schema"] === "goppi.docker_recovery_reservation.v2"
  const expectedKeys = v2
    ? ["generation", "owner", "pid_namespace_identity", "schema"]
    : ["generation", "owner", "schema"]
  if (
    v2 &&
    (Object.keys(input).sort().join(",") !== expectedKeys.sort().join(",") ||
      Object.keys(input["owner"]).sort().join(",") !== "hostname,instance_id,pid")
  )
    return null
  const owner = input["owner"]
  if (
    typeof owner["pid"] !== "number" ||
    !Number.isSafeInteger(owner["pid"]) ||
    owner["pid"] <= 0 ||
    typeof owner["hostname"] !== "string" ||
    typeof owner["instance_id"] !== "string"
  )
    return null
  if (
    v2 &&
    input["pid_namespace_identity"] !== null &&
    (typeof input["pid_namespace_identity"] !== "string" ||
      input["pid_namespace_identity"].length === 0 ||
      input["pid_namespace_identity"].length > 128)
  )
    return null
  return {
    owner: owner as DockerOwner,
    pidNamespaceIdentity: v2 ? (input["pid_namespace_identity"] as string | null) : null,
  }
}

function recoveryReservationDigest(input: unknown): string {
  if (!isRecord(input)) throw new TypeError("DOCKER_RECOVERY_RESERVATION_INVALID")
  const version = input["schema"] === "goppi.docker_recovery_reservation.v2" ? "v2" : "v1"
  return calculateLengthPrefixedSha256([
    `goppi:docker-recovery-reservation:${version}`,
    canonicalJson(input),
  ])
}

function validRecoveryRelease(input: unknown, generation: number, owner: DockerOwner): boolean {
  return (
    isRecord(input) &&
    Object.keys(input).length === 3 &&
    input["schema"] === "goppi.docker_recovery_release.v1" &&
    input["generation"] === generation &&
    input["owner_instance_id"] === owner.instance_id
  )
}

const PI_LEDGER_RECORD_MAX_BYTES = 4 * 1024 * 1024
const PI_OBSERVATION_MAX_BYTES = 8 * 1024 * 1024
const RESERVATION_V5_KEYS = new Set([
  ...RESERVATION_V3_KEYS,
  "gateway",
  "volume_name",
  "collector_name",
])
const CONTAINER_ID = /^[a-f0-9]{12,64}$/
const OWNERSHIPS = new Set(["exact", "labels_only", "absent"])
const LEDGER_UNAVAILABLE_REASONS = new Set<string>([
  "ledger_too_large",
  "ledger_unreadable",
  "ledger_encoding_invalid",
  "collector_rejected",
  "volume_missing",
])
export const TASK_WORLD_PI_GIT_TMPFS = "ro,nosuid,nodev,size=1048576,mode=0555" as const
const PI_SCAN_FAILURES = new Set<string>([
  "workspace_invalid",
  "unsupported_tree_entry",
  "resource_limit",
  "workspace_read_failed",
])
const DIGEST = /^sha256:[a-f0-9]{64}$/
const EXCHANGE_MISSING_REASONS = new Set<string>([
  "request_commit_failed",
  "request_not_forwarded",
  "response_commit_failed",
  "response_unavailable_after_recovery",
  "exchange_budget_exceeded",
])
const EXCHANGE_UNAVAILABLE_REASONS = new Set<string>([
  "exchange_missing",
  "exchange_unreadable",
  "exchange_conflict",
  "collector_rejected",
])

type TaskWorldPiOrderBase = Readonly<{
  container: DockerContainerCheckpoint | null
  mountCheck: DockerAttemptSnapshot["mountCheck"]
  startIntended: boolean
  terminalObserved: DockerProcessReceipt | null
  receipt: DockerProcessReceipt | null
}>

/** Rejects a v5 journal whose gateway, volume, candidate and cleanup records are out of order. */
function verifyTaskWorldPiJournalOrder(
  reservation: DockerReservationV5,
  pod: TaskWorldPiPodJournal,
  base: TaskWorldPiOrderBase,
): void {
  const started = base.startIntended
  const gatewayStarted = pod.gatewayStartIntent !== null
  const reasons = [base.terminalObserved, base.receipt].flatMap((receipt) =>
    receipt === null ? [] : [receipt.termination_reason],
  )
  const terminal = pod.gatewayTerminal
  const exchange = pod.exchange
  const ledger = pod.ledger
  const removal = pod.volumeRemoval
  const v2 = reservation.request.profile === "pi_socket_v2"
  if (
    (pod.gateway !== null && pod.volume === null) ||
    (pod.gatewayCheck !== null && pod.gatewayCheck.container_id !== pod.gateway?.container_id) ||
    (gatewayStarted && pod.gatewayCheck === null) ||
    (pod.precreateCheck !== null && !gatewayStarted) ||
    (base.container !== null && pod.precreateCheck?.status !== "matches_request") ||
    (started && base.mountCheck === null) ||
    reasons.some((reason) => (reason === "interrupted_before_start") === started) ||
    // `never_started` is observed (no Docker start time), so it may follow a start intent.
    (terminal !== null &&
      (terminal.container_id !== pod.gateway?.container_id ||
        (terminal.state === "missing") !== (terminal.ownership === "absent") ||
        ((terminal.state === "killed" || terminal.state === "exited_before_kill") &&
          !gatewayStarted))) ||
    (exchange !== null && (!v2 || terminal === null)) ||
    (ledger !== null &&
      (pod.volume === null ||
        (pod.gateway !== null && terminal === null) ||
        (v2 && (exchange === null || ledger.schema !== "goppi.task_world_pi_gateway_ledger.v2")) ||
        (!v2 && ledger.schema !== "goppi.task_world_pi_gateway_ledger.v1") ||
        (ledger.status === "collected" && !gatewayStarted) ||
        (ledger.reason === "gateway_not_started" && gatewayStarted) ||
        (ledger.reason === "ledger_missing" && !gatewayStarted))) ||
    (base.receipt !== null &&
      ((pod.gateway !== null && terminal === null) ||
        (pod.volume !== null && ledger === null) ||
        (v2 &&
          (exchange === null || ledger?.schema !== "goppi.task_world_pi_gateway_ledger.v2")))) ||
    (pod.candidateCleaned && base.receipt === null) ||
    (pod.gatewayCleanup !== null &&
      (base.receipt === null ||
        pod.gatewayCleanup.container_id !== (pod.gateway?.container_id ?? null) ||
        (pod.gatewayCleanup.container_id === null && pod.gatewayCleanup.ownership !== "absent") ||
        !gatewayCleanupMatchesTerminal(pod.gatewayCleanup, terminal, pod.gateway !== null))) ||
    (pod.candidateOwnership !== null &&
      pod.candidateOwnership.container_id !== base.container?.container_id) ||
    (removal !== null &&
      (pod.gatewayCleanup === null ||
        !pod.candidateCleaned ||
        removal.volume_name !== reservation.volume_name ||
        !volumeDispositionMatchesLedger(pod.volume !== null, exchange, ledger, removal.state)))
  )
    throw new TypeError("DOCKER_TASK_WORLD_PI_JOURNAL_ORDER_INVALID")
}

function gatewayCleanupMatchesTerminal(
  cleanup: TaskWorldPiGatewayCleanup,
  terminal: TaskWorldPiGatewayTerminal | null,
  gatewayCreated: boolean,
): boolean {
  if (cleanup.schema === "goppi.task_world_pi_gateway_cleaned.v1") return true
  if (cleanup.disposition === "not_created") return !gatewayCreated && cleanup.source === "cleanup"
  if (!gatewayCreated) return false
  if (cleanup.source === "terminal")
    return (
      terminal?.schema === "goppi.task_world_pi_gateway_terminal.v2" &&
      (terminal.end_disposition === "removed_now" ||
        terminal.end_disposition === "already_missing") &&
      cleanup.disposition === terminal.end_disposition &&
      cleanup.ownership === terminal.ownership
    )
  return (
    terminal === null ||
    terminal.schema === "goppi.task_world_pi_gateway_terminal.v1" ||
    terminal.end_disposition === "observed_stopped"
  )
}

/** A sealed ledger failure keeps the volume; only a captured or absent ledger allows removal. */
function volumeDispositionMatchesLedger(
  created: boolean,
  exchange: TaskWorldPiExchangeRecord | null,
  ledger: TaskWorldPiLedgerRecord | null,
  state: TaskWorldPiVolumeRemoval["state"],
): boolean {
  if (!created) return state === "not_created"
  if (ledger === null) return false
  if (exchange?.status === "unavailable") return state === "retained_for_operator"
  if (ledger.status !== "unavailable") return state === "removed" || state === "missing"
  return ledger.reason === "volume_missing"
    ? state === "missing"
    : state === "retained_for_operator"
}

export function sealTaskWorldPiMountCheckpoint(
  payload: Omit<TaskWorldPiMountCheckpoint, "content_digest">,
): TaskWorldPiMountCheckpoint {
  return Object.freeze({
    ...payload,
    content_digest: calculateLengthPrefixedSha256([
      "goppi:task-world-pi-mount-checked:v1",
      canonicalJson(payload),
    ]),
  })
}

function verifyTaskWorldPiMountCheckpoint(
  input: unknown,
  reservation: DockerReservationV5,
  container: DockerContainerCheckpoint | null,
): TaskWorldPiMountCheckpoint {
  const request = reservation.request
  if (container === null || !isRecord(input)) throw new TypeError("DOCKER_MOUNT_CHECK_INVALID")
  const { content_digest: _digest, ...payload } = input
  const expected = sealTaskWorldPiMountCheckpoint({
    schema: "goppi.task_world_pi_mount_checked.v1",
    container_id: container.container_id,
    workspace_source: request.workspace.canonical_path,
    workspace_target: "/work",
    workspace_rw: true,
    controls_source: request.controls.canonical_path,
    controls_target: "/goppi/controls",
    controls_rw: false,
    volume_name: reservation.volume_name,
    volume_target: "/goppi/gateway",
    volume_rw: false,
    git_tmpfs: TASK_WORLD_PI_GIT_TMPFS,
    user: dockerContainerUserText(request.candidate.user, requestDockerUserNamespace(request)),
    network: "none",
    readonly_rootfs: true,
    memory_bytes: request.limits.candidate.memory_bytes,
    nano_cpus: request.limits.candidate.cpu_count * 1_000_000_000,
    pids: request.limits.candidate.pids,
  })
  if (canonicalJson(input) !== canonicalJson(expected) || Object.keys(payload).length !== 18)
    throw new TypeError("DOCKER_MOUNT_CHECK_INVALID")
  return expected
}

export function sealTaskWorldPiGatewayCheck(
  payload: Omit<TaskWorldPiGatewayCheck, "content_digest">,
): TaskWorldPiGatewayCheck {
  return Object.freeze({
    ...payload,
    content_digest: calculateLengthPrefixedSha256([
      "goppi:task-world-pi-gateway-checked:v1",
      canonicalJson(payload),
    ]),
  })
}

function verifyPiGatewayCheck(input: unknown, reservation: DockerReservationV5) {
  if (!isRecord(input) || typeof input["container_id"] !== "string")
    throw new TypeError("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
  const limits = reservation.request.limits.gateway
  const expected = sealTaskWorldPiGatewayCheck({
    schema: "goppi.task_world_pi_gateway_checked.v1",
    container_id: input["container_id"],
    volume_name: reservation.volume_name,
    volume_target: "/goppi/gateway",
    volume_rw: true,
    user: "0:0",
    network: "none",
    readonly_rootfs: true,
    cap_add: "CHOWN",
    memory_bytes: limits.memory_bytes,
    nano_cpus: limits.cpu_count * 1_000_000_000,
    pids: limits.pids,
    source_digest: reservation.request.gateway.source_digest,
  })
  if (!CONTAINER_ID.test(input["container_id"]) || canonicalJson(input) !== canonicalJson(expected))
    throw new TypeError("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
  return expected
}

function verifyPiVolumeCreated(input: unknown, reservation: DockerReservationV5) {
  return exactRecord<TaskWorldPiVolumeCreated>(input, {
    schema: "goppi.task_world_pi_volume_created.v1",
    volume_name: reservation.volume_name,
  })
}

function verifyPiGatewayCreated(input: unknown, reservation: DockerReservationV5) {
  if (
    !isRecord(input) ||
    typeof input["container_id"] !== "string" ||
    !CONTAINER_ID.test(input["container_id"])
  )
    throw new TypeError("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
  return exactRecord<TaskWorldPiGatewayCreated>(input, {
    schema: "goppi.task_world_pi_gateway_created.v1",
    container_id: input["container_id"],
    container_name: reservation.gateway.container_name,
    image_id: reservation.gateway.image_id,
  })
}

function verifyPiGatewayStartIntent(input: unknown, reservation: DockerReservationV5) {
  return exactRecord<TaskWorldPiGatewayStartIntent>(input, {
    schema: "goppi.task_world_pi_gateway_start_intended.v1",
    owner_instance_id: reservation.owner.instance_id,
  })
}

function verifyPiGatewayTerminal(input: unknown): TaskWorldPiGatewayTerminal {
  const v2 = isRecord(input) && input["schema"] === "goppi.task_world_pi_gateway_terminal.v2"
  if (
    !isRecord(input) ||
    Object.keys(input).length !== (v2 ? 9 : 8) ||
    !OWNERSHIPS.has(String(input["ownership"])) ||
    (!v2 && input["schema"] !== "goppi.task_world_pi_gateway_terminal.v1") ||
    typeof input["container_id"] !== "string" ||
    !CONTAINER_ID.test(input["container_id"]) ||
    !["killed", "exited_before_kill", "never_started", "missing"].includes(
      String(input["state"]),
    ) ||
    (input["exit_code"] !== null && !Number.isSafeInteger(input["exit_code"])) ||
    typeof input["oom_killed"] !== "boolean" ||
    !nullableTimestamp(input["observed_started_at"]) ||
    !nullableTimestamp(input["observed_finished_at"])
  )
    throw new TypeError("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
  if (v2) {
    const disposition = input["end_disposition"]
    const ownership = input["ownership"]
    const state = input["state"]
    if (
      !["observed_stopped", "removed_now", "already_missing"].includes(String(disposition)) ||
      (disposition === "already_missing" && (state !== "missing" || ownership !== "absent")) ||
      (disposition !== "already_missing" && (state === "missing" || ownership === "absent"))
    )
      throw new TypeError("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
  }
  return Object.freeze(input as TaskWorldPiGatewayTerminal)
}

type TaskWorldPiLedgerOutcome =
  | Readonly<{ status: "collected"; text: string }>
  | Readonly<{ status: "absent"; reason: "gateway_not_started" | "ledger_missing" }>
  | Readonly<{ status: "unavailable"; reason: TaskWorldPiLedgerUnavailableReason }>

type TaskWorldPiLedgerOutcomeV2 = TaskWorldPiLedgerOutcome &
  Readonly<{
    exchange: TaskWorldPiExchangeCitation
    candidate_output: TaskWorldPiCandidateOutputCitation
  }>

export function sealTaskWorldPiExchangeRecord(
  reservation: DockerReservationV5,
  outcome:
    | Readonly<{
        status: "collected"
        collector_text: string
        ledger: TaskWorldPiLedgerRecord
        gateway_terminal: TaskWorldPiGatewayTerminal | null
      }>
    | Readonly<{ status: "unavailable"; reason: TaskWorldPiExchangeUnavailableReason }>,
): TaskWorldPiExchangeRecord {
  if (reservation.request.profile !== "pi_socket_v2")
    throw new TypeError("DOCKER_TASK_WORLD_PI_EXCHANGE_INVALID")
  let payload: Omit<TaskWorldPiExchangeRecord, "content_digest">
  if (outcome.status === "unavailable") {
    payload = {
      schema: "goppi.task_world_pi_gateway_exchange.v2",
      attempt_id: reservation.attempt_id,
      request_digest: reservation.request_digest,
      status: "unavailable",
      reason: outcome.reason,
      empty_reason: null,
      slots: [],
    }
  } else {
    const ledger = verifyPiLedgerRecord(outcome.ledger, reservation)
    const slots = parseTaskWorldPiExchangeManifest(outcome.collector_text)
    const events = taskWorldPiLedgerRequestOutcomes(ledger)
    const empty = slots.size === 0 && events.size === 0
    if (
      (empty &&
        !(
          ledger.status === "absent" &&
          ledger.reason === "gateway_not_started" &&
          (outcome.gateway_terminal === null ||
            outcome.gateway_terminal.state === "never_started" ||
            outcome.gateway_terminal.state === "missing")
        )) ||
      (!empty && ledger.status !== "collected")
    )
      throw new TypeError("DOCKER_TASK_WORLD_PI_EXCHANGE_INVALID")
    const ordered: Array<{
      request: number
      request_side: TaskWorldPiExchangeSide
      response_side: TaskWorldPiExchangeSide
    }> = []
    for (const [request, event] of events) {
      const requestSide = slots.get(`${request}:request`)
      const responseSide = slots.get(`${request}:response`)
      if (event.state === "upstream_completed") {
        if (requestSide === undefined || responseSide === undefined)
          throw new TypeError("DOCKER_TASK_WORLD_PI_EXCHANGE_INVALID")
        ordered.push({ request, request_side: requestSide, response_side: responseSide })
        continue
      }
      if (event.state === "unknown_after_forward" || event.state === "forwarded") {
        if (requestSide === undefined || responseSide !== undefined)
          throw new TypeError("DOCKER_TASK_WORLD_PI_EXCHANGE_INVALID")
        const reason =
          event.reason === "response_commit_failed" || event.reason === "exchange_budget_exceeded"
            ? event.reason
            : "response_unavailable_after_recovery"
        ordered.push({
          request,
          request_side: requestSide,
          response_side: { state: "missing", reason },
        })
        continue
      }
      if (event.state === "rejected_before_forward" || event.state === "admitted") {
        if (responseSide !== undefined) throw new TypeError("DOCKER_TASK_WORLD_PI_EXCHANGE_INVALID")
        const missingReason =
          event.reason === "exchange_budget_exceeded"
            ? "exchange_budget_exceeded"
            : "request_commit_failed"
        ordered.push({
          request,
          request_side: requestSide ?? { state: "missing", reason: missingReason },
          response_side: { state: "missing", reason: "request_not_forwarded" },
        })
      }
    }
    if (
      slots.size !==
      ordered.reduce((count, entry) => {
        return (
          count +
          (entry.request_side.state === "missing" ? 0 : 1) +
          (entry.response_side.state === "missing" ? 0 : 1)
        )
      }, 0)
    )
      throw new TypeError("DOCKER_TASK_WORLD_PI_EXCHANGE_INVALID")
    payload = {
      schema: "goppi.task_world_pi_gateway_exchange.v2",
      attempt_id: reservation.attempt_id,
      request_digest: reservation.request_digest,
      status: "collected",
      reason: null,
      empty_reason: empty ? "gateway_not_started" : null,
      slots: ordered,
    }
  }
  return Object.freeze({
    ...payload,
    content_digest: calculateLengthPrefixedSha256([
      "goppi:task-world-pi-gateway-exchange:v2",
      canonicalJson(payload),
    ]),
  })
}

function verifyTaskWorldPiExchangeLedgerRelation(
  reservation: DockerReservationV5,
  exchange: TaskWorldPiExchangeRecord,
  ledger: TaskWorldPiLedgerRecord,
  gatewayTerminal: TaskWorldPiGatewayTerminal | null,
): void {
  const slots: Array<{ name: string; bytes_base64: string }> = []
  for (const entry of exchange.slots) {
    for (const [side, value] of [
      ["request", entry.request_side],
      ["response", entry.response_side],
    ] as const) {
      if (value.state === "missing") continue
      const bytes =
        value.state === "recorded"
          ? taskWorldPiExchangeV2RecordedSlot(Buffer.from(value.base64, "base64"))
          : taskWorldPiExchangeV2WithheldSlot(value.reason, value.sha256)
      slots.push({
        name: `${String(entry.request).padStart(6, "0")}-${side}.slot`,
        bytes_base64: bytes.toString("base64"),
      })
    }
  }
  const expected = sealTaskWorldPiExchangeRecord(reservation, {
    status: "collected",
    collector_text: canonicalJson({ slots }),
    ledger,
    gateway_terminal: gatewayTerminal,
  })
  if (canonicalJson(expected) !== canonicalJson(exchange))
    throw new TypeError("DOCKER_TASK_WORLD_PI_EXCHANGE_INVALID")
}

/** Derives digest, size and counts from the collected bytes; nothing is caller-declared. */
export function sealTaskWorldPiLedgerRecord(
  reservation: DockerReservationV5,
  outcome: TaskWorldPiLedgerOutcomeV2,
): TaskWorldPiLedgerRecordV2
export function sealTaskWorldPiLedgerRecord(
  reservation: DockerReservationV5,
  outcome: TaskWorldPiLedgerOutcome,
): TaskWorldPiLedgerRecordV1
export function sealTaskWorldPiLedgerRecord(
  reservation: DockerReservationV5,
  outcome: TaskWorldPiLedgerOutcome | TaskWorldPiLedgerOutcomeV2,
): TaskWorldPiLedgerRecord {
  const summary =
    outcome.status === "collected"
      ? summarizeTaskWorldPiGatewayLedger(outcome.text, {
          taskId: reservation.request.task_id,
          attemptId: reservation.attempt_id,
        })
      : null
  const v2 = "exchange" in outcome && "candidate_output" in outcome
  if (v2 && reservation.request.profile !== "pi_socket_v2")
    throw new TypeError("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
  const base: Omit<TaskWorldPiLedgerRecordV1, "schema" | "content_digest"> = {
    attempt_id: reservation.attempt_id,
    request_digest: reservation.request_digest,
    status: outcome.status,
    reason:
      outcome.status === "collected"
        ? summary === null
          ? "ledger_invalid"
          : null
        : outcome.reason,
    sha256:
      outcome.status === "collected"
        ? `sha256:${createHash("sha256").update(outcome.text, "utf8").digest("hex")}`
        : null,
    size_bytes: outcome.status === "collected" ? Buffer.byteLength(outcome.text, "utf8") : null,
    text: outcome.status === "collected" ? outcome.text : null,
    summary,
  }
  const payload = v2
    ? {
        schema: "goppi.task_world_pi_gateway_ledger.v2" as const,
        ...base,
        exchange: outcome.exchange,
        candidate_output: outcome.candidate_output,
      }
    : { schema: "goppi.task_world_pi_gateway_ledger.v1" as const, ...base }
  return Object.freeze({
    ...payload,
    content_digest: calculateLengthPrefixedSha256([
      v2 ? "goppi:task-world-pi-gateway-ledger:v2" : "goppi:task-world-pi-gateway-ledger:v1",
      canonicalJson(payload),
    ]),
  })
}

function verifyPiLedgerRecord(input: unknown, reservation: DockerReservationV5) {
  if (!isRecord(input)) throw new TypeError("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
  const status = input["status"]
  const text = input["text"]
  let outcome: TaskWorldPiLedgerOutcome
  if (status === "collected") {
    if (
      typeof text !== "string" ||
      Buffer.byteLength(text, "utf8") > reservation.request.limits.gateway.output_bytes
    )
      throw new TypeError("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
    outcome = { status, text }
  } else if (
    status === "absent" &&
    (input["reason"] === "gateway_not_started" || input["reason"] === "ledger_missing")
  ) {
    outcome = { status, reason: input["reason"] }
  } else if (
    status === "unavailable" &&
    typeof input["reason"] === "string" &&
    LEDGER_UNAVAILABLE_REASONS.has(input["reason"])
  ) {
    outcome = {
      status,
      reason: input["reason"] as TaskWorldPiLedgerUnavailableReason,
    }
  } else throw new TypeError("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
  const expected =
    input["schema"] === "goppi.task_world_pi_gateway_ledger.v2" &&
    validPiExchangeCitation(input["exchange"]) &&
    validPiCandidateOutputCitation(input["candidate_output"])
      ? sealTaskWorldPiLedgerRecord(reservation, {
          ...outcome,
          exchange: input["exchange"],
          candidate_output: input["candidate_output"],
        })
      : sealTaskWorldPiLedgerRecord(reservation, outcome)
  if (canonicalJson(input) !== canonicalJson(expected))
    throw new TypeError("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
  return expected
}

function verifyPiExchangeRecord(
  input: unknown,
  reservation: DockerReservationV5,
): TaskWorldPiExchangeRecord {
  if (!isRecord(input) || input["schema"] !== "goppi.task_world_pi_gateway_exchange.v2")
    throw new TypeError("DOCKER_TASK_WORLD_PI_EXCHANGE_INVALID")
  const unavailable =
    input["status"] === "unavailable" &&
    typeof input["reason"] === "string" &&
    EXCHANGE_UNAVAILABLE_REASONS.has(input["reason"])
      ? sealTaskWorldPiExchangeRecord(reservation, {
          status: "unavailable",
          reason: input["reason"] as TaskWorldPiExchangeUnavailableReason,
        })
      : null
  if (unavailable !== null) {
    if (canonicalJson(input) !== canonicalJson(unavailable) || Object.keys(input).length !== 8)
      throw new TypeError("DOCKER_TASK_WORLD_PI_EXCHANGE_INVALID")
    return unavailable
  }
  if (
    input["status"] !== "collected" ||
    input["attempt_id"] !== reservation.attempt_id ||
    input["request_digest"] !== reservation.request_digest ||
    input["reason"] !== null ||
    (input["empty_reason"] !== null && input["empty_reason"] !== "gateway_not_started") ||
    !Array.isArray(input["slots"]) ||
    typeof input["content_digest"] !== "string" ||
    Object.keys(input).length !== 8
  )
    throw new TypeError("DOCKER_TASK_WORLD_PI_EXCHANGE_INVALID")
  let previous = 0
  let rawBytes = 0
  for (const entry of input["slots"]) {
    if (
      !isRecord(entry) ||
      Object.keys(entry).sort().join(",") !== "request,request_side,response_side" ||
      typeof entry["request"] !== "number" ||
      !Number.isSafeInteger(entry["request"]) ||
      entry["request"] <= previous ||
      !validPiExchangeSide(entry["request_side"]) ||
      !validPiExchangeSide(entry["response_side"])
    )
      throw new TypeError("DOCKER_TASK_WORLD_PI_EXCHANGE_INVALID")
    for (const side of [entry["request_side"], entry["response_side"]]) {
      if (!isRecord(side) || side["state"] !== "recorded") continue
      const bytes = Buffer.from(side["base64"] as string, "base64")
      if (
        bytes.toString("base64") !== side["base64"] ||
        bytes.byteLength !== side["size_bytes"] ||
        `sha256:${createHash("sha256").update(bytes).digest("hex")}` !== side["sha256"]
      )
        throw new TypeError("DOCKER_TASK_WORLD_PI_EXCHANGE_INVALID")
      rawBytes += bytes.byteLength
    }
    previous = entry["request"]
  }
  if (rawBytes > TASK_WORLD_PI_EXCHANGE_RAW_MAX_BYTES)
    throw new TypeError("DOCKER_TASK_WORLD_PI_EXCHANGE_INVALID")
  if ((input["slots"].length === 0) !== (input["empty_reason"] === "gateway_not_started"))
    throw new TypeError("DOCKER_TASK_WORLD_PI_EXCHANGE_INVALID")
  const { content_digest: _digest, ...payload } = input
  const expectedDigest = calculateLengthPrefixedSha256([
    "goppi:task-world-pi-gateway-exchange:v2",
    canonicalJson(payload),
  ])
  if (input["content_digest"] !== expectedDigest)
    throw new TypeError("DOCKER_TASK_WORLD_PI_EXCHANGE_INVALID")
  return Object.freeze(input as TaskWorldPiExchangeRecord)
}

function validPiExchangeSide(input: unknown): input is TaskWorldPiExchangeSide {
  if (!isRecord(input)) return false
  if (input["state"] === "recorded")
    return (
      Object.keys(input).sort().join(",") === "base64,sha256,size_bytes,state" &&
      typeof input["base64"] === "string" &&
      typeof input["size_bytes"] === "number" &&
      Number.isSafeInteger(input["size_bytes"]) &&
      input["size_bytes"] >= 0 &&
      typeof input["sha256"] === "string" &&
      DIGEST.test(input["sha256"])
    )
  if (input["state"] === "withheld")
    return (
      Object.keys(input).sort().join(",") === "reason,sha256,state" &&
      input["reason"] === "credential_detected" &&
      typeof input["sha256"] === "string" &&
      DIGEST.test(input["sha256"])
    )
  return (
    input["state"] === "missing" &&
    Object.keys(input).sort().join(",") === "reason,state" &&
    typeof input["reason"] === "string" &&
    EXCHANGE_MISSING_REASONS.has(input["reason"])
  )
}

function validPiExchangeCitation(input: unknown): input is TaskWorldPiExchangeCitation {
  return (
    isRecord(input) &&
    Object.keys(input).length === 4 &&
    input["artifact"] === "47-gateway-exchange.json" &&
    (input["status"] === "collected" || input["status"] === "unavailable") &&
    (input["reason"] === null ||
      (typeof input["reason"] === "string" && EXCHANGE_UNAVAILABLE_REASONS.has(input["reason"]))) &&
    typeof input["content_digest"] === "string" &&
    DIGEST.test(input["content_digest"])
  )
}

function validPiCandidateOutputCitation(
  input: unknown,
): input is TaskWorldPiCandidateOutputCitation {
  if (!isRecord(input) || input["artifact"] !== "25-candidate-output.json") return false
  if (input["state"] === "recorded" || input["state"] === "withheld")
    return (
      Object.keys(input).length === 3 &&
      typeof input["content_digest"] === "string" &&
      DIGEST.test(input["content_digest"])
    )
  return (
    input["state"] === "missing" &&
    Object.keys(input).length === 4 &&
    (input["reason"] === "candidate_not_started" ||
      input["reason"] === "output_unavailable_after_recovery") &&
    input["content_digest"] === null
  )
}

/** Parses the exchange collector's manifest into verified slot sides, keyed `request:side`. */
export function parseTaskWorldPiExchangeManifest(
  text: string,
): Map<string, TaskWorldPiExchangeSide> {
  if (Buffer.byteLength(text, "utf8") > TASK_WORLD_PI_EXCHANGE_TRANSPORT_MAX_BYTES)
    throw new TypeError("DOCKER_TASK_WORLD_PI_EXCHANGE_INVALID")
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new TypeError("DOCKER_TASK_WORLD_PI_EXCHANGE_INVALID")
  }
  if (
    !isRecord(value) ||
    Object.keys(value).length !== 1 ||
    !Array.isArray(value["slots"]) ||
    canonicalJson(value) !== text
  )
    throw new TypeError("DOCKER_TASK_WORLD_PI_EXCHANGE_INVALID")
  const slots = new Map<string, TaskWorldPiExchangeSide>()
  let rawBytes = 0
  let previous = ""
  for (const entry of value["slots"]) {
    if (
      !isRecord(entry) ||
      Object.keys(entry).sort().join(",") !== "bytes_base64,name" ||
      typeof entry["name"] !== "string" ||
      typeof entry["bytes_base64"] !== "string" ||
      entry["name"] <= previous
    )
      throw new TypeError("DOCKER_TASK_WORLD_PI_EXCHANGE_INVALID")
    const match = /^(\d{6})-(request|response)\.slot$/u.exec(entry["name"])
    const number = match === null ? 0 : Number(match[1])
    if (match === null || number < 1) throw new TypeError("DOCKER_TASK_WORLD_PI_EXCHANGE_INVALID")
    const bytes = Buffer.from(entry["bytes_base64"], "base64")
    if (bytes.toString("base64") !== entry["bytes_base64"])
      throw new TypeError("DOCKER_TASK_WORLD_PI_EXCHANGE_INVALID")
    const parsed = parseTaskWorldPiExchangeV2Slot(bytes)
    if (parsed === null) throw new TypeError("DOCKER_TASK_WORLD_PI_EXCHANGE_INVALID")
    rawBytes += parsed.state === "recorded" ? parsed.size_bytes : 0
    if (rawBytes > TASK_WORLD_PI_EXCHANGE_RAW_MAX_BYTES)
      throw new TypeError("DOCKER_TASK_WORLD_PI_EXCHANGE_INVALID")
    slots.set(
      `${number}:${match[2]}`,
      parsed.state === "recorded"
        ? {
            state: "recorded",
            base64: parsed.base64,
            size_bytes: parsed.size_bytes,
            sha256: parsed.sha256,
          }
        : { state: "withheld", reason: parsed.reason, sha256: parsed.sha256 },
    )
    previous = entry["name"]
  }
  return slots
}

function taskWorldPiLedgerRequestOutcomes(
  ledger: TaskWorldPiLedgerRecord,
): Map<number, Readonly<{ state: string; reason: string | null }>> {
  const outcomes = new Map<number, Readonly<{ state: string; reason: string | null }>>()
  if (ledger.status !== "collected" || ledger.text === null) return outcomes
  for (const line of ledger.text.split("\n")) {
    if (line === "") continue
    const event = JSON.parse(line) as Record<string, unknown>
    const request = event["request"]
    const state = event["state"]
    if (
      typeof request === "number" &&
      Number.isSafeInteger(request) &&
      typeof state === "string" &&
      state !== "rejected_after_deadline" &&
      state !== "deadline_reached"
    )
      outcomes.set(request, {
        state,
        reason: typeof event["reason"] === "string" ? event["reason"] : null,
      })
  }
  return outcomes
}

function verifyPiGatewayCleanup(input: unknown): TaskWorldPiGatewayCleanup {
  if (isRecord(input) && input["schema"] === "goppi.task_world_pi_gateway_cleaned.v2") {
    const disposition = input["disposition"]
    const ownership = input["ownership"]
    const containerId = input["container_id"]
    if (
      Object.keys(input).length !== 5 ||
      !["removed_now", "already_missing", "not_created"].includes(String(disposition)) ||
      !["cleanup", "terminal"].includes(String(input["source"])) ||
      !OWNERSHIPS.has(String(ownership)) ||
      (containerId !== null &&
        (typeof containerId !== "string" || !CONTAINER_ID.test(containerId))) ||
      (disposition === "removed_now" &&
        (containerId === null || (ownership !== "exact" && ownership !== "labels_only"))) ||
      ((disposition === "already_missing" || disposition === "not_created") &&
        ownership !== "absent") ||
      (disposition === "not_created" && containerId !== null)
    )
      throw new TypeError("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
    return Object.freeze(input as TaskWorldPiGatewayCleanupV2)
  }
  if (
    !isRecord(input) ||
    Object.keys(input).length !== 3 ||
    input["schema"] !== "goppi.task_world_pi_gateway_cleaned.v1" ||
    !OWNERSHIPS.has(String(input["ownership"])) ||
    (input["container_id"] !== null &&
      (typeof input["container_id"] !== "string" || !CONTAINER_ID.test(input["container_id"])))
  )
    throw new TypeError("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
  return Object.freeze(input as TaskWorldPiGatewayCleanup)
}

function verifyPiCandidateOwnership(input: unknown): TaskWorldPiCandidateOwnership {
  if (
    !isRecord(input) ||
    Object.keys(input).length !== 3 ||
    input["schema"] !== "goppi.task_world_pi_candidate_ownership.v1" ||
    typeof input["container_id"] !== "string" ||
    !CONTAINER_ID.test(input["container_id"]) ||
    input["ownership"] !== "labels_only"
  )
    throw new TypeError("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
  return Object.freeze(input as TaskWorldPiCandidateOwnership)
}

function verifyPiVolumeRemoval(input: unknown, reservation: DockerReservationV5) {
  if (
    !isRecord(input) ||
    !["removed", "not_created", "missing", "retained_for_operator"].includes(String(input["state"]))
  )
    throw new TypeError("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
  return exactRecord<TaskWorldPiVolumeRemoval>(input, {
    schema: "goppi.task_world_pi_volume_removed.v1",
    volume_name: reservation.volume_name,
    state: input["state"] as TaskWorldPiVolumeRemoval["state"],
  })
}

const PI_RECORD_SLOTS: Readonly<
  Record<
    TaskWorldPiPodRecord["schema"],
    Readonly<{
      artifact: string
      field: Exclude<keyof TaskWorldPiPodJournal, "candidateCleaned">
      verify: (value: unknown, reservation: DockerReservationV5) => TaskWorldPiPodRecord
    }>
  >
> = {
  "goppi.task_world_pi_volume_created.v1": {
    artifact: "05-volume-created.json",
    field: "volume",
    verify: verifyPiVolumeCreated,
  },
  "goppi.task_world_pi_gateway_created.v1": {
    artifact: "07-gateway-created.json",
    field: "gateway",
    verify: verifyPiGatewayCreated,
  },
  "goppi.task_world_pi_gateway_checked.v1": {
    artifact: "08-gateway-checked.json",
    field: "gatewayCheck",
    verify: verifyPiGatewayCheck,
  },
  "goppi.task_world_pi_gateway_start_intended.v1": {
    artifact: "09-gateway-start-intended.json",
    field: "gatewayStartIntent",
    verify: verifyPiGatewayStartIntent,
  },
  "goppi.task_world_pi_precreate_checked.v1": {
    artifact: "12-precreate-checked.json",
    field: "precreateCheck",
    verify: verifyTaskWorldPiPrecreateCheck,
  },
  "goppi.task_world_pi_gateway_terminal.v1": {
    artifact: "45-gateway-terminal.json",
    field: "gatewayTerminal",
    verify: verifyPiGatewayTerminal,
  },
  "goppi.task_world_pi_gateway_terminal.v2": {
    artifact: "45-gateway-terminal.json",
    field: "gatewayTerminal",
    verify: verifyPiGatewayTerminal,
  },
  "goppi.task_world_pi_gateway_exchange.v2": {
    artifact: "47-gateway-exchange.json",
    field: "exchange",
    verify: verifyPiExchangeRecord,
  },
  "goppi.task_world_pi_gateway_ledger.v1": {
    artifact: "46-gateway-ledger.json",
    field: "ledger",
    verify: verifyPiLedgerRecord,
  },
  "goppi.task_world_pi_gateway_ledger.v2": {
    artifact: "46-gateway-ledger.json",
    field: "ledger",
    verify: verifyPiLedgerRecord,
  },
  "goppi.task_world_pi_gateway_cleaned.v1": {
    artifact: "51-gateway-cleaned.json",
    field: "gatewayCleanup",
    verify: verifyPiGatewayCleanup,
  },
  "goppi.task_world_pi_gateway_cleaned.v2": {
    artifact: "51-gateway-cleaned.json",
    field: "gatewayCleanup",
    verify: verifyPiGatewayCleanup,
  },
  "goppi.task_world_pi_candidate_ownership.v1": {
    artifact: "49-candidate-ownership.json",
    field: "candidateOwnership",
    verify: verifyPiCandidateOwnership,
  },
  "goppi.task_world_pi_volume_removed.v1": {
    artifact: "52-volume-removed.json",
    field: "volumeRemoval",
    verify: verifyPiVolumeRemoval,
  },
}

const PI_CANDIDATE_OUTPUT = "25-candidate-output.json"

/** Compares a stopped workspace with the reserved base and classifies it against the policy. */
export function sealTaskWorldPiAttemptObservation(
  snapshot: DockerAttemptSnapshot,
  workspace: Readonly<{
    identity: Readonly<{ dev: string; ino: string }> | null
    scan: readonly TaskWorldBaseFile[] | TaskWorldPiScanFailure
  }>,
): TaskWorldPiAttemptObservation {
  const reservation = snapshot.reservation
  if (reservation.schema !== "goppi.docker_attempt_reservation.v5")
    throw new TypeError("TASK_WORLD_PI_OBSERVATION_INVALID")
  const scan = workspace.scan
  const delta =
    typeof scan === "string"
      ? scan
      : taskWorldPiChanges(reservation.request.workspace.base_files, scan)
  if (
    workspace.identity !== null &&
    workspace.identity.dev === reservation.request.workspace.identity.dev &&
    workspace.identity.ino === reservation.request.workspace.identity.ino &&
    typeof delta !== "string" &&
    delta.length > TASK_WORLD_RESULT_PATH_LIMIT
  ) {
    const violations = taskWorldPiScopeViolations(delta, reservation.request.workspace)
    const witness = delta.find((change) => change.path === violations[0])
    if (witness === undefined) throw new TypeError("TASK_WORLD_PI_OBSERVATION_INVALID")
    return buildTaskWorldPiObservationV2(snapshot, reservation, workspace.identity, {
      changesTotal: delta.length,
      scopeViolationsTotal: violations.length,
      witness,
    })
  }
  return buildTaskWorldPiObservationV1(snapshot, reservation, workspace.identity, delta)
}

function verifyTaskWorldPiAttemptObservation(
  input: unknown,
  snapshot: DockerAttemptSnapshot,
): TaskWorldPiAttemptObservation {
  const reservation = snapshot.reservation
  if (
    reservation.schema !== "goppi.docker_attempt_reservation.v5" ||
    !isRecord(input) ||
    !Array.isArray(input["changes"])
  )
    throw new TypeError("TASK_WORLD_PI_OBSERVATION_INVALID")
  const after = input["workspace_identity_after"]
  const identity =
    after === null
      ? null
      : isRecord(after) &&
          Object.keys(after).length === 2 &&
          typeof after["dev"] === "string" &&
          /^[0-9]{1,20}$/.test(after["dev"]) &&
          typeof after["ino"] === "string" &&
          /^[0-9]{1,20}$/.test(after["ino"])
        ? { dev: after["dev"], ino: after["ino"] }
        : undefined
  if (identity === undefined) throw new TypeError("TASK_WORLD_PI_OBSERVATION_INVALID")
  if (input["schema"] === "goppi.task_world_pi_attempt_observation.v2") {
    if (identity === null || input["changes"].length !== 0)
      throw new TypeError("TASK_WORLD_PI_OBSERVATION_INVALID")
    const witness = verifiedTaskWorldPiChanges(
      [input["scope_violation_witness"]],
      reservation.request.workspace.base_files,
    )[0]
    const changesTotal = input["changes_total"]
    const scopeViolationsTotal = input["scope_violations_total"]
    if (
      witness === undefined ||
      typeof changesTotal !== "number" ||
      typeof scopeViolationsTotal !== "number"
    )
      throw new TypeError("TASK_WORLD_PI_OBSERVATION_INVALID")
    const expected = buildTaskWorldPiObservationV2(snapshot, reservation, identity, {
      changesTotal,
      scopeViolationsTotal,
      witness,
    })
    if (canonicalJson(input) !== canonicalJson(expected))
      throw new TypeError("TASK_WORLD_PI_OBSERVATION_INVALID")
    return expected
  }
  if (input["schema"] !== "goppi.task_world_pi_attempt_observation.v1")
    throw new TypeError("TASK_WORLD_PI_OBSERVATION_INVALID")
  const reason = input["delta_unavailable_reason"]
  const delta =
    input["delta_status"] !== "unavailable"
      ? verifiedTaskWorldPiChanges(input["changes"], reservation.request.workspace.base_files)
      : typeof reason === "string" && PI_SCAN_FAILURES.has(reason)
        ? (reason as TaskWorldPiScanFailure)
        : // Identity-derived reasons are recomputed; any scan failure stands for itself.
          "workspace_invalid"
  const expected = buildTaskWorldPiObservationV1(snapshot, reservation, identity, delta)
  if (canonicalJson(input) !== canonicalJson(expected))
    throw new TypeError("TASK_WORLD_PI_OBSERVATION_INVALID")
  return expected
}

function buildTaskWorldPiObservationV1(
  snapshot: DockerAttemptSnapshot,
  reservation: DockerReservationV5,
  identity: Readonly<{ dev: string; ino: string }> | null,
  delta: readonly TaskWorldPiFileChange[] | TaskWorldPiScanFailure,
): TaskWorldPiAttemptObservationV1 {
  const pod = snapshot.pod
  const receipt = snapshot.receipt
  // Only stopped and removed containers leave the workspace without a known Goppi writer.
  if (receipt === null || pod === undefined || !pod.candidateCleaned || pod.gatewayCleanup === null)
    throw new TypeError("TASK_WORLD_PI_OBSERVATION_JOURNAL_BINDING_INVALID")
  const request = reservation.request
  const before = request.workspace.identity
  const workspaceIdentity =
    identity === null
      ? "unavailable"
      : identity.dev === before.dev && identity.ino === before.ino
        ? "unchanged"
        : "changed"
  const evaluated = workspaceIdentity === "unchanged" && typeof delta !== "string" ? delta : null
  const unavailableReason: TaskWorldPiAttemptObservationV1["delta_unavailable_reason"] =
    workspaceIdentity === "unavailable"
      ? "workspace_missing"
      : workspaceIdentity === "changed"
        ? "workspace_identity_changed"
        : typeof delta === "string"
          ? delta
          : null
  const violations =
    evaluated === null ? [] : taskWorldPiScopeViolations(evaluated, reservation.request.workspace)
  const payload: Omit<TaskWorldPiAttemptObservationV1, "content_digest"> = {
    schema: "goppi.task_world_pi_attempt_observation.v1",
    attempt_id: reservation.attempt_id,
    request_digest: reservation.request_digest,
    receipt_digest: receipt.content_digest,
    termination_reason: receipt.termination_reason,
    ledger_digest: pod.ledger?.content_digest ?? null,
    binding_check: pod.precreateCheck?.binding_check ?? "not_reached",
    workspace_identity: workspaceIdentity,
    workspace_identity_after: identity === null ? null : { dev: identity.dev, ino: identity.ino },
    delta_status:
      evaluated === null
        ? "unavailable"
        : evaluated.length === 0
          ? "no_changes_observed"
          : "unattributed_workspace_delta",
    delta_unavailable_reason: unavailableReason,
    changes: evaluated ?? [],
    scope:
      evaluated === null
        ? "not_evaluated"
        : violations.length === 0
          ? "within_allowed_paths"
          : "scope_violation",
    scope_violations: violations,
    provider_contact: {
      profile: "fixture_v1",
      external_provider: "none",
      ledger_status: pod.ledger?.status ?? "not_created",
      prepared_responses: pod.ledger?.summary?.upstream_completed ?? null,
      pi_receipt: "not_observed",
    },
    attribution: "unattributed",
    agent_execution: "pi_process_receipt_only",
    model_execution: "not_performed_fixture_provider",
  }
  if (!isDockerTerminalReason(payload.termination_reason))
    throw new TypeError("TASK_WORLD_PI_OBSERVATION_INVALID")
  return Object.freeze({
    ...payload,
    content_digest: calculateLengthPrefixedSha256([
      "goppi:task-world-pi-attempt-observation:v1",
      canonicalJson(payload),
    ]),
  })
}

function buildTaskWorldPiObservationV2(
  snapshot: DockerAttemptSnapshot,
  reservation: DockerReservationV5,
  identity: Readonly<{ dev: string; ino: string }>,
  input: Readonly<{
    changesTotal: number
    scopeViolationsTotal: number
    witness: TaskWorldPiFileChange
  }>,
): TaskWorldPiAttemptObservationV2 {
  if (
    !Number.isSafeInteger(input.changesTotal) ||
    input.changesTotal <= TASK_WORLD_RESULT_PATH_LIMIT ||
    input.changesTotal > 10_000 ||
    !Number.isSafeInteger(input.scopeViolationsTotal) ||
    input.scopeViolationsTotal < 1 ||
    input.scopeViolationsTotal > input.changesTotal
  )
    throw new TypeError("TASK_WORLD_PI_OBSERVATION_INVALID")
  const seed = buildTaskWorldPiObservationV1(snapshot, reservation, identity, [input.witness])
  if (
    seed.workspace_identity !== "unchanged" ||
    seed.scope !== "scope_violation" ||
    seed.scope_violations[0] !== input.witness.path
  )
    throw new TypeError("TASK_WORLD_PI_OBSERVATION_INVALID")
  const { content_digest: oldDigest, ...common } = seed
  void oldDigest
  const payload: Omit<TaskWorldPiAttemptObservationV2, "content_digest"> = {
    ...common,
    schema: "goppi.task_world_pi_attempt_observation.v2",
    delta_status: "unavailable",
    delta_unavailable_reason: "change_limit_exceeded",
    changes: [],
    changes_total: input.changesTotal,
    scope: "scope_violation",
    scope_violations: [input.witness.path],
    scope_violations_total: input.scopeViolationsTotal,
    scope_violation_witness: input.witness,
  }
  return Object.freeze({
    ...payload,
    content_digest: calculateLengthPrefixedSha256([
      "goppi:task-world-pi-attempt-observation:v2",
      canonicalJson(payload),
    ]),
  })
}

/**
 * The changed paths outside a request's write roster: an added path not among its allowed new
 * paths, or a modified or deleted one not among its selected files. v5 and v6 share it.
 */
export function taskWorldPiScopeViolations(
  changes: readonly TaskWorldPiFileChange[],
  workspace: Readonly<{
    allowed_write_paths: readonly string[]
    allowed_new_paths: readonly string[]
  }>,
): string[] {
  const writable = new Set(workspace.allowed_write_paths)
  const additions = new Set(workspace.allowed_new_paths)
  return changes
    .filter((change) =>
      change.operation === "add" ? !additions.has(change.path) : !writable.has(change.path),
    )
    .map((change) => change.path)
}

/** Each path whose state differs between the base roster and an observed one, in path order. */
export function taskWorldPiChanges(
  base: readonly TaskWorldBaseFile[],
  observed: readonly TaskWorldBaseFile[],
): TaskWorldPiFileChange[] {
  const before = new Map(base.map((file) => [file.path, file]))
  const after = new Map(observed.map((file) => [file.path, file]))
  const state = (file: TaskWorldBaseFile | undefined) =>
    file === undefined
      ? null
      : { mode: file.mode, sha256: file.sha256, size_bytes: file.size_bytes }
  return [...new Set([...before.keys(), ...after.keys()])]
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
    .flatMap((path): TaskWorldPiFileChange[] => {
      const original = before.get(path)
      const current = after.get(path)
      if (
        original !== undefined &&
        current !== undefined &&
        original.mode === current.mode &&
        original.sha256 === current.sha256 &&
        original.size_bytes === current.size_bytes
      )
        return []
      return [
        {
          path,
          operation: original === undefined ? "add" : current === undefined ? "delete" : "modify",
          before: state(original),
          after: state(current),
        },
      ]
    })
}

/**
 * The roster a stopped workspace holds after `changes`: the base files no change names, plus every
 * change's after state, in path order. `60` verification and the patch seal share it.
 */
export function taskWorldPiAfterFiles(
  base: readonly TaskWorldBaseFile[],
  changes: readonly Readonly<{ path: string; after: TaskWorldPiFileState | null }>[],
): TaskWorldBaseFile[] {
  const changed = new Set(changes.map((change) => change.path))
  const observed: TaskWorldBaseFile[] = base.filter((file) => !changed.has(file.path))
  for (const change of changes)
    if (change.after !== null) observed.push({ path: change.path, ...change.after })
  return observed.sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  )
}

function verifiedTaskWorldPiChanges(
  input: readonly unknown[],
  base: readonly TaskWorldBaseFile[],
): TaskWorldPiFileChange[] {
  const changes: Readonly<{ path: string; after: TaskWorldPiFileState | null }>[] = []
  for (const change of input) {
    if (!isRecord(change) || typeof change["path"] !== "string")
      throw new TypeError("TASK_WORLD_PI_OBSERVATION_INVALID")
    const after = change["after"]
    if (after === null) {
      changes.push({ path: change["path"], after: null })
      continue
    }
    if (
      !isRecord(after) ||
      Object.keys(after).length !== 3 ||
      (after["mode"] !== "100644" && after["mode"] !== "100755") ||
      typeof after["sha256"] !== "string" ||
      !DIGEST.test(after["sha256"]) ||
      !Number.isSafeInteger(after["size_bytes"]) ||
      typeof after["size_bytes"] !== "number" ||
      after["size_bytes"] < 0 ||
      after["size_bytes"] > 8 * 1024 * 1024 ||
      !isSupportedTaskWorldPath(change["path"])
    )
      throw new TypeError("TASK_WORLD_PI_OBSERVATION_INVALID")
    changes.push({
      path: change["path"],
      after: { mode: after["mode"], sha256: after["sha256"], size_bytes: after["size_bytes"] },
    })
  }
  const recomputed = taskWorldPiChanges(base, taskWorldPiAfterFiles(base, changes))
  // Recomputing from the reserved base rejects reordered, duplicated or inconsistent changes.
  if (canonicalJson(recomputed) !== canonicalJson(input))
    throw new TypeError("TASK_WORLD_PI_OBSERVATION_INVALID")
  return recomputed
}

function exactRecord<T>(input: unknown, expected: T): T {
  if (canonicalJson(input) !== canonicalJson(expected))
    throw new TypeError("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
  return Object.freeze(expected)
}

function nullableTimestamp(value: unknown): boolean {
  return value === null || (typeof value === "string" && Number.isFinite(Date.parse(value)))
}
