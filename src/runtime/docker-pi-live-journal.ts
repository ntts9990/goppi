import { createHash } from "node:crypto"

import { z } from "zod"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../content-addressing/length-prefixed-sha256.js"
import { TASK_WORLD_LIVE_REQUEST_LIMIT_REASON } from "../contracts/task-world-live-attempt.js"
import {
  type DockerCleanupState,
  type DockerProcessReceipt,
  verifyDockerProcessReceipt,
} from "./docker-contracts.js"
import {
  type TaskWorldPiDockerRequestV6,
  validateTaskWorldPiDockerRequestV6,
} from "./docker-pi-live-contracts.js"
import type {
  DockerContainerCheckpoint,
  DockerDaemonBinding,
  DockerOwner,
  TaskWorldPiExchangeSide,
} from "./docker-store.js"
import {
  type TaskWorldPiCandidateOutput,
  verifyTaskWorldPiCandidateOutput,
} from "./task-world-pi-candidate-output.js"
import {
  parseTaskWorldPiExchangeV2Slot,
  TASK_WORLD_PI_EXCHANGE_RAW_MAX_BYTES,
  taskWorldPiExchangeV2RecordedSlot,
  taskWorldPiExchangeV2WithheldSlot,
} from "./task-world-pi-exchange-v2.js"
import { TASK_WORLD_PI_LIVE_LEDGER_SCHEMA } from "./task-world-pi-live-gateway.js"
import {
  type TaskWorldPiPrecreateCheck,
  verifyTaskWorldPiPrecreateCheck,
} from "./task-world-pi-precreate-check.js"

// The v6 live Pi pod journal: reservation v6 and its bound envelope, one immutable record per step
// of `docker-pi-live-pod-owner`, the live ledger reading and the exchange it vouches for, and the
// projection of the attempt's separately sealed outcome dimensions. Pure: `docker-store` reads and
// writes the files under the shared attempt namespace and calls these checks on every write and
// read. A v6 journal shares no reservation schema, bound envelope or record set with v1-v5, so
// neither reader can take the other's journal.
//
// Records, in the attempt directory (v5's two-digit stage scheme; `receipt.json` + `40` and `50`
// keep their v1-v5 schemas):
//   00-reserved.json             bound envelope v3 around reservation v6
//   01-networks-created.json     the internal network and the relay's dedicated egress network
//   02-relay-created.json        relay container, checked config, program source
//   03-relay-started.json        relay started and ready (it holds no credential)
//   04-socket-volume-created.json  gateway socket volume
//   05-workspace-created.json    tmpfs workspace volume and its started holder
//   06-workspace-seeded.json     seed from the private attempt copy and the initial statfs judgment
//   07-gateway-created.json      Engine API create outcome: created, or unconfirmed then inspected
//   08-gateway-checked.json      gateway config check (the key is compared, never stored)
//   09-gateway-start-intended.json
//   12-precreate-checked.json    sources and caller binding recheck (v5 schema)
//   10-container-created.json    candidate (v1 checkpoint schema)
//   15-mount-checked.json        candidate isolation check
//   20-start-intended.json       candidate start intent (v1 schema)
//   25-candidate-output.json     candidate streams (v5 schema; withheld when they hold the key)
//   30-terminal-observed.json    candidate terminal receipt (v1 schema)
//   31-workspace-exec-unfinished.json  a holder exec not seen to finish: the holder is unusable
//   33-workspace-measured.json   runtime statfs judgment
//   35-workspace-collected.json  collection outcome
//   44-relay-terminal.json, 45-gateway-terminal.json
//   46-gateway-ledger.json       live ledger text and the contact, completion and Q5 dimensions
//   47-gateway-exchange.json     exchange slots v2, checked against 46; neither record keeps what a
//                                provider wrote in an error (`task-world-pi-live-error-answer.ts`)
//   receipt.json + 40-receipt-persisted.json
//   50-container-cleaned.json, 51-gateway-cleaned.json, 52-socket-volume-removed.json,
//   53-relay-cleaned.json, 54-workspace-removed.json, 55-networks-removed.json

export type DockerReservationV6 = Readonly<{
  schema: "goppi.docker_attempt_reservation.v6"
  attempt_id: string
  request_digest: string
  project_scope_id: string
  owner: DockerOwner
  request: TaskWorldPiDockerRequestV6
  candidate_image: Readonly<{
    repo_digest: string
    image_id: string
    platform: string
    architecture: string
  }>
  gateway_image: Readonly<{ repo_digest: string; image_id: string }>
  names: TaskWorldPiLiveNames
}>

/** Every Docker resource of one attempt, by a name derived from the attempt's container name. */
export type TaskWorldPiLiveNames = Readonly<{
  candidate: string
  gateway: string
  relay: string
  collector: string
  holder: string
  workspace_volume: string
  socket_volume: string
  internal_network: string
  egress_network: string
}>

export type DockerBoundReservationV3 = Readonly<{
  schema: "goppi.docker_attempt_reservation_bound.v3"
  reservation: DockerReservationV6
  daemon_binding: DockerDaemonBinding
  content_digest: string
}>

export function taskWorldPiLiveNames(containerName: string): TaskWorldPiLiveNames {
  return Object.freeze({
    candidate: containerName,
    gateway: `${containerName}-gateway`,
    relay: `${containerName}-relay`,
    collector: `${containerName}-collector`,
    holder: `${containerName}-holder`,
    workspace_volume: `${containerName}-work`,
    socket_volume: `${containerName}-sock`,
    internal_network: `${containerName}-int`,
    egress_network: `${containerName}-egress`,
  })
}

const BOUND_DOMAIN = "goppi:docker-attempt-reservation-bound:v3"

export function sealDockerBoundReservationV3(
  reservation: DockerReservationV6,
  daemonBinding: DockerDaemonBinding,
): DockerBoundReservationV3 {
  const payload = {
    schema: "goppi.docker_attempt_reservation_bound.v3" as const,
    reservation,
    daemon_binding: daemonBinding,
  }
  return Object.freeze({
    ...payload,
    content_digest: calculateLengthPrefixedSha256([BOUND_DOMAIN, canonicalJson(payload)]),
  })
}

/**
 * Verifies `00-reserved.json` of a v6 journal: the bound envelope v3 and the reservation inside it,
 * whose request validates as v6 and whose names derive from `containerName`. Anything else, a v1-v5
 * reservation included, is not a v6 journal.
 */
export function verifyDockerBoundReservationV3(
  input: unknown,
  expected: Readonly<{ attemptId: string; projectScopeId: string; containerName: string }>,
): Readonly<{
  reservation: DockerReservationV6
  daemonBinding: DockerDaemonBinding
  envelopeDigest: string
}> {
  const envelope = BoundSchema.safeParse(input)
  if (!envelope.success) throw invalid("DOCKER_RESERVATION_INVALID")
  const { schema, reservation, daemon_binding, content_digest } = envelope.data
  const digest = calculateLengthPrefixedSha256([
    BOUND_DOMAIN,
    canonicalJson({ schema, reservation, daemon_binding }),
  ])
  const validated = validateTaskWorldPiDockerRequestV6(reservation.request)
  if (
    content_digest !== digest ||
    !validated.ok ||
    validated.requestDigest !== reservation.request_digest ||
    reservation.attempt_id !== expected.attemptId ||
    validated.request.attempt_id !== expected.attemptId ||
    reservation.project_scope_id !== expected.projectScopeId ||
    reservation.candidate_image.repo_digest !== validated.request.candidate.image_repo_digest ||
    reservation.gateway_image.repo_digest !== validated.request.gateway.image_repo_digest ||
    canonicalJson(reservation.names) !== canonicalJson(taskWorldPiLiveNames(expected.containerName))
  )
    throw invalid("DOCKER_RESERVATION_INVALID")
  return {
    reservation: deepFreeze({
      ...reservation,
      request: validated.request,
    }) as DockerReservationV6,
    daemonBinding: Object.freeze({ ...daemon_binding }),
    envelopeDigest: digest,
  }
}

