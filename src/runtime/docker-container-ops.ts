import { createExactUtf8Decoder } from "../content-addressing/exact-utf8.js"
import { type CapturedOutput, NO_OUTPUT } from "./captured-stream.js"
import {
  type DockerCliRequest,
  type DockerCliResult,
  dockerDaemonCliCallFactor,
  runDockerCli,
} from "./docker-cli.js"
import {
  type DockerCleanupState,
  type DockerErrorCode,
  type DockerProcessObservation,
  type DockerProcessReceipt,
  type DockerProcessRequest,
  type DockerRecoveryResult,
  type DockerTerminalReason,
  sealDockerProcessReceipt,
  TASK_WORLD_PI_ROLE_LABEL,
  type TaskWorldPiRole,
  type TaskWorldPiUnavailableResult,
} from "./docker-contracts.js"
import type { DockerAttemptStore, DockerReservation, DockerReservationV5 } from "./docker-store.js"
import type { ProcessOutcome } from "./process-executor.js"

// Docker container primitives with one meaning for the v1-v4 executor and the v5 pod owner:
// the create that never pulls, ownership labels, container inspect/kill/remove, the v1-v4 attached
// start and its start-event watcher, which an isolated program run also uses, the attached-start
// terminal observation and its receipt, and the recovery-lock release. Flow-specific failure
// handling stays with its owner.

export type DockerImageIdentity = Readonly<{
  imageId: string
  platform: string
  architecture: string
}>
export type DockerUnavailable = Extract<DockerRecoveryResult, { readonly kind: "unavailable" }>

export type DockerContainerState = Readonly<{
  id: string
  imageId: string
  name: string
  labels: Readonly<Record<string, string>>
  running: boolean
  exitCode: number
  oomKilled: boolean
  startError: boolean
  startedAt: string | null
  finishedAt: string | null
  /** When Docker created the container, by Docker's clock. */
  createdAt: string | null
}>

export const LABEL_MANAGED = "dev.goppi.managed"
export const LABEL_ATTEMPT = "dev.goppi.attempt"
export const LABEL_REQUEST = "dev.goppi.request-digest"
export const LABEL_OWNER = "dev.goppi.owner-instance"
export const LABEL_PROJECT = "dev.goppi.project-scope"
export const LABEL_ROLE = TASK_WORLD_PI_ROLE_LABEL
export const PREFLIGHT_OUTPUT_LIMIT = 1024 * 1024
// Two complete 64-byte IDs with CRLF fit; a third or any extra output is unresolved.
const CONTAINER_DISCOVERY_OUTPUT_LIMIT = 132
/**
 * The start of every container create, v1-v5. Docker's default `--pull missing` pulls an image the
 * daemon lacks with the registry credentials of the CLI's configuration, so an image removed after
 * the owner inspected it would be fetched over the network. `never` creates only from the local
 * image, and a create that finds it gone fails like any other create failure. Docker CLI reference
 * `docker container create --pull` (always, missing, never; since 20.10) and docker/cli
 * `createContainer`, checked 2026-11-15.
 */
export const DOCKER_CREATE_WITHOUT_PULL = ["create", "--pull", "never"] as const
// A missing label projects as "" (the Go template zero value); only v5 pods check the role.
const CONTAINER_INSPECT_FORMAT = `{"id":{{json .Id}},"image_id":{{json .Image}},"name":{{json .Name}},"labels":{"${LABEL_MANAGED}":{{json (index .Config.Labels "${LABEL_MANAGED}")}},"${LABEL_ATTEMPT}":{{json (index .Config.Labels "${LABEL_ATTEMPT}")}},"${LABEL_REQUEST}":{{json (index .Config.Labels "${LABEL_REQUEST}")}},"${LABEL_OWNER}":{{json (index .Config.Labels "${LABEL_OWNER}")}},"${LABEL_PROJECT}":{{json (index .Config.Labels "${LABEL_PROJECT}")}},"${LABEL_ROLE}":{{json (index .Config.Labels "${LABEL_ROLE}")}}},"running":{{json .State.Running}},"exit_code":{{json .State.ExitCode}},"oom_killed":{{json .State.OOMKilled}},"start_error":{{if .State.Error}}true{{else}}false{{end}},"started_at":{{json .State.StartedAt}},"finished_at":{{json .State.FinishedAt}},"created_at":{{json .Created}}}`

export function unavailable<C extends DockerErrorCode>(
  code: C,
  retryable: boolean,
  detail?: string,
): Readonly<{ kind: "unavailable"; code: C; retryable: boolean; detail?: string }> {
  return detail === undefined
    ? { kind: "unavailable", code, retryable }
    : { kind: "unavailable", code, retryable, detail }
}

export function recorded(
  receipt: DockerProcessReceipt,
  cleanup: DockerCleanupState,
): Extract<DockerProcessObservation, { kind: "recorded" }> {
  return { kind: "recorded", receipt, output_available: false, cleanup }
}

export function ownedLabelArgs(
  attemptId: string,
  requestDigest: string,
  ownerInstance: string,
  projectScopeId: string,
  role?: TaskWorldPiRole,
): string[] {
  return [
    "--label",
    `${LABEL_MANAGED}=true`,
    "--label",
    `${LABEL_ATTEMPT}=${attemptId}`,
    "--label",
    `${LABEL_REQUEST}=${requestDigest}`,
    "--label",
    `${LABEL_OWNER}=${ownerInstance}`,
    "--label",
    `${LABEL_PROJECT}=${projectScopeId}`,
    ...(role === undefined ? [] : ["--label", `${LABEL_ROLE}=${role}`]),
  ]
}