// ---------------------------------------------------------------------------------------------
// Records

const ContainerId = z.string().regex(/^[a-f0-9]{64}$/u)
const NetworkId = z.string().regex(/^[a-f0-9]{64}$/u)
const Digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u)
const CauseCode = z.string().regex(/^[A-Z][A-Z0-9_]{1,95}$/u)
const Count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
const Usage = z.object({ pages: Count, entries: Count }).strict()
/** Where a container's program came from: the request's production source or the test profile. */
const ProgramSource = z.enum(["request_bound", "test_profile"])
const ContainerEnd = z.enum(["killed", "exited_before_kill", "never_started", "missing"])
const Removal = z.enum(["removed_now", "already_missing", "not_created"])

const record = <S extends string, T extends z.ZodRawShape>(schema: S, shape: T) =>
  z.object({ schema: z.literal(schema), ...shape }).strict()

const NetworksSchema = record("goppi.task_world_pi_live_networks_created.v1", {
  internal_network_id: NetworkId,
  egress_network_id: NetworkId,
})
const RelayCreatedSchema = record("goppi.task_world_pi_live_relay_created.v1", {
  container_id: ContainerId,
  program_source: ProgramSource,
  source_digest: Digest,
})
const RelayStartedSchema = record("goppi.task_world_pi_live_relay_started.v1", {
  container_id: ContainerId,
})
const SocketVolumeSchema = record("goppi.task_world_pi_live_socket_volume_created.v1", {})
const WorkspaceCreatedSchema = record("goppi.task_world_pi_live_workspace_created.v1", {
  holder_id: ContainerId,
})
export const TASK_WORLD_PI_LIVE_SEED_REFUSALS = [
  "path_unsupported",
  "git_alias",
  "path_collision",
  "file_directory_conflict",
  "size_invalid",
  "initial_quota_exceeded",
  "workspace_quota_exceeded",
  "source_changed",
] as const
const WorkspaceSeededSchema = z.discriminatedUnion("status", [
  record("goppi.task_world_pi_live_workspace_seeded.v1", {
    status: z.literal("seeded"),
    usage: Usage,
  }),
  record("goppi.task_world_pi_live_workspace_seeded.v1", {
    status: z.literal("refused"),
    reason: z.enum(TASK_WORLD_PI_LIVE_SEED_REFUSALS),
  }),
  record("goppi.task_world_pi_live_workspace_seeded.v1", {
    status: z.literal("failed"),
    detail: CauseCode,
  }),
])
const GatewayCreatedSchema = record("goppi.task_world_pi_live_gateway_created.v1", {
  create_outcome: z.enum(["created", "outcome_unconfirmed"]),
  container_id: ContainerId.nullable(),
})
const GatewayCheckedSchema = record("goppi.task_world_pi_live_gateway_checked.v1", {
  container_id: ContainerId,
  program_source: ProgramSource,
  source_digest: Digest,
})
const GatewayStartIntentSchema = record("goppi.task_world_pi_live_gateway_start_intended.v1", {
  owner_instance_id: z.string().min(1).max(128),
})
const CandidateCreatedSchema = record("goppi.docker_container_created.v1", {
  container_id: ContainerId,
  container_name: z.string(),
  image_id: Digest,
})
const MountCheckedSchema = record("goppi.task_world_pi_live_mount_checked.v1", {
  container_id: ContainerId,
  user: z.string(),
  network: z.literal("none"),
  readonly_rootfs: z.literal(true),
  workspace_volume: z.string(),
  socket_volume: z.string(),
  controls: z.literal("two_files_readonly"),
  memory_bytes: Count,
  memory_swap_bytes: Count,
  nano_cpus: Count,
  pids: Count,
  tmpfs_bytes: Count,
})
const StartIntentSchema = record("goppi.docker_start_intended.v1", {
  owner_instance_id: z.string().min(1).max(128),
})
const TerminalSchema = record("goppi.docker_terminal_observed.v1", { receipt: z.unknown() })
const ExecUnfinishedSchema = record("goppi.task_world_pi_live_workspace_exec_unfinished.v1", {
  stage: z.enum(["seed", "measure_runtime", "collect"]),
})
const MeasuredSchema = z.discriminatedUnion("quota", [
  record("goppi.task_world_pi_live_workspace_measured.v1", {
    quota: z.literal("within_limit"),
    usage: Usage,
  }),
  record("goppi.task_world_pi_live_workspace_measured.v1", {
    quota: z.literal("workspace_quota_exceeded"),
    usage: Usage,
    exceeded: z
      .array(z.enum(["pages", "entries"]))
      .min(1)
      .max(2),
  }),
  record("goppi.task_world_pi_live_workspace_measured.v1", {
    quota: z.literal("unavailable"),
    cause: z.enum(["mount_mismatch", "measurement_failed", "holder_unusable"]),
  }),
])
const CollectionRefusal = z
  .object({
    code: z.string().regex(/^[a-z][a-z_]{0,63}$/u),
    path: z.string().max(4_096).nullable(),
  })
  .strict()
const CollectedSchema = z.discriminatedUnion("status", [
  record("goppi.task_world_pi_live_workspace_collected.v1", {
    status: z.literal("accepted"),
    destination_leaf: z.string(),
    files_digest: Digest,
    file_count: Count,
    directory_count: Count,
    bytes: Count,
  }),
  record("goppi.task_world_pi_live_workspace_collected.v1", {
    status: z.literal("refused"),
    refusals: z.array(CollectionRefusal).min(1).max(100),
  }),
  record("goppi.task_world_pi_live_workspace_collected.v1", {
    status: z.literal("transport_failure"),
    detail: CauseCode,
  }),
  record("goppi.task_world_pi_live_workspace_collected.v1", {
    status: z.literal("lost"),
    reason: z.enum(["holder_not_usable_in_this_process", "workspace_not_seeded"]),
  }),
])
const RelayTerminalSchema = record("goppi.task_world_pi_live_relay_terminal.v1", {
  container_id: ContainerId.nullable(),
  state: ContainerEnd,
})
const GatewayTerminalSchema = record("goppi.task_world_pi_live_gateway_terminal.v1", {
  container_id: ContainerId.nullable(),
  state: ContainerEnd,
  exit_code: z.number().int().nullable(),
  oom_killed: z.boolean(),
})
const CleanedSchema = record("goppi.docker_container_cleaned.v1", {
  container_id: ContainerId.nullable(),
})
const GatewayCleanedSchema = record("goppi.task_world_pi_live_gateway_cleaned.v1", {
  disposition: Removal,
})
const RelayCleanedSchema = record("goppi.task_world_pi_live_relay_cleaned.v1", {
  disposition: Removal,
})
const SocketVolumeRemovedSchema = record("goppi.task_world_pi_live_socket_volume_removed.v1", {
  state: z.enum(["removed", "missing", "not_created", "retained_for_operator"]),
})
const WorkspaceRemovedSchema = record("goppi.task_world_pi_live_workspace_removed.v1", {
  state: z.enum(["removed", "not_created"]),
})
const NetworksRemovedSchema = record("goppi.task_world_pi_live_networks_removed.v1", {
  state: z.enum(["removed", "not_created"]),
})

// ---------------------------------------------------------------------------------------------
// Live ledger (46) and its outcome dimensions

export type TaskWorldPiLiveProviderContact =
  | Readonly<{ state: "not_contacted" }>
  /**
   * The owned socket volume holds no ledger after the gateway's start intent: the gateway creates
   * its ledger before it listens, so it never admitted a request and nothing was forwarded.
   */
  | Readonly<{ state: "not_contacted"; reason: "ledger_absent_gateway_never_listened" }>
  | Readonly<{ state: "contact_unknown_after_forward"; request: number; reason: string }>
  | Readonly<{ state: "http_response_received"; request: number; status: number }>
  | Readonly<{ state: "unknown"; reason: "ledger_unavailable" }>