export function ownedLabels(
  reservation: DockerReservation,
  labels: Readonly<Record<string, string>>,
): boolean {
  return (
    labels[LABEL_MANAGED] === "true" &&
    labels[LABEL_ATTEMPT] === reservation.attempt_id &&
    labels[LABEL_REQUEST] === reservation.request_digest &&
    labels[LABEL_OWNER] === reservation.owner.instance_id &&
    labels[LABEL_PROJECT] === reservation.project_scope_id
  )
}

export type DockerOwnedPiContainerDiscovery =
  | Readonly<{ kind: "singleton"; id: string }>
  | Readonly<{ kind: "none" | "unresolved" }>

/**
 * Find one provisional v5 stop locator by its complete ownership identity. This is read-only and
 * deliberately proves neither creation nor absence: callers may inspect a singleton before an
 * emergency stop, while every non-singleton or inexact answer remains unresolved policy evidence.
 */
export async function discoverOwnedPiContainer(
  input: Readonly<{
    executable: string
    reservation: DockerReservationV5
    role: "candidate" | "gateway"
    timeoutMs: number
  }>,
): Promise<DockerOwnedPiContainerDiscovery> {
  const filters = [
    [LABEL_MANAGED, "true"],
    [LABEL_ATTEMPT, input.reservation.attempt_id],
    [LABEL_REQUEST, input.reservation.request_digest],
    [LABEL_OWNER, input.reservation.owner.instance_id],
    [LABEL_PROJECT, input.reservation.project_scope_id],
    [LABEL_ROLE, input.role],
  ] as const
  const result = await runDockerCli({
    executable: input.executable,
    argv: [
      "container",
      "ls",
      "--all",
      "--no-trunc",
      "--quiet",
      ...filters.flatMap(([key, value]) => ["--filter", `label=${key}=${value}`]),
    ],
    timeoutMs: input.timeoutMs,
    outputLimitBytes: CONTAINER_DISCOVERY_OUTPUT_LIMIT,
  })
  if (result.kind !== "completed" || result.exitCode !== 0 || result.stderr.byteLength !== 0)
    return { kind: "unresolved" }

  const output = result.stdout.exactText()
  if (output === null) return { kind: "unresolved" }
  if (output.length === 0) return { kind: "none" }
  if (!/^(?:[0-9a-f]{64}\r?\n){1,2}$/.test(output)) return { kind: "unresolved" }
  const ids = output.split(/\r?\n/).slice(0, -1)
  if (ids.length !== 1) return { kind: "unresolved" }
  const id = ids[0]
  return id === undefined ? { kind: "unresolved" } : { kind: "singleton", id }
}

/** The single ownership rule: exact name, image and every reservation label (plus a v5 role). */
export function matchesAttemptContainer(
  reservation: DockerReservation,
  state: DockerContainerState,
  expected: Readonly<{ name: string; imageId: string; role?: TaskWorldPiRole }>,
  expectedContainerId?: string,
): boolean {
  return (
    (expectedContainerId === undefined || state.id === expectedContainerId) &&
    state.name === expected.name &&
    state.imageId === expected.imageId &&
    ownedLabels(reservation, state.labels) &&
    (expected.role === undefined || state.labels[LABEL_ROLE] === expected.role)
  )
}

export async function inspectContainer(
  executable: string,
  containerId: string,
  timeoutMs: number,
): Promise<
  | Readonly<{ kind: "available"; state: DockerContainerState }>
  | Readonly<{ kind: "missing" }>
  | Readonly<{ kind: "unavailable"; code: DockerErrorCode; retryable: boolean }>
> {
  const result = await runDockerCli({
    executable,
    argv: ["container", "inspect", "--format", CONTAINER_INSPECT_FORMAT, containerId],
    timeoutMs,
    outputLimitBytes: PREFLIGHT_OUTPUT_LIMIT,
  })
  if (dockerTargetAbsent(result, "container")) return { kind: "missing" }
  if (result.kind !== "completed" || result.exitCode !== 0)
    return unavailable("DOCKER_UNAVAILABLE", true)
  try {
    const value = result.stdout.json()
    if (!isRecord(value)) throw new TypeError()
    const labelValue = value["labels"]
    const labels = isRecord(labelValue)
      ? Object.fromEntries(
          Object.entries(labelValue).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        )
      : {}
    if (
      typeof value["id"] !== "string" ||
      typeof value["image_id"] !== "string" ||
      typeof value["name"] !== "string" ||
      !isRecord(labelValue) ||
      typeof value["running"] !== "boolean" ||
      typeof value["exit_code"] !== "number" ||
      typeof value["oom_killed"] !== "boolean" ||
      typeof value["start_error"] !== "boolean"
    )
      throw new TypeError()
    return {
      kind: "available",
      state: Object.freeze({
        id: value["id"],
        imageId: value["image_id"],
        name: value["name"].replace(/^\//, ""),
        labels,
        running: value["running"],
        exitCode: value["exit_code"],
        oomKilled: value["oom_killed"],
        startError: value["start_error"],
        startedAt: parseDockerTimestamp(value["started_at"]),
        finishedAt: parseDockerTimestamp(value["finished_at"]),
        createdAt: parseDockerTimestamp(value["created_at"]),
      }),
    }
  } catch {
    return unavailable("CONTAINER_IDENTITY_MISMATCH", false)
  }
}

export async function killOwnedContainer(
  executable: string,
  id: string,
  timeoutMs: number,
): Promise<void> {
  await runDockerCli({
    executable,
    argv: ["container", "kill", id],
    timeoutMs,
    outputLimitBytes: PREFLIGHT_OUTPUT_LIMIT,
  })
}

export type DockerContainerEnd =
  | Readonly<{
      kind: "ended"
      /**
       * The last state observed before the end; null when the container was already gone. It still
       * shows the container running when only Docker's removal confirmed the end, so no exit was
       * observed.
       */
      state: DockerContainerState | null
      /** This call killed the container after observing it running. */
      killedRunning: boolean
      /** The evidence that established the end. */
      disposition: "observed_stopped" | "removed_now" | "already_missing"
    }>
  | Readonly<{ kind: "unconfirmed" }>

/**
 * How long a container seen stopped by a kill this executor did not send stays for Docker's report
 * that the kernel's OOM killer sent it. Docker reports an OOM kill only when it handles
 * containerd's OOM event, apart from the exit and possibly after it: moby 24 and later then set
 * `State.OOMKilled` and write an `oom` event, earlier versions only write the event for a kill
 * handled after the exit, and a report for a container already removed is dropped (moby
 * `daemon/monitor.go` `ProcessEvent`, at 06db173 and v23.0.6, checked 2026-11-23). One containerd
 * lost, as when the container's cgroup is gone before its OOM watcher reads it, never comes. The
 * bound is chosen, not measured; the watcher's `oom` event ends the wait early.
 */
export const LATE_OOM_REPORT_WAIT_MS = 2_000
/**
 * The exit status Docker reports for a process SIGKILL ended, the OOM killer's signal: containerd
 * reports a process a signal ended as 128 plus the signal's number (`pkg/sys/reaper` `exitStatus`,
 * at b7a2526, checked 2026-11-23), which a process can also choose as its own exit status.
 */
const SIGKILL_EXIT_STATUS = 137

/** The looks `endAttemptContainer` takes at the container before it gives up. */
const END_LOOKS = 3
/**
 * The most Docker calls `endAttemptContainer` makes, each within its CLI limit: a first kill, its
 * looks, one kill or removal plus its confirmation between each two looks, and a last kill.
 */
export const END_ATTEMPT_DOCKER_CALLS = 1 + END_LOOKS + 2 * (END_LOOKS - 1) + 1

/**
 * The one way an attempt's container reaches its end before the attempt is concluded: no start
 * failure, timeout, receipt or delta is recorded until this has observed the container stopped or
 * Docker has confirmed its removal. A container Docker reports stopped (`State.Running` false)
 * after it started has ended; one that never started has ended only if no start was requested,
 * because Docker can still process a start it was sent. A container observed running is killed
 * once; one still running after that, one that cannot be inspected, and a never-started one whose
 * start was requested are removed with `docker rm --force`, which kills a running container and
 * succeeds only once it is gone. Docker refuses to start a container whose removal has begun
 * (moby `daemon/start.go`, "marked for removal", checked 2026-11-14), so a start it processes
 * between the last look and the removal runs only until that removal. Every other step is followed
 * by another look, so a start that lands in between is seen and its stop recorded. `END_LOOKS`
 * bound the work. Without an observed end the answer is `unconfirmed`, after one last kill that
 * stops spending and is not recorded.
 */
export async function endAttemptContainer(
  input: Readonly<{
    executable: string
    id: string
    timeoutMs: number
    /** A start was requested (an attach or start call was issued) and may still be pending. */
    startRequested: boolean
    /** Kill before the first look, because the attach ended early and the workload may run. */
    killFirst?: boolean
    /** The caller's own first look, already checked for ownership; never with `killFirst`. */
    observed?: Readonly<{ kind: "available"; state: DockerContainerState }>
  }>,
): Promise<DockerContainerEnd> {
  const { executable, id, timeoutMs } = input
  const killFirst = input.killFirst === true
  if (killFirst) await killOwnedContainer(executable, id, timeoutMs)
  let last: DockerContainerState | null = null
  let killedRunning = false
  for (let look = 0; look < END_LOOKS; look += 1) {
    const current =
      look === 0 && input.observed !== undefined && !killFirst
        ? input.observed
        : await inspectContainer(executable, id, timeoutMs)
    if (current.kind === "missing")
      return { kind: "ended", state: last, killedRunning, disposition: "already_missing" }
    if (current.kind === "available") {
      last = current.state
      if (!last.running && (containerStarted(last) || !input.startRequested))
        return { kind: "ended", state: last, killedRunning, disposition: "observed_stopped" }
    }
    if (look === END_LOOKS - 1) break
    if (current.kind === "available" && current.state.running && !killedRunning) {
      killedRunning = true
      await killOwnedContainer(executable, id, timeoutMs)
    } else {
      const removal = await removeContainerWithDisposition(executable, id, timeoutMs)
      if (removal !== "unavailable")
        return { kind: "ended", state: last, killedRunning, disposition: removal }
    }
  }
  await killOwnedContainer(executable, id, timeoutMs)
  return { kind: "unconfirmed" }
}

/**
 * `docker rm --force`: true only once Docker confirms the container gone, removed by this call or
 * already absent (the CLI exits 0 for an absent container under `--force`; older ones report it).
 */
export async function removeContainer(
  executable: string,
  id: string,
  timeoutMs: number,
): Promise<boolean> {
  return (await removeContainerWithDisposition(executable, id, timeoutMs)) !== "unavailable"
}

export async function removeContainerWithDisposition(
  executable: string,
  id: string,
  timeoutMs: number,
): Promise<"removed_now" | "already_missing" | "unavailable"> {
  const removed = await runDockerCli({
    executable,
    argv: ["container", "rm", "--force", id],
    timeoutMs,
    outputLimitBytes: PREFLIGHT_OUTPUT_LIMIT,
  })
  if (dockerTargetAbsent(removed, "container")) return "already_missing"
  if (removed.kind !== "completed" || removed.exitCode !== 0) return "unavailable"
  const confirmed = await inspectContainer(executable, id, timeoutMs)
  return confirmed.kind === "missing" ? "removed_now" : "unavailable"
}

/**
 * The one judgment that Docker reported a target absent: a failed CLI call whose daemon error is
 * the Engine API's not-found answer, "No such container" or "No such object" for a container and
 * "no such volume" for a volume (moby API and docker/cli `rm`, checked 2026-11-14). A permission
 * error, an unreachable daemon, an API version mismatch or a removal already in progress is never
 * an absence. A bound attempt accepts this parser's answer only from a CLI call whose pinned
 * context reported the same Engine ID before and after the call.
 */
export function dockerTargetAbsent(
  result: DockerCliResult,
  target: "container" | "volume",
): boolean {
  return (
    result.kind === "completed" &&
    result.exitCode !== 0 &&
    (target === "container" ? /no such (?:container|object)/i : /no such volume/i).test(
      result.stderr.exactText() ?? "",
    )
  )
}

/** The Engine's named-container conflict, which can precede registration of that name. */
export function dockerNameConflict(result: DockerCliResult): boolean {
  return (
    result.kind === "completed" &&
    result.exitCode !== 0 &&
    /Conflict\.\s*The container name\s+[^\n]+\s+is already in use\b/i.test(
      result.stderr.exactText() ?? "",
    )
  )
}

/** How an attached start ended, for the conclusion after its container's observed end. */
type AttachEnd = Readonly<{
  cli: DockerCliResult
  /**
   * This executor's own stop that took effect. `workload`: the workload deadline, which v1-v4 count
   * from Docker's start event until its die event, and v5 from its start call (its CLI's timeout).
   * `unobserved`: a v1-v4 stop that judged no workload: no start sent (no look, no replayed create
   * event, or a watcher already done), the start wait, a watcher that ended or saw the removal
   * before the start event, or the attached CLI's own cap outside the deadline. A caller's or
   * output consumer's stop is the CLI's `aborted`.
   */
  stop: "workload" | "unobserved" | null
  /** The start was sent to Docker. */
  startRequested: boolean
  /** Node emitted `spawn` for the local start subprocess. */
  startIssued: boolean
  /** A matching Docker start event passed the local issuance barrier. */
  startEventObserved: boolean
  /** Why live publication was ineligible; daemon failure poisons this session. */
  startObservationFailure: "ineligible" | "daemon_unconfirmed" | "storage_failed" | null
}>

/** An attached start's container classified after its observed end, for the receipt. */
export type AttachedStartTerminal =
  | Readonly<{
      kind: "ended"
      reason: DockerTerminalReason
      state: DockerContainerState | null
      process: ProcessOutcome
      /** The streams the receipt vouches for: only a start sent to Docker that ran has any. */
      output: CapturedOutput | null
      disposition: "observed_stopped" | "removed_now" | "already_missing"
    }>
  | Readonly<{ kind: "unconfirmed" }>

const NOT_STARTED: DockerCliResult = { kind: "aborted", ...NO_OUTPUT }

/**
 * Why `runAttachedStart` sent no start: the caller gave no creation time, the caller stopped, the
 * event watcher ended or did not replay the create event within the CLI limit, or it reported the
 * container's start, die or destroy, or its own end, before the start. `watcher` is how its
 * `docker events` call ended, once it had.
 */
export type DockerStartWithheld = Readonly<{
  reason:
    | "creation_time_unknown"
    | "caller_stopped"
    | "watcher_ended_before_create"
    | "create_event_not_seen"
    | "watcher_reported_first"
  event?: "start" | "die" | "destroy" | "ended"
  watcher?: DockerCliResult
}>

/**
 * A v1-v4 workload, or an isolated program, from its created container to its observed end.
 * `docker start --attach` does not say when Docker started the container or when its process
 * ended, so both come from Docker's own container events, and this executor, which follows them,
 * both enforces the workload deadline and judges it: the deadline runs from the start event and is
 * a `timeout` only when it fires before the die event and before the caller or output consumer
 * stops the run. A start goes only to a watcher that has replayed the create event and is still
 * open. Without a start event the watcher stays until the end is observed, because Docker reports
 * a start it processes after the last look before the removal's destroy event.
 */
export async function runAttachedStart(
  input: Readonly<{
    executable: string
    containerId: string
    /** Docker's creation time, from the look that found the container the attempt's; null without one. */
    createdAt: string | null
    /** Docker calls the caller made between the creation and this start, each within the CLI limit. */
    dockerCallsBeforeStart: number
    /** Monotonic time from the first ambiguous create dispatch to this start. */
    preStartElapsedMs?: number
    /**
     * Journals the start intent, right before the start: no start is sent without it, and a watcher
     * that ends or reports the container meanwhile, or the caller's abort, still keeps it unsent.
     */
    beforeStart: () => Promise<void>
    stdin: NonNullable<DockerCliRequest["stdin"]>
    outputLimitBytes: number
    workloadTimeoutMs: number
    cliTimeoutMs: number
    /**
     * How long the attached start may stay without Docker's start event. Without it, the larger of
     * the two limits above, so a caller with a long workload limit names its own.
     */
    startWaitMs?: number
    signal?: AbortSignal
    onStdoutChunk?: DockerCliRequest["onStdoutChunk"]
    /** Publishes the eligible start event before any terminal record. */
    onStartObserved?: () => Promise<"observed" | "daemon_unconfirmed" | "storage_failed">
  }>,
): Promise<
  AttachedStartTerminal &
    Readonly<{
      cli: DockerCliResult
      startIssued: boolean
      startEventObserved: boolean
      startObservationFailed: boolean
      startObservationFailure: "ineligible" | "daemon_unconfirmed" | "storage_failed" | null
      /** Why no start was sent; null once it was. */
      startWithheld: DockerStartWithheld | null
    }>
> {
  const { executable, containerId, cliTimeoutMs, workloadTimeoutMs } = input
  const startWaitMs = input.startWaitMs ?? Math.max(cliTimeoutMs, workloadTimeoutMs)
  // `--until`, by Docker's clock, ends a watcher no executor stops any more: the start wait, the
  // workload limit, the Docker CLI limit of every call around them (the caller's before the
  // start, the handshake, the end's, the wait for the last event and the look for a late OOM
  // report) and that look's wait.
  const callsAround =
    (input.dockerCallsBeforeStart +
      1 +
      END_ATTEMPT_DOCKER_CALLS +
      1 +
      1 +
      (input.onStartObserved === undefined ? 0 : 1)) *
    dockerDaemonCliCallFactor()
  const watch =
    input.createdAt === null || input.signal?.aborted
      ? undefined
      : watchContainerEvents(
          executable,
          containerId,
          input.createdAt,
          startWaitMs +
            workloadTimeoutMs +
            (input.preStartElapsedMs ?? 0) +
            callsAround * cliTimeoutMs +
            LATE_OOM_REPORT_WAIT_MS,
        )
  try {
    let attach: AttachEnd | undefined
    let withheld: DockerStartWithheld | null = null
    const created =
      watch === undefined ? undefined : await settles(watch.created, cliTimeoutMs, input.signal)
    if (watch !== undefined && created === true && !input.signal?.aborted) {
      // A watcher that has ended, or has already reported the container started or removed, gets no
      // start; `race` takes an outcome already settled before the resolved `undefined`.
      const replayed = await Promise.race([watch.outcome, Promise.resolve(undefined)])
      if (replayed === undefined && !input.signal?.aborted) {
        await input.beforeStart()
        const decided = await Promise.race([watch.outcome, Promise.resolve(undefined)])
        if (decided === undefined && !input.signal?.aborted)
          attach = await attachUntilStopped(input, watch, startWaitMs)
        else {
          withheld = startWithheld(watch, decided)
          if (input.onStartObserved !== undefined) attach = ineligibleAttach()
        }
      } else {
        withheld = startWithheld(watch, replayed)
        if (input.onStartObserved !== undefined) attach = ineligibleAttach()
      }
    } else if (input.signal?.aborted) withheld = { reason: "caller_stopped" }
    else if (watch === undefined) withheld = { reason: "creation_time_unknown" }
    else if (created === false) {
      const ended = watch.ended()
      withheld = {
        reason: "watcher_ended_before_create",
        ...(ended === undefined ? {} : { watcher: ended }),
      }
    } else withheld = { reason: "create_event_not_seen" }
    attach ??= {
      cli: NOT_STARTED,
      stop: input.signal?.aborted ? null : "unobserved",
      startRequested: false,
      startIssued: false,
      startEventObserved: false,
      startObservationFailure: null,
    }
    if (attach.startObservationFailure === "daemon_unconfirmed")
      return {
        kind: "unconfirmed",
        cli: attach.cli,
        startIssued: attach.startIssued,
        startEventObserved: attach.startEventObserved,
        startObservationFailed: true,
        startObservationFailure: attach.startObservationFailure,
        startWithheld: withheld,
      }
    const end = await endAttachedStart(executable, containerId, cliTimeoutMs, attach, watch)
    return {
      ...end,
      cli: attach.cli,
      startIssued: attach.startIssued,
      startEventObserved: attach.startEventObserved,
      startObservationFailed: attach.startObservationFailure !== null,
      startObservationFailure: attach.startObservationFailure,
      startWithheld: attach.startRequested ? null : withheld,
    }
  } finally {
    await watch?.close()
  }
}

/** The watcher's report that came before the start, with its CLI's end when that was the report. */
function startWithheld(
  watch: ContainerEventWatch,
  event: WatchOutcome | undefined,
): DockerStartWithheld {
  if (event === undefined) return { reason: "caller_stopped" }
  const ended = event === "ended" ? watch.ended() : undefined
  return {
    reason: "watcher_reported_first",
    event,
    ...(ended === undefined ? {} : { watcher: ended }),
  }
}

function ineligibleAttach(): AttachEnd {
  return {
    cli: NOT_STARTED,
    stop: "unobserved",
    startRequested: false,
    startIssued: false,
    startEventObserved: false,
    startObservationFailure: "ineligible",
  }
}

/**
 * The attached CLI under one timer: the start wait from the attach, replaced at the start event by
 * the workload deadline, which the die event clears. A die event clears only that deadline: a start
 * that fails can report die without start, and its start wait still bounds an attach that does not
 * return. A watcher that ends, or a removal, before the start event stops the run at once.
 */
async function attachUntilStopped(
  input: Parameters<typeof runAttachedStart>[0],
  watch: ContainerEventWatch,
  startWaitMs: number,
): Promise<AttachEnd> {
  let first: "workload" | "unobserved" | "caller" | "consumer" | undefined
  let armed = false
  let died = false
  // Historical callers have no durable observation profile and retain their existing semantics.
  // The new profile alone gates an event on the local subprocess's `spawn` event.
  let startIssued = input.onStartObserved === undefined
  let startEventObserved = false
  let startObservationFailure: AttachEnd["startObservationFailure"] = null
  let startPublication: Promise<void> | undefined
  const halt = new AbortController()
  const stop = (cause: "workload" | "unobserved"): void => {
    first ??= cause
    halt.abort()
  }
  const callerStopped = (): void => {
    first ??= "caller"
  }
  input.signal?.addEventListener("abort", callerStopped, { once: true })
  let timer = setTimeout(() => stop("unobserved"), startWaitMs)
  void watch.outcome.then((outcome) => {
    if (halt.signal.aborted) return
    if (outcome === "destroy" || outcome === "ended") stop("unobserved")
    else if (outcome === "start") {
      armed = true
      clearTimeout(timer)
      timer = setTimeout(() => stop("workload"), input.workloadTimeoutMs)
      if (!startIssued) {
        startObservationFailure = "ineligible"
        stop("unobserved")
        return
      }
      startEventObserved = true
      startPublication = (async () => {
        try {
          const result = await input.onStartObserved?.()
          if (result !== undefined && result !== "observed") {
            startObservationFailure = result
            stop("unobserved")
          }
        } catch {
          startObservationFailure = "storage_failed"
          stop("unobserved")
        }
      })()
    }
  })
  void watch.died.then((seen) => {
    if (!seen || !armed || halt.signal.aborted) return
    died = true
    clearTimeout(timer)
  })
  const cli = await runDockerCli({
    executable: input.executable,
    argv: ["start", "--attach", "--interactive", input.containerId],
    timeoutMs: startWaitMs + input.workloadTimeoutMs,
    outputLimitBytes: input.outputLimitBytes,
    stdin: input.stdin,
    signal: input.signal === undefined ? halt.signal : AbortSignal.any([input.signal, halt.signal]),
    onStdoutChunk: (chunk, observedAtUnixNano) => {
      try {
        input.onStdoutChunk?.(chunk, observedAtUnixNano)
      } catch (cause) {
        first ??= "consumer"
        throw cause
      }
    },
    ...(input.onStartObserved === undefined
      ? {}
      : {
          onSpawnSuccess: () => {
            startIssued = true
          },
        }),
  })
  if (input.onStartObserved !== undefined && !startIssued && startObservationFailure === null)
    startObservationFailure = "ineligible"
  await startPublication
  // Nothing arms or stops once the attach has returned.
  halt.abort()
  clearTimeout(timer)
  input.signal?.removeEventListener("abort", callerStopped)
  return {
    cli,
    // The CLI's own cap is this executor's stop too: the workload's while its deadline ran.
    stop:
      cli.kind === "aborted"
        ? first === "workload" || first === "unobserved"
          ? first
          : null
        : cli.kind === "timeout"
          ? armed && !died
            ? "workload"
            : "unobserved"
          : null,
    startRequested: true,
    startIssued,
    startEventObserved,
    startObservationFailure,
  }
}

/**
 * After the v5 candidate's attached start returns, brings its container to its end and classifies
 * that end for the receipt. Its one stop is the CLI's own deadline from the start call, a `timeout`
 * once Docker started the container. Without an observed end nothing may be concluded, and the
 * answer is `unconfirmed`.
 */
export function observeAttachedStart(
  executable: string,
  containerId: string,
  started: DockerCliResult,
  timeoutMs: number,
): Promise<AttachedStartTerminal> {
  return endAttachedStart(executable, containerId, timeoutMs, {
    cli: started,
    stop: started.kind === "timeout" ? "workload" : null,
    startRequested: true,
    startIssued: true,
    startEventObserved: false,
    startObservationFailure: null,
  })
}

/**
 * Brings an attached start's container to its end (`endAttemptContainer`), killing it first when
 * the attach did not end on its own, and classifies that end with what its watcher saw.
 */
async function endAttachedStart(
  executable: string,
  containerId: string,
  timeoutMs: number,
  attach: AttachEnd,
  watch?: ContainerEventWatch,
): Promise<AttachedStartTerminal> {
  const { cli, startRequested } = attach
  const end = await endAttemptContainer({
    executable,
    id: containerId,
    timeoutMs,
    startRequested,
    killFirst: startRequested && cli.kind !== "completed" && cli.kind !== "spawn_error",
  })
  if (end.kind === "unconfirmed") return end
  let { state } = end
  const dockerStarted = state !== null && containerStarted(state)
  // Docker reports a start before the removal that ends a never-started container, so the watcher's
  // first event there tells whether it started after the last look.
  const seen =
    watch !== undefined && startRequested && !dockerStarted
      ? await settles(watch.outcome, timeoutMs)
      : undefined
  // Only the start event shows a start: Docker also reports die for a start that failed.
  const eventStarted = seen === "start"
  // Never started only on proof: no start was sent, the watcher saw the removal first, or Docker
  // reports its start failed. v5 has no watcher and takes Docker's last look.
  const proof =
    !startRequested ||
    (watch === undefined ? state !== null : seen === "destroy" || state?.startError === true)
  const run = {
    notStarted: proof && !dockerStarted && !eventStarted,
    ranPastAttach: end.killedRunning || (eventStarted && !dockerStarted),
  }
  let reason = classifyTerminal(attach, state, run)
  // This reason comes only from a container seen stopped, which stays until the conclusion, so
  // Docker can still report an OOM kill on it.
  if (reason === "killed_cause_unknown" && state !== null) {
    state = await lookForLateOomReport(executable, containerId, timeoutMs, state, watch)
    reason = classifyTerminal(attach, state, run)
  }
  return {
    kind: "ended",
    reason,
    state,
    process: processOutcome(cli, reason, state),
    output:
      startRequested && reason !== "start_failed" && reason !== "transport_failed"
        ? { stdout: cli.stdout, stderr: cli.stderr }
        : null,
    disposition: end.disposition,
  }
}

function classifyTerminal(
  attach: AttachEnd,
  state: DockerContainerState | null,
  run: Readonly<{ notStarted: boolean; ranPastAttach: boolean }>,
): DockerTerminalReason {
  const { cli, stop } = attach
  // This executor's own stop: the workload deadline, or a stop that judged no workload and so gave
  // one that may have started no limit.
  if (stop !== null)
    return run.notStarted ? "start_failed" : stop === "workload" ? "timeout" : "transport_failed"
  if (cli.kind === "aborted" || cli.kind === "output_limit" || cli.kind === "stdin_error")
    return cli.kind
  // A container still running, or started only after the last look, ran past its ended attach.
  if (run.ranPastAttach || state === null) return "transport_failed"
  if (state.oomKilled) return "oom"
  if (state.startError) return "start_failed"
  if (cli.kind === "spawn_error") return "transport_failed"
  if (!containerStarted(state)) return run.notStarted ? "start_failed" : "transport_failed"
  // SIGKILL's status, which this executor did not send and Docker did not report as an OOM kill:
  // the kernel's OOM killer whose report Docker lost or has not made yet, another process on the
  // host, or the workload's own exit status. None of them is a completion.
  if (state.exitCode === SIGKILL_EXIT_STATUS) return "killed_cause_unknown"
  return "completed"
}

/**
 * Waits for Docker's report that the OOM killer ended a container seen stopped by a kill this
 * executor did not send, and adds it to the end as seen. The watcher's `oom` event for the
 * container, which this executor starts once, is that report. Without one within
 * `LATE_OOM_REPORT_WAIT_MS`, or without a watcher (a v5 or v6 candidate), one more look takes
 * `State.OOMKilled` of the same run: Docker gives each start its own start time.
 */
async function lookForLateOomReport(
  executable: string,
  containerId: string,
  timeoutMs: number,
  ended: DockerContainerState,
  watch: ContainerEventWatch | undefined,
): Promise<DockerContainerState> {
  const reported = await settles(
    watch?.oomReported ?? new Promise<never>(() => {}),
    LATE_OOM_REPORT_WAIT_MS,
  )
  if (reported === undefined) {
    const look = await inspectContainer(executable, containerId, timeoutMs)
    if (
      look.kind !== "available" ||
      !look.state.oomKilled ||
      look.state.startedAt !== ended.startedAt
    )
      return ended
  }
  return Object.freeze({ ...ended, oomKilled: true })
}

/** What a watcher reports first after the creation, in Docker's order, or that it ended first. */
type WatchOutcome = "start" | "die" | "destroy" | "ended"

type ContainerEventWatch = Readonly<{
  /** The create event, which the start waits for; false once the watcher ended without it. */
  created: Promise<boolean>
  /** The first of the start, die and destroy events, or `ended`. */
  outcome: Promise<WatchOutcome>
  /** The die event: the container's process ended. False once the watcher ended without it. */
  died: Promise<boolean>
  /** The oom event: Docker's report of an OOM kill. It never settles without one. */
  oomReported: Promise<true>
  /** How the `docker events` call ended, once it has; undefined while it runs. */
  ended: () => DockerCliResult | undefined
  close: () => Promise<void>
}>

/**
 * Follows one container's create, start, oom, die and destroy events (`docker events`) from its
 * creation on: `--since` replays what came before the subscription and `--until` ends the stream,
 * both by Docker's clock. A line is this container's event only by the Engine API's own fields:
 * `Type` `container`, `Actor.ID` and `Action`.
 */
function watchContainerEvents(
  executable: string,
  id: string,
  createdAt: string,
  lifetimeMs: number,
): ContainerEventWatch {
  const created = Promise.withResolvers<boolean>()
  const outcome = Promise.withResolvers<WatchOutcome>()
  const died = Promise.withResolvers<boolean>()
  const oomReported = Promise.withResolvers<true>()
  const halt = new AbortController()
  // Docker writes its events as UTF-8 JSON lines; other bytes end the watcher.
  const decoder = createExactUtf8Decoder()
  let pending = ""
  let endedResult: DockerCliResult | undefined
  const ended = runDockerCli({
    executable,
    argv: [
      "events",
      "--since",
      createdAt,
      "--until",
      new Date(Date.parse(createdAt) + lifetimeMs).toISOString(),
      "--filter",
      `container=${id}`,
      ...["create", "start", "oom", "die", "destroy"].flatMap((event) => [
        "--filter",
        `event=${event}`,
      ]),
      "--format",
      "{{json .}}",
    ],
    timeoutMs: lifetimeMs,
    outputLimitBytes: PREFLIGHT_OUTPUT_LIMIT,
    signal: halt.signal,
    onStdoutChunk: (chunk) => {
      const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n")
      pending = lines.pop() ?? ""
      for (const line of lines) {
        const action = containerEventAction(line, id)
        if (action === "create") created.resolve(true)
        if (action === "start" || action === "die" || action === "destroy") outcome.resolve(action)
        if (action === "die") died.resolve(true)
        if (action === "oom") oomReported.resolve(true)
      }
    },
  }).then((result) => {
    endedResult = result
    created.resolve(false)
    outcome.resolve("ended")
    died.resolve(false)
  })
  return {
    created: created.promise,
    outcome: outcome.promise,
    died: died.promise,
    oomReported: oomReported.promise,
    ended: () => endedResult,
    close: async () => {
      halt.abort()
      await ended
    },
  }
}

function containerEventAction(line: string, id: string): string | null {
  let event: unknown
  try {
    event = JSON.parse(line)
  } catch {
    return null
  }
  if (!isRecord(event) || event["Type"] !== "container") return null
  const actor = event["Actor"]
  return isRecord(actor) && actor["ID"] === id && typeof event["Action"] === "string"
    ? event["Action"]
    : null
}

/** The promise's value, or undefined once `ms` pass or `signal` aborts first. */
function settles<T>(value: Promise<T>, ms: number, signal?: AbortSignal): Promise<T | undefined> {
  return new Promise((resolve) => {
    const finish = (settled: T | undefined): void => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", abort)
      resolve(settled)
    }
    const abort = (): void => finish(undefined)
    const timer = setTimeout(abort, ms)
    signal?.addEventListener("abort", abort, { once: true })
    if (signal?.aborted) abort()
    void value.then(finish)
  })
}