export type TaskWorldPiLiveModelCompletion =
  | Readonly<{ state: "complete"; finish_reason: string }>
  | Readonly<{ state: "incomplete"; reason: string }>
  | Readonly<{ state: "not_reached" }>
  | Readonly<{ state: "unknown" }>
/** The gateway-side Q5 leak scan over every received response. */
export type TaskWorldPiLiveQ5 = Readonly<{
  state: "clean" | "credential_withheld" | "scan_failed" | "not_run" | "unknown"
}>

export type TaskWorldPiLiveLedgerUnavailableReason =
  | "ledger_too_large"
  | "ledger_unreadable"
  | "ledger_encoding_invalid"
  | "ledger_invalid"
  | "collector_rejected"
  | "volume_missing"

/**
 * The live ledger record (46). v2 reads a request the gateway refused for good, once every forwarded
 * turn completed, as the end of the model's session: its model completion is incomplete and names
 * the refusal. v1, which earlier builds sealed, reads forwarded requests alone and stays readable as
 * it was sealed.
 */
const LIVE_LEDGER_RECORD_V1 = "goppi.task_world_pi_live_gateway_ledger.v1"
const LIVE_LEDGER_RECORD = "goppi.task_world_pi_live_gateway_ledger.v2"

export type TaskWorldPiLiveLedgerRecord = Readonly<{
  schema: typeof LIVE_LEDGER_RECORD_V1 | typeof LIVE_LEDGER_RECORD
  attempt_id: string
  request_digest: string
  status: "collected" | "absent" | "unavailable"
  reason: null | "gateway_not_started" | "ledger_missing" | TaskWorldPiLiveLedgerUnavailableReason
  text: string | null
  sha256: string | null
  size_bytes: number | null
  /** The last line was cut short (a gateway stopped mid-write); only complete lines are read. */
  truncated: boolean | null
  provider_contact: TaskWorldPiLiveProviderContact
  model_completion: TaskWorldPiLiveModelCompletion
  q5: TaskWorldPiLiveQ5
  content_digest: string
}>

export type TaskWorldPiLiveLedgerOutcome =
  | Readonly<{ status: "collected"; text: string }>
  | Readonly<{ status: "absent"; reason: "gateway_not_started" | "ledger_missing" }>
  | Readonly<{ status: "unavailable"; reason: TaskWorldPiLiveLedgerUnavailableReason }>

/** One request as the ledger tells it, after the TR3-F2 reader contract. */
type LedgerRequest = {
  forwarded: boolean
  /** A forward intent followed by `rejected_before_forward` (exception): its write failed. */
  forwardRetracted: boolean
  received_sha256: string | null
  contactUnknown: string | null
  status: number | null
  settled: Readonly<Record<string, unknown>> | null
  rejected: boolean
}

const LINE_STATES = new Set([
  "started",
  "admitted",
  "rejected_before_forward",
  "forward_intent",
  "contact_unknown_after_forward",
  "http_response_received",
  "response_settled",
  "rejected_after_halt",
  "rejected_after_deadline",
  "rejected_request_limit",
  "rejected_concurrent_request",
  "deadline_reached",
])
const TOKEN = /^[A-Za-z0-9_.:-]{1,64}$/u

/**
 * Reads the live gateway ledger. The reader contract (task-world-pi-live-gateway.ts): a
 * `forward_intent` without a later `contact_unknown_after_forward` or `response_settled` is contact
 * unknown after forward; `http_response_received` without `response_settled` is received with the
 * model incomplete and delivery unknown; a `rejected_before_forward` (exception) after a
 * `forward_intent` of the same request retracts it, since its write failed before the tunnel. A
 * final line without its newline is dropped and marked truncated. For a newly sealed v2 ledger that
 * makes an otherwise complete or not-reached model turn unknown: the missing line could be the
 * terminal refusal that ended the session. A v1 record keeps the interpretation its earlier build
 * sealed. Throws when a complete line breaks the schema or the order.
 *
 * `cut` names the first request the gateway refused for good, which ends the agent's session: past
 * the request limit (`request_limit_reached`), after the deadline (`deadline`), or before
 * forwarding it (that refusal's reason). A refused concurrent request is transient and is not one;
 * a refusal after a halt follows the cut that halted the gateway.
 */
export function readTaskWorldPiLiveLedger(
  text: string,
  expected: Readonly<{ taskId: string; attemptId: string }>,
): Readonly<{
  requests: ReadonlyMap<number, Readonly<LedgerRequest>>
  truncated: boolean
  cut: string | null
  provider_contact: TaskWorldPiLiveProviderContact
  model_completion: TaskWorldPiLiveModelCompletion
  q5: TaskWorldPiLiveQ5
}> {
  const truncated = text.length > 0 && !text.endsWith("\n")
  const complete = truncated ? text.slice(0, text.lastIndexOf("\n") + 1) : text
  const lines = complete.length === 0 ? [] : complete.slice(0, -1).split("\n")
  const requests = new Map<number, LedgerRequest>()
  let started = false
  let open: number | null = null
  let cut: string | null = null
  for (const line of lines) {
    let value: unknown
    try {
      value = JSON.parse(line)
    } catch {
      throw invalid("DOCKER_TASK_WORLD_PI_LIVE_LEDGER_INVALID")
    }
    if (
      !isRecord(value) ||
      value["schema"] !== TASK_WORLD_PI_LIVE_LEDGER_SCHEMA ||
      value["task_id"] !== expected.taskId ||
      value["attempt_id"] !== expected.attemptId ||
      typeof value["state"] !== "string" ||
      !LINE_STATES.has(value["state"]) ||
      (value["state"] === "started") === started
    )
      throw invalid("DOCKER_TASK_WORLD_PI_LIVE_LEDGER_INVALID")
    const state = value["state"]
    if (state === "started") {
      started = true
      continue
    }
    if (state === "rejected_request_limit") cut ??= TASK_WORLD_LIVE_REQUEST_LIMIT_REASON
    else if (state === "rejected_after_deadline") cut ??= "deadline"
    if (!("request" in value)) continue
    const number = value["request"]
    if (!Number.isSafeInteger(number) || (number as number) < 1)
      throw invalid("DOCKER_TASK_WORLD_PI_LIVE_LEDGER_INVALID")
    const request = number as number
    if (state === "admitted") {
      if (open !== null || request !== requests.size + 1)
        throw invalid("DOCKER_TASK_WORLD_PI_LIVE_LEDGER_INVALID")
      requests.set(request, {
        forwarded: false,
        forwardRetracted: false,
        received_sha256: null,
        contactUnknown: null,
        status: null,
        settled: null,
        rejected: false,
      })
      open = request
      continue
    }
    const current = requests.get(request)
    if (current === undefined || open !== request)
      throw invalid("DOCKER_TASK_WORLD_PI_LIVE_LEDGER_INVALID")
    const reason = value["reason"]
    if (state === "rejected_before_forward") {
      if (
        current.status !== null ||
        current.contactUnknown !== null ||
        typeof reason !== "string" ||
        !TOKEN.test(reason) ||
        (current.forwarded && reason !== "exception")
      )
        throw invalid("DOCKER_TASK_WORLD_PI_LIVE_LEDGER_INVALID")
      current.rejected = true
      current.forwardRetracted = current.forwarded
      cut ??= reason
      open = null
    } else if (state === "forward_intent") {
      if (current.forwarded || !Digest.safeParse(value["received_sha256"]).success)
        throw invalid("DOCKER_TASK_WORLD_PI_LIVE_LEDGER_INVALID")
      current.forwarded = true
      current.received_sha256 = value["received_sha256"] as string
    } else if (state === "contact_unknown_after_forward") {
      if (
        !current.forwarded ||
        current.status !== null ||
        typeof reason !== "string" ||
        !TOKEN.test(reason)
      )
        throw invalid("DOCKER_TASK_WORLD_PI_LIVE_LEDGER_INVALID")
      current.contactUnknown = reason
      open = null
    } else if (state === "http_response_received") {
      const status = value["status"]
      if (
        !current.forwarded ||
        current.status !== null ||
        !Number.isSafeInteger(status) ||
        (status as number) < 100 ||
        (status as number) > 599
      )
        throw invalid("DOCKER_TASK_WORLD_PI_LIVE_LEDGER_INVALID")
      current.status = status as number
    } else if (state === "response_settled") {
      if (
        current.status === null ||
        value["status"] !== current.status ||
        (value["model_completion"] !== "complete" && value["model_completion"] !== "incomplete")
      )
        throw invalid("DOCKER_TASK_WORLD_PI_LIVE_LEDGER_INVALID")
      current.settled = Object.freeze({ ...value })
      open = null
    } else if (state === "deadline_reached") {
      open = null
    }
  }
  if (lines.length > 0 && !started) throw invalid("DOCKER_TASK_WORLD_PI_LIVE_LEDGER_INVALID")
  return { requests, truncated, cut, ...taskWorldPiLiveLedgerDimensions(requests) }
}

/**
 * v2's model completion: a session the gateway cut, after every forwarded turn completed or before
 * it forwarded any, is no complete model turn, and the cut names why, so a first request refused for
 * its size still names that budget. A turn already incomplete stays as the turns left it.
 */
function sessionModelCompletion(
  completion: TaskWorldPiLiveModelCompletion,
  cut: string | null,
  truncated: boolean,
): TaskWorldPiLiveModelCompletion {
  if (truncated && (completion.state === "complete" || completion.state === "not_reached"))
    return { state: "unknown" }
  return cut !== null && (completion.state === "complete" || completion.state === "not_reached")
    ? { state: "incomplete", reason: cut }
    : completion
}

function taskWorldPiLiveLedgerDimensions(requests: ReadonlyMap<number, LedgerRequest>): Readonly<{
  provider_contact: TaskWorldPiLiveProviderContact
  model_completion: TaskWorldPiLiveModelCompletion
  q5: TaskWorldPiLiveQ5
}> {
  const contacted = [...requests].filter(
    ([, request]) => request.forwarded && !request.forwardRetracted,
  )
  if (contacted.length === 0)
    return {
      provider_contact: { state: "not_contacted" },
      model_completion: { state: "not_reached" },
      q5: { state: "not_run" },
    }
  // Uncertainty after a forward outweighs every response received before it.
  const uncertain = contacted.find(([, request]) => request.status === null)
  const [lastNumber, last] = contacted[contacted.length - 1] as [number, LedgerRequest]
  const provider_contact: TaskWorldPiLiveProviderContact =
    uncertain !== undefined
      ? {
          state: "contact_unknown_after_forward",
          request: uncertain[0],
          reason: uncertain[1].contactUnknown ?? "unsettled",
        }
      : { state: "http_response_received", request: lastNumber, status: last.status as number }
  const unsettled = contacted.some(
    ([, request]) => request.status !== null && request.settled === null,
  )
  const incomplete = contacted.find(
    ([, request]) => request.settled?.["model_completion"] !== "complete",
  )
  const model_completion: TaskWorldPiLiveModelCompletion =
    incomplete === undefined
      ? { state: "complete", finish_reason: String(last.settled?.["finish_reason"] ?? "") }
      : {
          state: "incomplete",
          reason:
            incomplete[1].status === null
              ? "contact_unknown_after_forward"
              : incomplete[1].settled === null
                ? "settlement_missing"
                : String(incomplete[1].settled["completion_reason"] ?? "unknown"),
        }
  const scans = contacted.map(([, request]) => request.settled?.["scan"])
  const q5: TaskWorldPiLiveQ5 = {
    state: scans.includes("credential_detected")
      ? "credential_withheld"
      : scans.some((scan) => scan === "scan_failed" || scan === "unavailable")
        ? "scan_failed"
        : unsettled
          ? "unknown"
          : scans.includes("clean")
            ? "clean"
            : "not_run",
  }
  return { provider_contact, model_completion, q5 }
}

/** Derives digest, size and every dimension from the collected bytes; nothing is declared. */
export function sealTaskWorldPiLiveLedgerRecord(
  reservation: DockerReservationV6,
  outcome: TaskWorldPiLiveLedgerOutcome,
): TaskWorldPiLiveLedgerRecord {
  return sealLiveLedgerRecord(reservation, outcome, LIVE_LEDGER_RECORD)
}

/** Seals as `schema` reads the ledger: v2 for every record sealed now, v1 only to verify one. */
function sealLiveLedgerRecord(
  reservation: DockerReservationV6,
  outcome: TaskWorldPiLiveLedgerOutcome,
  schema: TaskWorldPiLiveLedgerRecord["schema"],
): TaskWorldPiLiveLedgerRecord {
  let fields: Omit<
    TaskWorldPiLiveLedgerRecord,
    "schema" | "attempt_id" | "request_digest" | "content_digest"
  >
  if (outcome.status === "collected") {
    const read = (() => {
      try {
        return readTaskWorldPiLiveLedger(outcome.text, {
          taskId: reservation.request.task_id,
          attemptId: reservation.attempt_id,
        })
      } catch {
        return null
      }
    })()
    fields =
      read === null
        ? unavailableLedger("ledger_invalid")
        : {
            status: "collected",
            reason: null,
            text: outcome.text,
            sha256: sha256Text(outcome.text),
            size_bytes: Buffer.byteLength(outcome.text, "utf8"),
            truncated: read.truncated,
            provider_contact: read.provider_contact,
            model_completion:
              schema === LIVE_LEDGER_RECORD_V1
                ? read.model_completion
                : sessionModelCompletion(read.model_completion, read.cut, read.truncated),
            q5: read.q5,
          }
  } else if (outcome.status === "absent") {
    fields = {
      status: "absent",
      reason: outcome.reason,
      text: null,
      sha256: null,
      size_bytes: null,
      truncated: null,
      provider_contact:
        outcome.reason === "gateway_not_started"
          ? { state: "not_contacted" }
          : { state: "not_contacted", reason: "ledger_absent_gateway_never_listened" },
      model_completion: { state: "not_reached" },
      q5: { state: "not_run" },
    }
  } else fields = unavailableLedger(outcome.reason)
  const payload = {
    schema,
    attempt_id: reservation.attempt_id,
    request_digest: reservation.request_digest,
    ...fields,
  }
  return deepFreeze({
    ...payload,
    content_digest: calculateLengthPrefixedSha256([
      schema === LIVE_LEDGER_RECORD_V1
        ? "goppi:task-world-pi-live-gateway-ledger:v1"
        : "goppi:task-world-pi-live-gateway-ledger:v2",
      canonicalJson(payload),
    ]),
  })
}

/** A ledger whose bytes cannot be read keeps none of them and knows no outcome. */
function unavailableLedger(
  reason: TaskWorldPiLiveLedgerRecord["reason"],
): Omit<
  TaskWorldPiLiveLedgerRecord,
  "schema" | "attempt_id" | "request_digest" | "content_digest"
> {
  return {
    status: "unavailable",
    reason,
    text: null,
    sha256: null,
    size_bytes: null,
    truncated: null,
    provider_contact: { state: "unknown", reason: "ledger_unavailable" },
    model_completion: { state: "unknown" },
    q5: { state: "unknown" },
  }
}