/** How a v1-v5 run's process ended, as its observation reports it beside the captured streams. */
export function processOutcome(
  cli: DockerCliResult,
  reason: DockerTerminalReason,
  state: DockerContainerState | null,
): ProcessOutcome {
  if (
    reason === "timeout" ||
    reason === "aborted" ||
    reason === "output_limit" ||
    reason === "stdin_error"
  )
    return { kind: reason }
  if (exitReported(reason))
    return {
      kind: "completed",
      exitCode: state?.exitCode ?? (cli.kind === "completed" ? cli.exitCode : 1),
    }
  return {
    kind: "spawn_error",
    code: reason === "start_failed" ? "CONTAINER_START_FAILED" : "DOCKER_TRANSPORT_FAILED",
  }
}

/** The reasons concluded from a process exit in a container state Docker reported. */
function exitReported(reason: DockerTerminalReason): boolean {
  return reason === "completed" || reason === "oom" || reason === "killed_cause_unknown"
}

export function createReceipt(input: {
  request: Pick<DockerProcessRequest, "attempt_id" | "image_repo_digest">
  requestDigest: string
  image: DockerImageIdentity
  containerId: string | null
  reason: DockerTerminalReason
  state: DockerContainerState | null
  /** The streams the receipt vouches for, as the process wrote them; null for none. */
  output: CapturedOutput | null
}): DockerProcessReceipt {
  // Every run whose process exited is concluded from a container state Docker reported, which holds
  // its exit code; one concluded without a state never completed, so it has none.
  if (input.state === null && exitReported(input.reason))
    throw new TypeError("DOCKER_RECEIPT_COMPLETED_WITHOUT_STATE")
  const started = input.state?.startedAt ?? null
  const finished = input.state?.finishedAt ?? null
  const duration =
    started === null || finished === null
      ? null
      : Math.max(0, Date.parse(finished) - Date.parse(started))
  return sealDockerProcessReceipt({
    schema: "goppi.docker_process_receipt.v1",
    evidence_class: "trusted_local_operator_observation",
    attempt_id: input.request.attempt_id,
    request_digest: input.requestDigest,
    image_repo_digest: input.request.image_repo_digest,
    image_id: input.image.imageId,
    platform: input.image.platform,
    architecture: input.image.architecture,
    container_id: input.containerId,
    termination_reason: input.reason,
    exit_code: input.state === null ? null : reportedExitCode(input.state),
    oom_killed: input.state?.oomKilled ?? false,
    output_available: input.output !== null,
    stdout_digest: input.output?.stdout.digest("stdout") ?? null,
    stderr_digest: input.output?.stderr.digest("stderr") ?? null,
    observed_started_at: started,
    observed_finished_at: finished,
    duration_ms: Number.isFinite(duration) ? duration : null,
    ...(finished === null
      ? { duration_unavailable_reason: "docker_finish_time_missing" as const }
      : {}),
  })
}