function verifyLiveLedger(
  input: unknown,
  reservation: DockerReservationV6,
): TaskWorldPiLiveLedgerRecord {
  if (!isRecord(input)) throw invalid("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
  const outcome: TaskWorldPiLiveLedgerOutcome =
    input["status"] === "collected" && typeof input["text"] === "string"
      ? { status: "collected", text: input["text"] }
      : input["status"] === "absent" &&
          (input["reason"] === "gateway_not_started" || input["reason"] === "ledger_missing")
        ? { status: "absent", reason: input["reason"] }
        : {
            status: "unavailable",
            reason: input["reason"] as TaskWorldPiLiveLedgerUnavailableReason,
          }
  const expected = sealLiveLedgerRecord(
    reservation,
    outcome,
    input["schema"] === LIVE_LEDGER_RECORD_V1 ? LIVE_LEDGER_RECORD_V1 : LIVE_LEDGER_RECORD,
  )
  if (canonicalJson(expected) !== canonicalJson(input))
    throw invalid("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
  return expected
}

// ---------------------------------------------------------------------------------------------
// Exchange (47)

export type TaskWorldPiLiveExchangeRecord = Readonly<{
  schema: "goppi.task_world_pi_live_gateway_exchange.v1"
  attempt_id: string
  request_digest: string
  ledger_digest: string
  status: "collected" | "unavailable"
  reason:
    | null
    | "exchange_missing"
    | "exchange_unreadable"
    | "exchange_conflict"
    | "collector_rejected"
    | "ledger_unavailable"
  slots: readonly Readonly<{
    request: number
    request_side: TaskWorldPiExchangeSide | Readonly<{ state: "missing" }>
    response_side: TaskWorldPiExchangeSide | Readonly<{ state: "missing" }>
  }>[]
  content_digest: string
}>

type LiveSide = TaskWorldPiLiveExchangeRecord["slots"][number]["request_side"]

/**
 * Seals the collected slots against the live ledger (46): each slot belongs to a ledger request; a
 * forward intent's request slot is present and has its received digest; a settled `recorded` or
 * `withheld` response is present with the settled body digest; a response slot exists only after
 * `http_response_received` (a slot committed before a settlement that was not written is accepted
 * as delivery unknown; the owner no longer collects one, but earlier versions sealed it). Throws
 * when the slots and the ledger disagree.
 */
export function sealTaskWorldPiLiveExchangeRecord(
  reservation: DockerReservationV6,
  ledger: TaskWorldPiLiveLedgerRecord,
  outcome:
    | Readonly<{ status: "collected"; slots: ReadonlyMap<string, TaskWorldPiExchangeSide> }>
    | Readonly<{
        status: "unavailable"
        reason: Exclude<TaskWorldPiLiveExchangeRecord["reason"], null>
      }>,
): TaskWorldPiLiveExchangeRecord {
  let fields: Pick<TaskWorldPiLiveExchangeRecord, "status" | "reason" | "slots">
  if (outcome.status === "unavailable")
    fields = { status: "unavailable", reason: outcome.reason, slots: [] }
  else {
    const requests =
      ledger.status === "collected" && ledger.text !== null
        ? readTaskWorldPiLiveLedger(ledger.text, {
            taskId: reservation.request.task_id,
            attemptId: reservation.attempt_id,
          }).requests
        : null
    if (requests === null) {
      if (outcome.slots.size > 0) throw invalid("DOCKER_TASK_WORLD_PI_EXCHANGE_INVALID")
      fields = { status: "collected", reason: null, slots: [] }
    } else {
      const slots: Array<TaskWorldPiLiveExchangeRecord["slots"][number]> = []
      let used = 0
      for (const [number, request] of requests) {
        const requestSide = outcome.slots.get(`${number}:request`)
        const responseSide = outcome.slots.get(`${number}:response`)
        const settledSlot = request.settled?.["slot"]
        const settledDigest = request.settled?.["body_sha256"]
        if (
          (request.forwarded &&
            (requestSide?.state !== "recorded" ||
              requestSide.sha256 !== request.received_sha256)) ||
          (responseSide !== undefined && request.status === null) ||
          ((settledSlot === "recorded" || settledSlot === "withheld") &&
            (responseSide?.state !== settledSlot || responseSide.sha256 !== settledDigest)) ||
          (settledSlot === "none" && responseSide !== undefined)
        )
          throw invalid("DOCKER_TASK_WORLD_PI_EXCHANGE_INVALID")
        used += (requestSide === undefined ? 0 : 1) + (responseSide === undefined ? 0 : 1)
        slots.push({
          request: number,
          request_side: requestSide ?? { state: "missing" },
          response_side: responseSide ?? { state: "missing" },
        })
      }
      if (used !== outcome.slots.size) throw invalid("DOCKER_TASK_WORLD_PI_EXCHANGE_INVALID")
      fields = { status: "collected", reason: null, slots }
    }
  }
  const payload = {
    schema: "goppi.task_world_pi_live_gateway_exchange.v1" as const,
    attempt_id: reservation.attempt_id,
    request_digest: reservation.request_digest,
    ledger_digest: ledger.content_digest,
    ...fields,
  }
  return deepFreeze({
    ...payload,
    content_digest: calculateLengthPrefixedSha256([
      "goppi:task-world-pi-live-gateway-exchange:v1",
      canonicalJson(payload),
    ]),
  })
}

function verifyLiveExchange(
  input: unknown,
  reservation: DockerReservationV6,
  ledger: TaskWorldPiLiveLedgerRecord,
): TaskWorldPiLiveExchangeRecord {
  if (!isRecord(input)) throw invalid("DOCKER_TASK_WORLD_PI_EXCHANGE_INVALID")
  let outcome: Parameters<typeof sealTaskWorldPiLiveExchangeRecord>[2]
  if (input["status"] === "unavailable")
    outcome = {
      status: "unavailable",
      reason: input["reason"] as Exclude<TaskWorldPiLiveExchangeRecord["reason"], null>,
    }
  else {
    const slots = new Map<string, TaskWorldPiExchangeSide>()
    let raw = 0
    for (const entry of Array.isArray(input["slots"]) ? input["slots"] : []) {
      if (!isRecord(entry)) throw invalid("DOCKER_TASK_WORLD_PI_EXCHANGE_INVALID")
      for (const side of ["request", "response"] as const) {
        const value = verifySide(entry[`${side}_side`])
        if (value.state === "missing") continue
        raw += value.state === "recorded" ? value.size_bytes : 0
        slots.set(`${String(entry["request"])}:${side}`, value)
      }
    }
    if (raw > TASK_WORLD_PI_EXCHANGE_RAW_MAX_BYTES)
      throw invalid("DOCKER_TASK_WORLD_PI_EXCHANGE_INVALID")
    outcome = { status: "collected", slots }
  }
  const expected = sealTaskWorldPiLiveExchangeRecord(reservation, ledger, outcome)
  if (canonicalJson(expected) !== canonicalJson(input))
    throw invalid("DOCKER_TASK_WORLD_PI_EXCHANGE_INVALID")
  return expected
}

/** A stored side re-encodes to the canonical slot bytes the gateway committed. */
function verifySide(input: unknown): LiveSide {
  if (!isRecord(input)) throw invalid("DOCKER_TASK_WORLD_PI_EXCHANGE_INVALID")
  if (input["state"] === "missing" && Object.keys(input).length === 1) return { state: "missing" }
  const bytes =
    input["state"] === "recorded" && typeof input["base64"] === "string"
      ? taskWorldPiExchangeV2RecordedSlot(Buffer.from(input["base64"], "base64"))
      : input["state"] === "withheld" && typeof input["sha256"] === "string"
        ? taskWorldPiExchangeV2WithheldSlot("credential_detected", input["sha256"])
        : null
  const parsed = bytes === null ? null : parseTaskWorldPiExchangeV2Slot(bytes)
  if (parsed === null) throw invalid("DOCKER_TASK_WORLD_PI_EXCHANGE_INVALID")
  const side: TaskWorldPiExchangeSide =
    parsed.state === "recorded"
      ? {
          state: "recorded",
          base64: parsed.base64,
          size_bytes: parsed.size_bytes,
          sha256: parsed.sha256,
        }
      : { state: "withheld", reason: parsed.reason, sha256: parsed.sha256 }
  if (canonicalJson(side) !== canonicalJson(input))
    throw invalid("DOCKER_TASK_WORLD_PI_EXCHANGE_INVALID")
  return side
}

// ---------------------------------------------------------------------------------------------
// The journal

export type TaskWorldPiLiveRecordKey = keyof typeof LIVE_SLOTS

type SlotValue<K extends TaskWorldPiLiveRecordKey> = (typeof LIVE_SLOTS)[K] extends {
  readonly schema: z.ZodType<infer T>
}
  ? Readonly<T>
  : never

export type TaskWorldPiLiveJournal = Readonly<{
  [K in Exclude<
    TaskWorldPiLiveRecordKey,
    "terminal" | "ledger" | "exchange" | "precreate"
  >]: SlotValue<K> | null
}> &
  Readonly<{
    precreate: TaskWorldPiPrecreateCheck | null
    terminal: DockerProcessReceipt | null
    ledger: TaskWorldPiLiveLedgerRecord | null
    exchange: TaskWorldPiLiveExchangeRecord | null
    candidateOutput: TaskWorldPiCandidateOutputSummary | null
  }>

export type TaskWorldPiCandidateOutputSummary = Readonly<{
  content_digest: string
  withheld: TaskWorldPiCandidateOutput["withheld"]
}>

export type DockerPiLiveSnapshot = Readonly<{
  reservation: DockerReservationV6
  daemonBinding: DockerDaemonBinding
  reservationEnvelopeDigest: string
  /** Verified attempt-local owner scope; absent/false keeps the journal readable but non-writable. */
  ownerPidNamespaceIdentity?: string | null
  ownerScopeVerified?: boolean
  journal: TaskWorldPiLiveJournal
  receipt: DockerProcessReceipt | null
  cleanup: DockerCleanupState
  /** Docker did not confirm the result of the credential-bearing create. */
  gatewayCreateUnconfirmed?: true
  /** The create was never sent or Docker definitively refused it. */
  gatewayCreateRejected?: true
  /** An explicit recovery got a not-found answer while the create was unconfirmed. */
  gatewayRecoveryMissing?: true
}>

/**
 * Each record's artifact, schema and the records that must precede it. Conditional orders (the
 * receipt's) are in `verifyTaskWorldPiLiveOrder`.
 */
const LIVE_SLOTS = {
  networks: { artifact: "01-networks-created.json", schema: NetworksSchema, after: [] },
  relayCreated: {
    artifact: "02-relay-created.json",
    schema: RelayCreatedSchema,
    after: ["networks"],
  },
  relayStarted: {
    artifact: "03-relay-started.json",
    schema: RelayStartedSchema,
    after: ["relayCreated"],
  },
  socketVolume: {
    artifact: "04-socket-volume-created.json",
    schema: SocketVolumeSchema,
    after: ["relayStarted"],
  },
  workspaceCreated: {
    artifact: "05-workspace-created.json",
    schema: WorkspaceCreatedSchema,
    after: ["socketVolume"],
  },
  workspaceSeeded: {
    artifact: "06-workspace-seeded.json",
    schema: WorkspaceSeededSchema,
    after: ["workspaceCreated"],
  },
  gatewayCreated: {
    artifact: "07-gateway-created.json",
    schema: GatewayCreatedSchema,
    after: ["workspaceSeeded"],
  },
  gatewayChecked: {
    artifact: "08-gateway-checked.json",
    schema: GatewayCheckedSchema,
    after: ["gatewayCreated"],
  },
  gatewayStartIntent: {
    artifact: "09-gateway-start-intended.json",
    schema: GatewayStartIntentSchema,
    after: ["gatewayChecked"],
  },
  precreate: {
    artifact: "12-precreate-checked.json",
    schema: z.unknown(),
    after: ["gatewayStartIntent"],
  },
  candidate: {
    artifact: "10-container-created.json",
    schema: CandidateCreatedSchema,
    after: ["precreate"],
  },
  mountChecked: {
    artifact: "15-mount-checked.json",
    schema: MountCheckedSchema,
    after: ["candidate"],
  },
  startIntent: {
    artifact: "20-start-intended.json",
    schema: StartIntentSchema,
    after: ["mountChecked"],
  },
  terminal: { artifact: "30-terminal-observed.json", schema: TerminalSchema, after: [] },
  execUnfinished: {
    artifact: "31-workspace-exec-unfinished.json",
    schema: ExecUnfinishedSchema,
    after: ["workspaceCreated"],
  },
  measured: {
    artifact: "33-workspace-measured.json",
    schema: MeasuredSchema,
    after: ["terminal", "workspaceSeeded"],
  },
  collected: {
    artifact: "35-workspace-collected.json",
    schema: CollectedSchema,
    after: ["terminal", "workspaceCreated"],
  },
  relayTerminal: {
    artifact: "44-relay-terminal.json",
    schema: RelayTerminalSchema,
    after: ["terminal"],
  },
  gatewayTerminal: {
    artifact: "45-gateway-terminal.json",
    schema: GatewayTerminalSchema,
    after: ["terminal"],
  },
  ledger: { artifact: "46-gateway-ledger.json", schema: z.unknown(), after: ["gatewayTerminal"] },
  exchange: { artifact: "47-gateway-exchange.json", schema: z.unknown(), after: ["ledger"] },
  candidateCleaned: { artifact: "50-container-cleaned.json", schema: CleanedSchema, after: [] },
  gatewayCleaned: { artifact: "51-gateway-cleaned.json", schema: GatewayCleanedSchema, after: [] },
  socketVolumeRemoved: {
    artifact: "52-socket-volume-removed.json",
    schema: SocketVolumeRemovedSchema,
    after: ["candidateCleaned", "gatewayCleaned"],
  },
  relayCleaned: { artifact: "53-relay-cleaned.json", schema: RelayCleanedSchema, after: [] },
  workspaceRemoved: {
    artifact: "54-workspace-removed.json",
    schema: WorkspaceRemovedSchema,
    after: [],
  },
  networksRemoved: {
    artifact: "55-networks-removed.json",
    schema: NetworksRemovedSchema,
    after: ["gatewayCleaned", "relayCleaned"],
  },
} as const satisfies Record<
  string,
  Readonly<{ artifact: string; schema: z.ZodType; after: readonly string[] }>
>

export const TASK_WORLD_PI_LIVE_RECORD_ARTIFACTS: Readonly<
  Record<TaskWorldPiLiveRecordKey, string>
> = Object.freeze(
  Object.fromEntries(
    Object.entries(LIVE_SLOTS).map(([key, slot]) => [key, slot.artifact]),
  ) as Record<TaskWorldPiLiveRecordKey, string>,
)
/** Cleanup records written once the receipt is durable. */
const AFTER_RECEIPT: readonly TaskWorldPiLiveRecordKey[] = [
  "candidateCleaned",
  "gatewayCleaned",
  "socketVolumeRemoved",
  "relayCleaned",
  "workspaceRemoved",
  "networksRemoved",
]
export const TASK_WORLD_PI_LIVE_CANDIDATE_OUTPUT = "25-candidate-output.json"
export const TASK_WORLD_PI_LIVE_LEDGER_MAX_BYTES = 4 * 1024 * 1024
export const TASK_WORLD_PI_LIVE_EXCHANGE_MAX_BYTES = 2 * 1024 * 1024

/** The stored values of one journal before verification: parsed JSON, or null where absent. */
export type TaskWorldPiLiveStoredValues = Readonly<{
  records: Readonly<Partial<Record<TaskWorldPiLiveRecordKey, unknown>>>
  candidateOutputText: string | null
  receipt: unknown
  receiptPersisted: unknown
}>

/**
 * Verifies a whole v6 journal: every record against its schema and the reservation, every order,
 * and the receipt. Throws `DOCKER_TASK_WORLD_PI_RECORD_INVALID` or
 * `DOCKER_TASK_WORLD_PI_JOURNAL_ORDER_INVALID` on the first failure.
 */
export function verifyTaskWorldPiLiveJournal(
  reservation: DockerReservationV6,
  stored: TaskWorldPiLiveStoredValues,
): Readonly<{
  journal: TaskWorldPiLiveJournal
  receipt: DockerProcessReceipt | null
  cleanup: DockerCleanupState
}> {
  const journal: Record<string, unknown> = {}
  for (const key of Object.keys(LIVE_SLOTS) as TaskWorldPiLiveRecordKey[]) journal[key] = null
  // Each record is checked in slot order, against the records before it.
  for (const key of Object.keys(LIVE_SLOTS) as TaskWorldPiLiveRecordKey[]) {
    const value = stored.records[key]
    if (value === undefined || value === null) continue
    journal[key] = verifyLiveRecord(reservation, journal as TaskWorldPiLiveJournal, key, value)
  }
  const container = journal["candidate"] as SlotValue<"candidate"> | null
  journal["candidateOutput"] = null
  if (stored.candidateOutputText !== null) {
    const output = verifyTaskWorldPiCandidateOutput(
      stored.candidateOutputText,
      candidateOutputReservation(reservation),
      container as DockerContainerCheckpoint | null,
    )
    if (journal["startIntent"] === null) throw invalid("DOCKER_TASK_WORLD_PI_JOURNAL_ORDER_INVALID")
    journal["candidateOutput"] = {
      content_digest: output.content_digest,
      withheld: output.withheld,
    }
  }
  const frozen = Object.freeze(journal) as TaskWorldPiLiveJournal
  let receipt: DockerProcessReceipt | null = null
  if (stored.receipt !== null) {
    receipt = verifyDockerProcessReceipt(stored.receipt)
    if (canonicalJson(receipt) !== canonicalJson(frozen.terminal) || !receiptPrerequisites(frozen))
      throw invalid("DOCKER_TASK_WORLD_PI_JOURNAL_ORDER_INVALID")
  }
  if (
    stored.receiptPersisted !== null &&
    (receipt === null ||
      canonicalJson(stored.receiptPersisted) !==
        canonicalJson({
          schema: "goppi.docker_receipt_persisted.v1",
          receipt_digest: receipt.content_digest,
        }))
  )
    throw invalid("DOCKER_TASK_WORLD_PI_JOURNAL_ORDER_INVALID")
  for (const key of AFTER_RECEIPT)
    if (frozen[key] !== null && receipt === null)
      throw invalid("DOCKER_TASK_WORLD_PI_JOURNAL_ORDER_INVALID")
  return { journal: frozen, receipt, cleanup: taskWorldPiLiveCleanup(frozen) }
}

/**
 * Admits one new record into a verified journal: the same check a read applies, against the
 * journal as it is now. The writer stores exactly the returned value.
 */
export function admitTaskWorldPiLiveRecord<K extends TaskWorldPiLiveRecordKey>(
  snapshot: DockerPiLiveSnapshot,
  key: K,
  value: unknown,
): unknown {
  if (snapshot.journal[key] !== null) throw invalid("DOCKER_TASK_WORLD_PI_JOURNAL_ORDER_INVALID")
  if (AFTER_RECEIPT.includes(key) !== (snapshot.receipt !== null))
    throw invalid("DOCKER_TASK_WORLD_PI_JOURNAL_ORDER_INVALID")
  if (key !== "terminal" && !AFTER_RECEIPT.includes(key) && snapshot.journal.terminal !== null) {
    // Before the terminal only the pre-start records exist; after it only the conclusion ones.
    const conclusion: readonly TaskWorldPiLiveRecordKey[] = [
      "execUnfinished",
      "measured",
      "collected",
      "relayTerminal",
      "gatewayTerminal",
      "ledger",
      "exchange",
    ]
    if (!conclusion.includes(key)) throw invalid("DOCKER_TASK_WORLD_PI_JOURNAL_ORDER_INVALID")
  }
  // A terminal is admitted as its receipt and stored inside its v1 record.
  return verifyLiveRecord(
    snapshot.reservation,
    snapshot.journal,
    key,
    key === "terminal" ? { schema: "goppi.docker_terminal_observed.v1", receipt: value } : value,
  )
}

/** The receipt follows every conclusion record its journal requires. */
function receiptPrerequisites(journal: TaskWorldPiLiveJournal): boolean {
  return (
    journal.terminal !== null &&
    journal.relayTerminal !== null &&
    journal.gatewayTerminal !== null &&
    journal.ledger !== null &&
    journal.exchange !== null &&
    (journal.workspaceCreated === null || journal.collected !== null) &&
    (journal.workspaceSeeded?.status !== "seeded" || journal.measured !== null)
  )
}

/**
 * The one rule for keeping the socket volume (`52` `retained_for_operator`): the ledger or the
 * exchange could not be captured, so the volume is the only copy of what the gateway wrote. A
 * ledger absent from the owned volume, or a gateway never started, leaves nothing to keep.
 */
export function taskWorldPiLiveSocketVolumeRetained(journal: TaskWorldPiLiveJournal): boolean {
  return journal.ledger?.status === "unavailable" || journal.exchange?.status === "unavailable"
}

export function taskWorldPiLiveReceiptReady(journal: TaskWorldPiLiveJournal): boolean {
  return receiptPrerequisites(journal)
}

/** A keyed create may still materialize when neither create nor stop identified a container. */
export function taskWorldPiLiveGatewayCreateUnresolved(snapshot: DockerPiLiveSnapshot): boolean {
  const { journal } = snapshot
  return (
    journal.workspaceSeeded?.status === "seeded" &&
    snapshot.gatewayCreateRejected !== true &&
    journal.gatewayCreated?.container_id == null &&
    journal.gatewayTerminal?.container_id == null &&
    journal.gatewayCleaned === null
  )
}

function taskWorldPiLiveCleanup(journal: TaskWorldPiLiveJournal): DockerCleanupState {
  if (AFTER_RECEIPT.some((key) => journal[key] === null)) return "pending"
  return journal.socketVolumeRemoved?.state === "retained_for_operator"
    ? "retained_for_operator"
    : "removed"
}

function verifyLiveRecord(
  reservation: DockerReservationV6,
  journal: TaskWorldPiLiveJournal,
  key: TaskWorldPiLiveRecordKey,
  value: unknown,
): unknown {
  const slot = LIVE_SLOTS[key]
  for (const before of slot.after)
    if (journal[before as TaskWorldPiLiveRecordKey] === null)
      throw invalid("DOCKER_TASK_WORLD_PI_JOURNAL_ORDER_INVALID")
  const parsed = slot.schema.safeParse(value)
  if (!parsed.success) throw invalid("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
  const request = reservation.request
  const record = parsed.data as Record<string, unknown>
  const ok = ((): boolean => {
    switch (key) {
      case "relayCreated":
        return (
          record["program_source"] === "test_profile" ||
          record["source_digest"] === request.relay.source_digest
        )
      case "relayStarted":
        return record["container_id"] === journal.relayCreated?.container_id
      case "workspaceSeeded":
        return (
          record["status"] !== "seeded" ||
          ((record["usage"] as { pages: number }).pages * 4_096 <=
            request.workspace.limits.initial_bytes &&
            (record["usage"] as { entries: number }).entries <=
              request.workspace.limits.initial_entries)
        )
      case "gatewayCreated":
        return (
          journal.workspaceSeeded?.status === "seeded" &&
          (record["create_outcome"] !== "created" || record["container_id"] !== null)
        )
      case "gatewayChecked":
        return (
          journal.gatewayCreated?.create_outcome === "created" &&
          record["container_id"] === journal.gatewayCreated.container_id &&
          (record["program_source"] === "test_profile" ||
            record["source_digest"] === request.gateway.source_digest)
        )
      case "gatewayStartIntent":
      case "startIntent":
        return record["owner_instance_id"] === reservation.owner.instance_id
      case "precreate":
        verifyTaskWorldPiPrecreateCheck(value)
        return true
      case "candidate":
        return (
          journal.precreate?.status === "matches_request" &&
          record["container_name"] === reservation.names.candidate &&
          record["image_id"] === reservation.candidate_image.image_id
        )
      case "mountChecked":
        return (
          record["container_id"] === journal.candidate?.container_id &&
          record["user"] === `${request.candidate.user.uid}:${request.candidate.user.gid}` &&
          record["workspace_volume"] === reservation.names.workspace_volume &&
          record["socket_volume"] === reservation.names.socket_volume &&
          record["memory_bytes"] === request.limits.candidate.memory_bytes &&
          record["memory_swap_bytes"] === request.limits.candidate.memory_bytes &&
          record["nano_cpus"] === request.limits.candidate.cpu_count * 1_000_000_000 &&
          record["pids"] === request.limits.candidate.pids &&
          record["tmpfs_bytes"] === request.limits.candidate.tmpfs_bytes
        )
      case "terminal":
        return terminalBound(reservation, journal, record["receipt"])
      case "measured":
        return journal.workspaceSeeded?.status === "seeded"
      case "collected":
        return (
          (record["status"] !== "accepted" ||
            (journal.workspaceSeeded?.status === "seeded" &&
              record["destination_leaf"] === `${reservation.attempt_id}/collected`)) &&
          (record["status"] !== "lost" ||
            record["reason"] !== "workspace_not_seeded" ||
            journal.workspaceSeeded?.status !== "seeded")
        )
      case "relayTerminal":
        return (
          record["container_id"] === null ||
          record["container_id"] === journal.relayCreated?.container_id ||
          journal.relayCreated === null
        )
      case "gatewayTerminal":
        // A recovery may find by name a keyed container whose create outcome was not journaled.
        return (
          (journal.gatewayCreated?.container_id == null ||
            record["container_id"] === null ||
            record["container_id"] === journal.gatewayCreated.container_id) &&
          ((record["state"] !== "killed" && record["state"] !== "exited_before_kill") ||
            journal.gatewayStartIntent !== null)
        )
      case "ledger":
        return true
      case "exchange":
        return true
      case "socketVolumeRemoved":
        return (
          (record["state"] === "retained_for_operator") ===
            taskWorldPiLiveSocketVolumeRetained(journal) ||
          record["state"] === "missing" ||
          record["state"] === "not_created"
        )
      case "candidateCleaned":
        return record["container_id"] === (journal.candidate?.container_id ?? null)
      default:
        return true
    }
  })()
  if (!ok) throw invalid("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
  if (key === "precreate") return verifyTaskWorldPiPrecreateCheck(value)
  if (key === "terminal") return verifyDockerProcessReceipt(record["receipt"])
  if (key === "ledger") {
    const ledger = verifyLiveLedger(value, reservation)
    // The gateway's ledger reads as never started only when no start was intended.
    if ((ledger.reason === "gateway_not_started") !== (journal.gatewayStartIntent === null))
      throw invalid("DOCKER_TASK_WORLD_PI_RECORD_INVALID")
    return ledger
  }
  if (key === "exchange") {
    if (journal.ledger === null) throw invalid("DOCKER_TASK_WORLD_PI_JOURNAL_ORDER_INVALID")
    return verifyLiveExchange(value, reservation, journal.ledger)
  }
  return deepFreeze(record)
}

/** The candidate's terminal receipt names this attempt, its image and its journaled container. */
function terminalBound(
  reservation: DockerReservationV6,
  journal: TaskWorldPiLiveJournal,
  input: unknown,
): boolean {
  const receipt = verifyDockerProcessReceipt(input)
  return (
    receipt.attempt_id === reservation.attempt_id &&
    receipt.request_digest === reservation.request_digest &&
    receipt.image_repo_digest === reservation.candidate_image.repo_digest &&
    receipt.image_id === reservation.candidate_image.image_id &&
    receipt.container_id === (journal.candidate?.container_id ?? null) &&
    (journal.startIntent !== null || receipt.termination_reason === "interrupted_before_start")
  )
}

/** The reservation fields the shared `25` record binds, which v5 and v6 share in meaning. */
export function candidateOutputReservation(reservation: DockerReservationV6) {
  return {
    attempt_id: reservation.attempt_id,
    request_digest: reservation.request_digest,
    request: {
      limits: { candidate: { output_bytes: reservation.request.limits.candidate.output_bytes } },
    },
  }
}

// ---------------------------------------------------------------------------------------------
// Outcome

/**
 * The attempt's outcome dimensions, each read from the one record that seals it and never derived
 * from another: provider contact, model completion and Q5 from the ledger (46), the workspace quota
 * from the runtime statfs judgment (33), and the collection from 35. A dimension whose record is not
 * written yet is `pending`; none becomes success by absence.
 */
export function taskWorldPiLiveAttemptOutcome(journal: TaskWorldPiLiveJournal) {
  const ledger = journal.ledger
  return Object.freeze({
    provider_contact: ledger?.provider_contact ?? { state: "pending" as const },
    model_completion: ledger?.model_completion ?? { state: "pending" as const },
    q5: ledger?.q5 ?? { state: "pending" as const },
    workspace_quota:
      journal.measured === null
        ? journal.workspaceSeeded?.status === "seeded"
          ? { state: "pending" as const }
          : { state: "not_measured" as const }
        : journal.measured.quota === "unavailable"
          ? { state: "unavailable" as const, cause: journal.measured.cause }
          : { state: journal.measured.quota, usage: journal.measured.usage },
    collection:
      journal.collected === null
        ? { state: "pending" as const }
        : { state: journal.collected.status },
    /**
     * Where the gateway and relay programs came from: `request_bound` (the request's production
     * programs) or `test_profile` (an internal test seam); null before the container was checked.
     */
    programs: {
      gateway: journal.gatewayChecked?.program_source ?? null,
      relay: journal.relayCreated?.program_source ?? null,
    },
  })
}

/**
 * What the programs that ran say about the attempt: `live` only when the gateway and the relay both
 * ran the request's own programs, `test_profile_not_live_evidence` when either ran the test profile,
 * and `not_started` while neither was checked. A seal and every surface read it from here.
 */
export function taskWorldPiLiveProgramEvidence(
  programs: ReturnType<typeof taskWorldPiLiveAttemptOutcome>["programs"],
): "live" | "test_profile_not_live_evidence" | "not_started" {
  const ran = [programs.gateway, programs.relay]
  if (ran.includes("test_profile")) return "test_profile_not_live_evidence"
  return ran.every((program) => program === "request_bound") ? "live" : "not_started"
}

// ---------------------------------------------------------------------------------------------

const BoundSchema = z
  .object({
    schema: z.literal("goppi.docker_attempt_reservation_bound.v3"),
    reservation: z
      .object({
        schema: z.literal("goppi.docker_attempt_reservation.v6"),
        attempt_id: z.string(),
        request_digest: Digest,
        project_scope_id: z.string().regex(/^[a-f0-9]{16}$/u),
        owner: z
          .object({
            pid: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
            hostname: z.string().min(1).max(255),
            instance_id: z.string().min(1).max(128),
          })
          .strict(),
        request: z.unknown(),
        candidate_image: z
          .object({
            repo_digest: z.string(),
            image_id: Digest,
            platform: z.literal("linux"),
            architecture: z.string().min(1).max(64),
          })
          .strict(),
        gateway_image: z.object({ repo_digest: z.string(), image_id: Digest }).strict(),
        names: z.record(z.string(), z.string()),
      })
      .strict(),
    daemon_binding: z
      .object({ context_name: z.string().min(1).max(256), engine_id: z.string().min(1).max(256) })
      .strict(),
    content_digest: Digest,
  })
  .strict()

function sha256Text(text: string): string {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`
}

function invalid(code: string): TypeError {
  return new TypeError(code)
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