export async function releaseRecovery(
  store: DockerAttemptStore,
  attemptId: string,
): Promise<boolean> {
  try {
    await store.releaseRecovery(attemptId)
    return true
  } catch {
    // A durable receipt remains authoritative even if lock cleanup needs operator remediation.
    return false
  }
}

/**
 * Releases the recovery lock before an unavailable answer. When the lock cannot be released the
 * answer becomes `STORAGE_FAILED`, except a v5 pod's unconcluded answer: whether its pod may still
 * run outweighs the lock, which its detail then names.
 */
export async function releaseUncommitted<R extends TaskWorldPiUnavailableResult>(
  store: DockerAttemptStore,
  attemptId: string,
  result: R,
): Promise<R | DockerUnavailable> {
  if (await releaseRecovery(store, attemptId)) return result
  return result.code === "STOP_UNCONFIRMED" || result.code === "CONCLUSION_PENDING"
    ? { ...result, detail: "RECOVERY_RELEASE_FAILED" }
    : unavailable("STORAGE_FAILED", true)
}

/** Docker reports a start time, or a running state, once it has started a container. */
export function containerStarted(state: DockerContainerState): boolean {
  return state.startedAt !== null || state.running
}

/**
 * The exit code Docker reported for a container: none while it reports the container running, or
 * for one it never started (it reports 0 there), unless a start error carries its own code.
 */
export function reportedExitCode(state: DockerContainerState): number | null {
  return state.running || (!containerStarted(state) && !state.startError) ? null : state.exitCode
}

/** A time Docker reports, in UTC milliseconds; null for its zero time or for no time. */
export function parseDockerTimestamp(value: unknown): string | null {
  if (
    typeof value !== "string" ||
    value.startsWith("0001-01-01") ||
    !Number.isFinite(Date.parse(value))
  )
    return null
  return new Date(value).toISOString()
}

/** Keeps a stable, path-free cause instead of collapsing every failure into one code. */
export function storageFailure(cause: unknown): DockerUnavailable {
  return unavailable("STORAGE_FAILED", true, storageFailureDetail(cause))
}

/** A thrown failure's own upper-case code or message, or one fixed code; never a path. */
export function storageFailureDetail(cause: unknown): string {
  if (typeof cause === "object" && cause !== null) {
    for (const key of ["code", "message"]) {
      const value = Reflect.get(cause, key)
      if (typeof value === "string" && /^[A-Z][A-Z0-9_]{1,95}$/.test(value)) return value
    }
  }
  return "UNEXPECTED_STORAGE_ERROR"
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
