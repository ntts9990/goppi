import { join } from "node:path"

import {
  captureDockerDaemonSession,
  confirmDockerDaemonSession,
  type DockerCliResult,
  resumeDockerDaemonSession,
  runDockerCli,
  withDockerDaemonSession,
} from "./docker-cli.js"
import {
  createReceipt,
  type DockerContainerState,
  type DockerUnavailable,
  dockerTargetAbsent,
  endAttemptContainer,
  inspectContainer,
  isRecord,
  killOwnedContainer,
  observeAttachedStart,
  PREFLIGHT_OUTPUT_LIMIT,
  recorded,
  releaseRecovery,
  releaseUncommitted,
  removeContainerWithDisposition,
  reportedExitCode,
  storageFailure,
  unavailable,
} from "./docker-container-ops.js"
import {
  type DockerCleanupState,
  type DockerErrorCode,
  type DockerProcessReceipt,
  isSafeDockerAttemptId,
  type TaskWorldPiProcessObservation,
  type TaskWorldPiRecoveryResult,
  type TaskWorldPiUnavailableResult,
  taskWorldBaseInventoryDigest,
} from "./docker-contracts.js"
import { classifyDockerCreateRefusal, type DockerCreateRefusal } from "./docker-create-refusal.js"
import {
  createDockerEngineContainer,
  openDockerEngineConnection,
  startDockerEngineContainer,
} from "./docker-engine-api.js"
import { inspectExactDockerImage } from "./docker-image-identity.js"
import {
  isTaskWorldPiLiveCredential,
  type TaskWorldPiDockerRequestV6,
  type TaskWorldPiLiveExecutionOptions,
  type TaskWorldPiLiveTestPrograms,
  taskWorldPiLiveProgramDigest,
  taskWorldPiLiveRequestGatewaySource,
  taskWorldPiLiveRequestRelaySource,
  validateTaskWorldPiDockerRequestV6,
} from "./docker-pi-live-contracts.js"
import {
  candidateOutputReservation,
  type DockerPiLiveSnapshot,
  type DockerReservationV6,
  sealTaskWorldPiLiveExchangeRecord,
  sealTaskWorldPiLiveLedgerRecord,
  type TaskWorldPiLiveExchangeRecord,
  type TaskWorldPiLiveLedgerOutcome,
  type TaskWorldPiLiveRecordKey,
  taskWorldPiLiveGatewayCreateUnresolved,
  taskWorldPiLiveSocketVolumeRetained,
} from "./docker-pi-live-journal.js"
import { confirmTaskWorldPiBinding } from "./docker-pi-pod-owner.js"
import {
  type DockerAttemptStore,
  dockerRecoveryAuthority,
  PROCESS_HOST,
  PROCESS_PID_NAMESPACE_IDENTITY,
  parseTaskWorldPiExchangeManifest,
} from "./docker-store.js"
import {
  validTaskWorldPiControlsSource,
  validTaskWorldWorkspaceSource,
} from "./docker-workspace-source.js"
import {
  collectTaskWorldWorkspaceVolume,
  createTaskWorldWorkspaceVolume,
  measureTaskWorldWorkspaceVolume,
  removeTaskWorldWorkspaceVolume,
  seedTaskWorldWorkspaceVolume,
  startTaskWorldWorkspaceHolder,
  taskWorldWorkspaceHolderUsable,
} from "./docker-workspace-volume.js"
import {
  sealTaskWorldPiCandidateOutput,
  taskWorldPiStdoutArrivals,
} from "./task-world-pi-candidate-output.js"
import { TASK_WORLD_PI_CONNECT_RELAY_READY } from "./task-world-pi-connect-relay.js"
import { taskWorldPiExchangeCollectorSource } from "./task-world-pi-exchange-collector-v2.js"
import { TASK_WORLD_PI_EXCHANGE_TRANSPORT_MAX_BYTES } from "./task-world-pi-exchange-v2.js"
import {
  TASK_WORLD_PI_GATEWAY_READY,
  type TaskWorldPiCollectorRun,
  taskWorldPiCollectorRun,
  taskWorldPiExchangeCollectorOutcome,
  taskWorldPiLedgerCollectorOutcome,
  taskWorldPiLedgerCollectorSource,
} from "./task-world-pi-gateway-source.js"
import {
  checkTaskWorldPiLiveCandidateInspection,
  checkTaskWorldPiLiveGatewayInspection,
  checkTaskWorldPiLiveNetwork,
  checkTaskWorldPiLiveRelayInspection,
  type TaskWorldPiLiveRole,
  taskWorldPiLiveCandidateCreateArgv,
  taskWorldPiLiveCollectorCreateArgv,
  taskWorldPiLiveGatewayContainerSpec,
  taskWorldPiLiveNetworkCreateArgv,
  taskWorldPiLiveOwned,
  taskWorldPiLiveRelayCreateArgv,
  taskWorldPiLiveSocketVolumeCreateArgv,
  taskWorldPiLiveWorkspaceNames,
} from "./task-world-pi-live-attempt.js"
import {
  taskWorldPiLiveLedgerWithoutErrorAnswers,
  taskWorldPiLiveSlotsWithoutErrorAnswers,
} from "./task-world-pi-live-error-answer.js"
import type { TaskWorldPiPrecreateCheck } from "./task-world-pi-precreate-check.js"

// The v6 live Pi pod owner behind `executeTaskWorldPiLive` and `recoverTaskWorldPiLive`: per attempt
// an internal network and a dedicated egress network, a credential-free CONNECT relay on both, a
// gateway socket volume, a tmpfs workspace volume with its holder, a gateway created through the
// Docker Engine API with the provider key in the create body, and a network-none candidate under the
// dedicated identity. Every step is journaled in the v6 journal (`docker-pi-live-journal.ts`).
//
// Order: reserve v6, networks, relay, socket volume, workspace volume and holder, seed and initial
// statfs, credential resolution, gateway create (Engine API), gateway check, gateway start intent and
// start, precreate recheck, candidate create and check, start intent, one candidate start, terminal;
// then the conclusion: runtime statfs, gateway and relay stops, ledger (46), exchange (47), workspace
// collection into a fresh private directory, receipt, and removal of every owned role. Unlike the
// order the slice plan listed, the gateway and relay stop before the workspace is collected: the
// only route to the provider ends first. A conclusion that fails transiently answers
// `STOP_UNCONFIRMED` or `CONCLUSION_PENDING` after killing what may run; a created gateway, which
// holds the key, then stays until the next same-host recovery removes it (runbook).
//
// The key exists only in the caller's `privateEnvironment` answer, the Engine create body and the
// in-memory scan of the candidate's streams. Recovery runs on the recorded host only, never starts
// a container, collects the workspace only through a holder this process started, and otherwise
// removes the holder and records the workspace lost. It never regenerates a response: the provider
// dimensions are whatever the gateway's ledger says, read under the TR3-F2 contract.

export type TaskWorldPiLivePodContext = Readonly<{
  getStore: () => Promise<DockerAttemptStore>
  executable: string | null
  roots: Readonly<{ projectRoot: string; workspaceRoot?: string }>
  /** @internal The test profile (`TaskWorldPiLiveTestPrograms`); production never sets it. */
  testPrograms?: TaskWorldPiLiveTestPrograms
}>

type Roots = Readonly<{ projectRoot: string; workspaceRoot: string }>
type Programs = Readonly<{
  gateway: string
  relay: string
  source: "request_bound" | "test_profile"
}>
type Concluded = Readonly<{ kind: "concluded"; cleanup: DockerCleanupState }> | DockerUnavailable
type CleanupPhase = "owner" | "recovery"
type Run = Readonly<{
  store: DockerAttemptStore
  executable: string
  reservation: DockerReservationV6
  roots: Roots | undefined
  timeoutMs: number
}>

const RECOVERY_TIMEOUT_MS = 30_000
const COLLECTOR_ATTEMPTS = 3

export async function executeTaskWorldPiLivePod(
  context: TaskWorldPiLivePodContext,
  request: TaskWorldPiDockerRequestV6,
  options: TaskWorldPiLiveExecutionOptions,
): Promise<TaskWorldPiProcessObservation> {
  const validated = validateTaskWorldPiDockerRequestV6(request)
  if (!validated.ok) return unavailable(validated.code, false)
  if (
    typeof options?.confirmBinding !== "function" ||
    typeof options.privateEnvironment !== "function"
  )
    return unavailable("INVALID_REQUEST", false)
  const workspaceRoot = context.roots.workspaceRoot
  if (workspaceRoot === undefined) return unavailable("WORKSPACE_SOURCE_INVALID", false)
  if (options.signal?.aborted) return unavailable("ABORTED", false)
  let store: DockerAttemptStore
  let existing: DockerPiLiveSnapshot | null
  try {
    store = await context.getStore()
    existing = await store.inspectTaskWorldPiLive(validated.request.attempt_id)
  } catch (cause) {
    return profileMismatch(cause) ? unavailable("ATTEMPT_CONFLICT", false) : storageFailure(cause)
  }
  // An existing journal is answered without Docker: never a second gateway or candidate.
  if (existing !== null) return existingAnswer(existing, validated.requestDigest)
  const roots = { projectRoot: context.roots.projectRoot, workspaceRoot }
  const sourceError = await liveSourceError(roots, validated.request)
  if (sourceError !== null) return unavailable(sourceError, false)
  const executable = context.executable
  if (executable === null) return unavailable("DOCKER_UNAVAILABLE", true)
  const timeoutMs = validated.request.limits.docker_cli_timeout_ms
  const signal = options.signal
  const captured = await captureDockerDaemonSession({
    executable,
    timeoutMs,
    ...(signal === undefined ? {} : { signal }),
  })
  if (captured.kind === "unavailable")
    return unavailable(captured.code, captured.code !== "ABORTED")
  return withDockerDaemonSession(captured.session, () =>
    executeReserved(
      store,
      executable,
      validated.request,
      validated.requestDigest,
      roots,
      options,
      programs(context, validated.request),
      captured.session,
    ),
  )
}

function existingAnswer(
  snapshot: DockerPiLiveSnapshot,
  requestDigest: string,
): TaskWorldPiProcessObservation {
  if (snapshot.reservation.request_digest !== requestDigest)
    return unavailable("ATTEMPT_CONFLICT", false)
  if (snapshot.receipt !== null) return recorded(snapshot.receipt, snapshot.cleanup)
  return unavailable("ATTEMPT_IN_PROGRESS", true)
}

function programs(
  context: TaskWorldPiLivePodContext,
  request: TaskWorldPiDockerRequestV6,
): Programs {
  if (context.testPrograms === undefined)
    return {
      gateway: taskWorldPiLiveRequestGatewaySource(request),
      relay: taskWorldPiLiveRequestRelaySource(request),
      source: "request_bound",
    }
  return { ...context.testPrograms(request), source: "test_profile" }
}

async function executeReserved(
  store: DockerAttemptStore,
  executable: string,
  request: TaskWorldPiDockerRequestV6,
  requestDigest: string,
  roots: Roots,
  options: TaskWorldPiLiveExecutionOptions,
  program: Programs,
  session: Parameters<typeof withDockerDaemonSession>[0],
): Promise<TaskWorldPiProcessObservation> {
  const timeoutMs = request.limits.docker_cli_timeout_ms
  const signal = options.signal
  const signalOption = signal === undefined ? {} : { signal }
  const candidateImage = await inspectExactDockerImage({
    executable,
    reference: request.candidate.image_repo_digest,
    timeoutMs,
    ...signalOption,
  })
  if (candidateImage.kind === "unavailable") return candidateImage
  const gatewayImage = await inspectExactDockerImage({
    executable,
    reference: request.gateway.image_repo_digest,
    timeoutMs,
    ...signalOption,
  })
  if (gatewayImage.kind === "unavailable") return gatewayImage
  // A remote, untrusted or unsupported Engine is refused before the reservation.
  const opened = await openDockerEngineConnection({ session, timeoutMs, ...signalOption })
  if (opened.kind !== "ready")
    return opened.kind === "refused"
      ? unavailable("DOCKER_UNAVAILABLE", false, opened.code)
      : unavailable(opened.code === "ABORTED" ? "ABORTED" : "DOCKER_UNAVAILABLE", true, opened.code)
  const engine = opened.connection
  let reserved: Awaited<ReturnType<DockerAttemptStore["reserveTaskWorldPiLive"]>>
  try {
    if (!(await confirmDockerDaemonSession(timeoutMs)))
      return unavailable("DOCKER_UNAVAILABLE", true)
    reserved = await store.reserveTaskWorldPiLive(
      {
        attempt_id: request.attempt_id,
        request_digest: requestDigest,
        project_scope_id: store.projectScopeId,
        request,
        candidate_image: {
          repo_digest: request.candidate.image_repo_digest,
          image_id: candidateImage.identity.imageId,
          platform: candidateImage.identity.platform,
          architecture: candidateImage.identity.architecture,
        },
        gateway_image: {
          repo_digest: request.gateway.image_repo_digest,
          image_id: gatewayImage.identity.imageId,
        },
      },
      session.binding,
      () => confirmDockerDaemonSession(timeoutMs),
    )
  } catch (cause) {
    return storageFailure(cause)
  }
  if (reserved.kind === "foreign") return unavailable("ATTEMPT_CONFLICT", false)
  if (reserved.kind === "existing") return existingAnswer(reserved.snapshot, requestDigest)
  const reservation = reserved.reservation
  const run: Run = { store, executable, reservation, roots, timeoutMs }
  const attemptId = request.attempt_id
  const record = (key: TaskWorldPiLiveRecordKey, value: unknown) =>
    store.persistTaskWorldPiLiveRecord(attemptId, key, value)
  let credential: string | null = null
  let candidateId: string | null = null
  // A refusal before the candidate's start intent still concludes the pod; a conclusion that
  // cannot finish now keeps the refusal as the detail of its retryable failure.
  const refuse = async (code: DockerErrorCode, detail?: string): Promise<DockerUnavailable> => {
    const concluded = await concludeLiveAttempt(run, interruptedReceipt(reservation, candidateId))
    if (concluded.kind === "concluded") return unavailable(code, false, detail)
    return concluded.retryable ? unavailable(concluded.code, true, detail ?? code) : concluded
  }
  const body = async (): Promise<TaskWorldPiProcessObservation> => {
    if ((await liveSourceError(roots, request)) !== null) return refuse("WORKSPACE_SOURCE_INVALID")
    if (!(await store.confirmTaskWorldPiLiveFirstMutation(attemptId, reservation, session.binding)))
      return unavailable("ATTEMPT_IN_PROGRESS", true)
    // Networks: the internal one has no route out; only the relay joins the egress one.
    const networkIds: string[] = []
    for (const kind of ["internal", "egress"] as const) {
      await docker(run, taskWorldPiLiveNetworkCreateArgv(reservation, kind))
      const inspected = await docker(run, [
        "network",
        "inspect",
        kind === "internal" ? reservation.names.internal_network : reservation.names.egress_network,
      ])
      const id =
        inspected.kind === "completed" && inspected.exitCode === 0
          ? checkTaskWorldPiLiveNetwork(reservation, kind, json(inspected))
          : null
      if (id === null) return refuse("DOCKER_UNAVAILABLE", "NETWORK_UNAVAILABLE")
      networkIds.push(id)
    }
    await record("networks", {
      schema: "goppi.task_world_pi_live_networks_created.v1",
      internal_network_id: networkIds[0],
      egress_network_id: networkIds[1],
    })
    // Relay: credential-free, internal network with its alias, then its dedicated egress network.
    const relayCreated = await createOwnedContainer(
      run,
      "relay",
      reservation.names.relay,
      reservation.gateway_image.image_id,
      taskWorldPiLiveRelayCreateArgv(reservation, program.relay),
    )
    if (!("id" in relayCreated))
      return refuse("DOCKER_UNAVAILABLE", `RELAY_CREATE_${relayCreated.refusal}`)
    const relay = relayCreated.id
    const connected = await docker(run, [
      "network",
      "connect",
      reservation.names.egress_network,
      relay,
    ])
    const relayInspection = await inspectFull(run, relay)
    if (
      connected.kind !== "completed" ||
      connected.exitCode !== 0 ||
      !checkTaskWorldPiLiveRelayInspection(reservation, relayInspection, relay, program.relay)
    )
      return refuse("MOUNT_POLICY_MISMATCH", "RELAY_CONFIG_MISMATCH")
    await record("relayCreated", {
      schema: "goppi.task_world_pi_live_relay_created.v1",
      container_id: relay,
      program_source: program.source,
      source_digest: taskWorldPiLiveProgramDigest("relay", program.relay),
    })
    const relayStarted = await docker(run, ["start", relay])
    if (
      relayStarted.kind !== "completed" ||
      relayStarted.exitCode !== 0 ||
      !(await waitForLog(run, relay, TASK_WORLD_PI_CONNECT_RELAY_READY, signal))
    )
      return refuse("GATEWAY_UNAVAILABLE", "RELAY_NOT_READY")
    await record("relayStarted", {
      schema: "goppi.task_world_pi_live_relay_started.v1",
      container_id: relay,
    })
    await docker(run, taskWorldPiLiveSocketVolumeCreateArgv(reservation))
    if ((await inspectVolume(run, reservation.names.socket_volume, "socket")) !== "owned")
      return refuse("RESOURCE_OWNERSHIP_MISMATCH", "SOCKET_VOLUME_UNAVAILABLE")
    await record("socketVolume", { schema: "goppi.task_world_pi_live_socket_volume_created.v1" })
    // Workspace: the tmpfs volume and its holder, seeded from the private attempt copy.
    const names = taskWorldPiLiveWorkspaceNames(reservation)
    const dockerInput = { executable, timeoutMs, ...signalOption }
    const volume = await createTaskWorldWorkspaceVolume({ ...dockerInput, names })
    if (volume.kind !== "created") return refuse(volume.code, "WORKSPACE_VOLUME_UNAVAILABLE")
    const holder = await startTaskWorldWorkspaceHolder({
      ...dockerInput,
      names,
      image: reservation.gateway_image.repo_digest,
    })
    if (holder.kind !== "started") return refuse(holder.code, "WORKSPACE_HOLDER_UNAVAILABLE")
    await record("workspaceCreated", {
      schema: "goppi.task_world_pi_live_workspace_created.v1",
      holder_id: holder.holderId,
    })
    const seeded = await seedTaskWorldWorkspaceVolume({
      ...dockerInput,
      holder: names.holder,
      source: request.workspace.canonical_path,
      files: request.workspace.base_files,
    })
    const seedSchema = "goppi.task_world_pi_live_workspace_seeded.v1"
    if (seeded.kind === "refused") {
      await record("workspaceSeeded", {
        schema: seedSchema,
        status: "refused",
        reason: seeded.reason,
      })
      return refuse(
        seeded.reason === "initial_quota_exceeded" || seeded.reason === "workspace_quota_exceeded"
          ? "INPUT_LIMIT"
          : "WORKSPACE_SOURCE_INVALID",
        seeded.reason.toUpperCase(),
      )
    }
    if (seeded.kind === "unavailable") {
      if (seeded.detail === "WORKSPACE_HOLDER_UNUSABLE")
        await record("execUnfinished", {
          schema: "goppi.task_world_pi_live_workspace_exec_unfinished.v1",
          stage: "seed",
        })
      await record(
        "workspaceSeeded",
        seeded.code === "WORKSPACE_SOURCE_INVALID"
          ? { schema: seedSchema, status: "refused", reason: "source_changed" }
          : { schema: seedSchema, status: "failed", detail: seeded.detail ?? seeded.code },
      )
      return refuse(seeded.code, seeded.detail)
    }
    await record("workspaceSeeded", { schema: seedSchema, status: "seeded", usage: seeded.usage })
    // The credential is resolved only now, and enters only the Engine API create body.
    credential = await resolveCredential(request, options)
    if (credential === null) return refuse("INVALID_REQUEST", "GATEWAY_ENVIRONMENT_INVALID")
    const created = await createDockerEngineContainer(
      engine,
      taskWorldPiLiveGatewayContainerSpec(reservation, program.gateway, {
        [request.gateway.credential_name]: credential,
      }),
      { timeoutMs, ...signalOption },
    )
    if (created.kind !== "created")
      await store.persistTaskWorldPiLiveGatewayReconciliation(
        attemptId,
        "outcomeUnconfirmed" in created && created.outcomeUnconfirmed === true
          ? "create_unconfirmed"
          : "create_rejected",
      )
    let gatewayId: string | null = created.kind === "created" ? created.id : null
    if (gatewayId === null) {
      // The create may have reached the daemon: a keyed container may exist under the name.
      const found = await inspectContainer(executable, reservation.names.gateway, timeoutMs)
      gatewayId =
        found.kind === "available" &&
        ownedState(
          reservation,
          "gateway",
          found.state,
          reservation.names.gateway,
          reservation.gateway_image.image_id,
        )
          ? found.state.id
          : null
    }
    await record("gatewayCreated", {
      schema: "goppi.task_world_pi_live_gateway_created.v1",
      create_outcome: created.kind === "created" ? "created" : "outcome_unconfirmed",
      container_id: gatewayId,
    })
    if (created.kind !== "created" || gatewayId === null)
      return refuse(
        created.kind === "refused" ? "GATEWAY_UNAVAILABLE" : "DOCKER_UNAVAILABLE",
        created.kind === "created"
          ? "GATEWAY_CREATE_UNCONFIRMED"
          : created.kind === "name_conflict"
            ? "GATEWAY_NAME_CONFLICT"
            : created.code,
      )
    if (
      !checkTaskWorldPiLiveGatewayInspection(
        reservation,
        await inspectFull(run, gatewayId),
        gatewayId,
        program.gateway,
        credential,
      )
    )
      return refuse("MOUNT_POLICY_MISMATCH", "GATEWAY_CONFIG_MISMATCH")
    await record("gatewayChecked", {
      schema: "goppi.task_world_pi_live_gateway_checked.v1",
      container_id: gatewayId,
      program_source: program.source,
      source_digest: taskWorldPiLiveProgramDigest("gateway", program.gateway),
    })
    await record("gatewayStartIntent", {
      schema: "goppi.task_world_pi_live_gateway_start_intended.v1",
      owner_instance_id: store.owner.instance_id,
    })
    // The only gateway start: after the checked configuration and its intent are durable.
    const gatewayStarted = await startDockerEngineContainer(engine, gatewayId, {
      timeoutMs,
      ...signalOption,
    })
    if (
      gatewayStarted.kind !== "started" ||
      !(await waitForLog(run, gatewayId, TASK_WORLD_PI_GATEWAY_READY, signal))
    )
      return refuse(signal?.aborted ? "ABORTED" : "GATEWAY_UNAVAILABLE", "GATEWAY_NOT_READY")
    const precreate = await precreateCheck(roots, request, options, timeoutMs)
    await record("precreate", precreate)
    if (precreate.status !== "matches_request")
      return refuse(
        precreate.status === "binding_unconfirmed"
          ? precreate.binding_check === "caller_aborted"
            ? "ABORTED"
            : "INPUT_BINDING_MISMATCH"
          : precreate.status === "controls_changed"
            ? "CONTROLS_SOURCE_INVALID"
            : "WORKSPACE_SOURCE_INVALID",
      )
    if (signal?.aborted) return refuse("ABORTED")
    const createdCandidate = await createOwnedContainer(
      run,
      "candidate",
      reservation.names.candidate,
      reservation.candidate_image.image_id,
      taskWorldPiLiveCandidateCreateArgv(reservation),
    )
    if (!("id" in createdCandidate))
      return refuse("DOCKER_UNAVAILABLE", `CANDIDATE_CREATE_${createdCandidate.refusal}`)
    await record("candidate", {
      schema: "goppi.docker_container_created.v1",
      container_id: createdCandidate.id,
      container_name: reservation.names.candidate,
      image_id: reservation.candidate_image.image_id,
    })
    candidateId = createdCandidate.id
    const mountCheck = checkTaskWorldPiLiveCandidateInspection(
      reservation,
      await inspectFull(run, candidateId),
      candidateId,
    )
    if (mountCheck === null) return refuse("MOUNT_POLICY_MISMATCH", "CANDIDATE_CONFIG_MISMATCH")
    await record("mountChecked", mountCheck)
    if ((await liveSourceError(roots, request)) !== null) return refuse("CONTROLS_SOURCE_INVALID")
    await record("startIntent", {
      schema: "goppi.docker_start_intended.v1",
      owner_instance_id: store.owner.instance_id,
    })
    // The only candidate start; any later call reads this journal instead of reaching Docker.
    const arrivals = taskWorldPiStdoutArrivals()
    const started = await runDockerCli({
      executable,
      argv: ["start", "--attach", "--interactive", candidateId],
      timeoutMs: request.limits.workload_timeout_ms,
      outputLimitBytes: request.limits.candidate.output_bytes,
      stdin: request.stdin.content,
      ...signalOption,
      onStdoutChunk: (chunk, observedAtUnixNano) =>
        arrivals.record(chunk.byteLength, observedAtUnixNano),
    })
    const terminal = await observeAttachedStart(executable, candidateId, started, timeoutMs)
    if (terminal.kind === "unconfirmed")
      return unavailable("DOCKER_UNAVAILABLE", true, "CANDIDATE_END_UNCONFIRMED")
    const receipt = createReceipt({
      request: {
        attempt_id: attemptId,
        image_repo_digest: reservation.candidate_image.repo_digest,
      },
      requestDigest,
      image: {
        imageId: reservation.candidate_image.image_id,
        platform: reservation.candidate_image.platform,
        architecture: reservation.candidate_image.architecture,
      },
      containerId: candidateId,
      reason: terminal.reason,
      state: terminal.state,
      output: terminal.output,
    })
    // The streams are scanned for the key in memory and journaled before the receipt.
    const candidateOutput =
      terminal.output === null
        ? null
        : sealTaskWorldPiCandidateOutput(candidateOutputReservation(reservation), {
            containerId: candidateId,
            output: terminal.output,
            index: arrivals.index(),
            credentials: [credential],
          })
    if (candidateOutput !== null)
      await store.persistTaskWorldPiLiveCandidateOutput(attemptId, candidateOutput)
    const concluded = await concludeLiveAttempt(run, receipt)
    if (concluded.kind === "unavailable") return concluded
    return {
      kind: "observed",
      process: terminal.process,
      ...(terminal.output === null
        ? { output_state: "unavailable" as const, output: null }
        : candidateOutput?.withheld === "credential_detected"
          ? { output_state: "credential_withheld" as const, output: null }
          : candidateOutput?.withheld === "scan_failed"
            ? { output_state: "scan_failed" as const, output: null }
            : { output_state: "available" as const, output: terminal.output }),
      receipt,
      cleanup: concluded.cleanup,
    }
  }
  const outcome = await body().catch((cause: unknown) => storageFailure(cause))
  credential = null
  if (outcome.kind !== "unavailable") return outcome
  // The owner's one boundary: what it could not conclude is answered from the journal.
  return unconcluded(run, outcome)
}

/**
 * Recovery never starts a container: on the recorded host, once no process holds the owner PID and
 * under the recovery lock, it ends the candidate, stops the gateway and relay, journals, collects
 * what this process may collect and removes every owned role.
 */
export async function recoverTaskWorldPiLivePod(
  context: TaskWorldPiLivePodContext,
  attemptId: string,
): Promise<TaskWorldPiRecoveryResult> {
  if (!isSafeDockerAttemptId(attemptId)) return unavailable("INVALID_REQUEST", false)
  let store: DockerAttemptStore
  let snapshot: DockerPiLiveSnapshot | null
  try {
    store = await context.getStore()
    snapshot = await store.inspectTaskWorldPiLive(attemptId)
  } catch (cause) {
    return profileMismatch(cause) ? unavailable("INVALID_REQUEST", false) : storageFailure(cause)
  }
  if (snapshot === null) return unavailable("INVALID_REQUEST", false)
  if (snapshot.receipt !== null && snapshot.cleanup !== "pending")
    return recorded(snapshot.receipt, snapshot.cleanup)
  const authority = dockerRecoveryAuthority(
    snapshot.reservation.owner,
    true,
    PROCESS_HOST,
    snapshot.ownerPidNamespaceIdentity,
    snapshot.ownerScopeVerified === true,
  )
  if (authority.kind !== "authorized")
    return snapshot.receipt !== null
      ? recorded(snapshot.receipt, snapshot.cleanup)
      : authority.reason === "other_host"
        ? unavailable("FOREIGN_OWNER", false)
        : unavailable("OWNER_ALIVE", true)
  const executable = context.executable
  if (executable === null)
    return unavailable("DOCKER_UNAVAILABLE", true, "DOCKER_EXECUTABLE_UNAVAILABLE")
  let lock: "reserved" | "existing"
  try {
    lock = await store.reserveRecovery(attemptId)
  } catch (cause) {
    return storageFailure(cause)
  }
  if (lock === "existing")
    return snapshot.receipt === null
      ? unavailable("RECOVERY_IN_PROGRESS", true)
      : recorded(snapshot.receipt, snapshot.cleanup)
  const roots =
    context.roots.workspaceRoot === undefined
      ? undefined
      : { projectRoot: context.roots.projectRoot, workspaceRoot: context.roots.workspaceRoot }
  const expected = snapshot
  const session = resumeDockerDaemonSession(executable, expected.daemonBinding)
  const result = await withDockerDaemonSession(session, () =>
    recoverLocked(store, executable, expected, roots),
  ).catch((cause: unknown) => storageFailure(cause))
  if (result.kind !== "unavailable") {
    await releaseRecovery(store, attemptId)
    return result
  }
  if (result.code === "OWNER_ALIVE") {
    const current = await store.inspectTaskWorldPiLive(attemptId).catch(() => null)
    if (
      current === null ||
      current.ownerScopeVerified !== true ||
      (process.platform === "linux" &&
        (PROCESS_PID_NAMESPACE_IDENTITY === null ||
          current.ownerPidNamespaceIdentity !== PROCESS_PID_NAMESPACE_IDENTITY))
    )
      return result
  }
  return releaseUncommitted(store, attemptId, result)
}

async function recoverLocked(
  store: DockerAttemptStore,
  executable: string,
  expected: DockerPiLiveSnapshot,
  roots: Roots | undefined,
): Promise<TaskWorldPiRecoveryResult> {
  const attemptId = expected.reservation.attempt_id
  const current = await store.inspectTaskWorldPiLive(attemptId)
  if (current === null || current.reservationEnvelopeDigest !== expected.reservationEnvelopeDigest)
    return unavailable("STORAGE_FAILED", true)
  const authority = dockerRecoveryAuthority(
    current.reservation.owner,
    true,
    PROCESS_HOST,
    current.ownerPidNamespaceIdentity,
    current.ownerScopeVerified === true,
  )
  if (authority.kind !== "authorized")
    return authority.reason === "other_host"
      ? unavailable("FOREIGN_OWNER", false)
      : unavailable("OWNER_ALIVE", true)
  if (!(await confirmDockerDaemonSession(RECOVERY_TIMEOUT_MS)))
    return unavailable("DOCKER_UNAVAILABLE", true, "DOCKER_DAEMON_BINDING_MISMATCH")
  const reservation = current.reservation
  const run: Run = { store, executable, reservation, roots, timeoutMs: RECOVERY_TIMEOUT_MS }
  let receipt = current.journal.terminal
  if (receipt === null) {
    const journaled = current.journal.candidate?.container_id ?? null
    const found = await inspectContainer(
      executable,
      journaled ?? reservation.names.candidate,
      RECOVERY_TIMEOUT_MS,
    )
    if (found.kind === "unavailable")
      return unavailable("DOCKER_UNAVAILABLE", true, "CANDIDATE_INSPECT_UNAVAILABLE")
    let state: DockerContainerState | null = null
    let containerId = journaled
    if (
      found.kind === "available" &&
      ownedState(
        reservation,
        "candidate",
        found.state,
        reservation.names.candidate,
        reservation.candidate_image.image_id,
      )
    ) {
      // An unjournaled candidate exists only after a matching precreate; it is journaled first.
      if (journaled === null) {
        await store.persistTaskWorldPiLiveRecord(attemptId, "candidate", {
          schema: "goppi.docker_container_created.v1",
          container_id: found.state.id,
          container_name: reservation.names.candidate,
          image_id: reservation.candidate_image.image_id,
        })
        containerId = found.state.id
      }
      const end = await endAttemptContainer({
        executable,
        id: found.state.id,
        timeoutMs: RECOVERY_TIMEOUT_MS,
        startRequested: current.journal.startIntent !== null,
        observed: { kind: "available", state: found.state },
      })
      if (end.kind === "unconfirmed")
        return unavailable("DOCKER_UNAVAILABLE", true, "CANDIDATE_END_UNCONFIRMED")
      state = end.state
    }
    receipt = createReceipt({
      request: {
        attempt_id: attemptId,
        image_repo_digest: reservation.candidate_image.repo_digest,
      },
      requestDigest: reservation.request_digest,
      image: {
        imageId: reservation.candidate_image.image_id,
        platform: reservation.candidate_image.platform,
        architecture: reservation.candidate_image.architecture,
      },
      containerId,
      reason:
        current.journal.startIntent !== null
          ? "outcome_unknown_after_start"
          : "interrupted_before_start",
      state: containerId === null ? null : state,
      output: null,
    })
  }
  const concluded = await concludeLiveAttempt(run, receipt, "recovery")
  if (concluded.kind === "unavailable") return concluded
  const settled = await store.inspectTaskWorldPiLive(attemptId)
  if (settled?.receipt == null) return unavailable("STORAGE_FAILED", true)
  return {
    kind: "recovered",
    receipt: settled.receipt,
    output_available: false,
    cleanup: concluded.cleanup,
  }
}

/**
 * Shared by the owner, its refusals and recovery: terminal (30), runtime statfs (33), gateway (45)
 * and relay (44) stops, ledger (46), exchange (47), workspace collection (35), receipt, then the
 * removal of every role. Each step is skipped once journaled, so a later recovery resumes it.
 */
async function concludeLiveAttempt(
  run: Run,
  receipt: DockerProcessReceipt,
  phase: CleanupPhase = "owner",
): Promise<Concluded> {
  const { store, reservation, timeoutMs } = run
  const attemptId = reservation.attempt_id
  const record = (key: TaskWorldPiLiveRecordKey, value: unknown) =>
    store.persistTaskWorldPiLiveRecord(attemptId, key, value)
  try {
    if (!(await confirmDockerDaemonSession(timeoutMs)))
      return unavailable("DOCKER_UNAVAILABLE", true, "TERMINAL_ENGINE_RECHECK_UNAVAILABLE")
    let snapshot = await inspectLive(store, attemptId)
    if (snapshot.journal.terminal === null) await record("terminal", receipt)
    snapshot = await inspectLive(store, attemptId)
    const names = taskWorldPiLiveWorkspaceNames(reservation)
    const dockerInput = { executable: run.executable, timeoutMs }
    const usable = taskWorldWorkspaceHolderUsable(names.holder)
    const seeded = snapshot.journal.workspaceSeeded?.status === "seeded"
    if (seeded && snapshot.journal.measured === null) {
      const measureSchema = "goppi.task_world_pi_live_workspace_measured.v1"
      if (!usable)
        await record("measured", {
          schema: measureSchema,
          quota: "unavailable",
          cause: "holder_unusable",
        })
      else {
        const judged = await measureTaskWorldWorkspaceVolume({
          ...dockerInput,
          holder: names.holder,
          stage: "runtime",
        })
        if (!taskWorldWorkspaceHolderUsable(names.holder))
          await record("execUnfinished", {
            schema: "goppi.task_world_pi_live_workspace_exec_unfinished.v1",
            stage: "measure_runtime",
          })
        await record(
          "measured",
          judged.kind === "unavailable"
            ? {
                schema: measureSchema,
                quota: "unavailable",
                cause: taskWorldWorkspaceHolderUsable(names.holder)
                  ? judged.cause
                  : "holder_unusable",
              }
            : judged.kind === "within_limit"
              ? { schema: measureSchema, quota: "within_limit", usage: judged.usage }
              : {
                  schema: measureSchema,
                  quota: "workspace_quota_exceeded",
                  usage: judged.usage,
                  exceeded: judged.exceeded,
                },
        )
      }
    }
    const stopped = await stopRole(run, "gateway")
    if (stopped !== null) return stopped
    const relay = await stopRole(run, "relay")
    if (relay !== null) return relay
    const ledger = await collectLedger(run)
    if (ledger !== null) return ledger
    const exchange = await collectExchange(run)
    if (exchange !== null) return exchange
    const workspace = await collectWorkspace(run)
    if (workspace !== null) return workspace
    if (!(await confirmDockerDaemonSession(timeoutMs)))
      return unavailable("DOCKER_UNAVAILABLE", true, "RECEIPT_ENGINE_RECHECK_UNAVAILABLE")
    snapshot = await inspectLive(store, attemptId)
    if (snapshot.receipt === null && snapshot.journal.terminal !== null)
      await store.persistTaskWorldPiLiveReceipt(attemptId, snapshot.journal.terminal)
  } catch (cause) {
    return storageFailure(cause)
  }
  return cleanupLiveAttempt(run, phase)
}

/** `45` or `44` follows only an observed end of the role's container, or its absence. */
async function stopRole(run: Run, role: "gateway" | "relay"): Promise<DockerUnavailable | null> {
  const { store, executable, reservation, timeoutMs } = run
  const attemptId = reservation.attempt_id
  const snapshot = await inspectLive(store, attemptId)
  const journal = snapshot.journal
  if ((role === "gateway" ? journal.gatewayTerminal : journal.relayTerminal) !== null) return null
  const name = role === "gateway" ? reservation.names.gateway : reservation.names.relay
  const journaled =
    role === "gateway"
      ? (journal.gatewayCreated?.container_id ?? null)
      : (journal.relayCreated?.container_id ?? null)
  const found = await inspectContainer(executable, journaled ?? name, timeoutMs)
  if (found.kind === "unavailable")
    return unavailable("DOCKER_UNAVAILABLE", true, `${role.toUpperCase()}_INSPECT_UNAVAILABLE`)
  let state: "killed" | "exited_before_kill" | "never_started" | "missing" = "missing"
  let observed: DockerContainerState | null = null
  let id: string | null = null
  if (found.kind === "available") {
    if (!ownedState(reservation, role, found.state, name, reservation.gateway_image.image_id))
      return unavailable("RESOURCE_OWNERSHIP_MISMATCH", false, `${role.toUpperCase()}_NOT_OWNED`)
    id = found.state.id
    const startRequested = role === "gateway" ? journal.gatewayStartIntent !== null : true
    const end = await endAttemptContainer({
      executable,
      id,
      timeoutMs,
      startRequested,
      observed: found,
    })
    if (end.kind === "unconfirmed")
      return unavailable("DOCKER_UNAVAILABLE", true, `${role.toUpperCase()}_END_UNCONFIRMED`)
    observed = end.state
    if (observed === null || observed.startedAt === null) state = "never_started"
    else if (role === "gateway" && journal.gatewayStartIntent === null)
      return unavailable("RESOURCE_OWNERSHIP_MISMATCH", false, "GATEWAY_STARTED_WITHOUT_INTENT")
    else state = end.killedRunning ? "killed" : "exited_before_kill"
  }
  if (!(await confirmDockerDaemonSession(timeoutMs)))
    return unavailable(
      "DOCKER_UNAVAILABLE",
      true,
      `${role.toUpperCase()}_ENGINE_RECHECK_UNAVAILABLE`,
    )
  const ran = state === "killed" || state === "exited_before_kill"
  await store.persistTaskWorldPiLiveRecord(
    attemptId,
    role === "gateway" ? "gatewayTerminal" : "relayTerminal",
    role === "gateway"
      ? {
          schema: "goppi.task_world_pi_live_gateway_terminal.v1",
          container_id: id,
          state,
          exit_code: ran && observed !== null ? reportedExitCode(observed) : null,
          oom_killed: ran && observed !== null ? observed.oomKilled : false,
        }
      : { schema: "goppi.task_world_pi_live_relay_terminal.v1", container_id: id, state },
  )
  return null
}

async function collectLedger(run: Run): Promise<DockerUnavailable | null> {
  const { store, reservation } = run
  const snapshot = await inspectLive(store, reservation.attempt_id)
  if (snapshot.journal.ledger !== null) return null
  let outcome: TaskWorldPiLiveLedgerOutcome | null =
    snapshot.journal.gatewayStartIntent === null
      ? { status: "absent", reason: "gateway_not_started" }
      : null
  let transient = "LEDGER_COLLECTOR_UNAVAILABLE"
  // Bounded retries absorb a momentary daemon failure; only a deterministic outcome is sealed.
  for (let index = 0; outcome === null && index < COLLECTOR_ATTEMPTS; index += 1) {
    const volume = await inspectVolume(run, reservation.names.socket_volume, "socket")
    if (volume === "foreign") return unavailable("RESOURCE_OWNERSHIP_MISMATCH", false)
    if (volume === "missing") outcome = { status: "unavailable", reason: "volume_missing" }
    if (volume !== "owned") continue
    const limit = reservation.request.limits.gateway.output_bytes
    const ran = await runCollector(
      run,
      taskWorldPiLedgerCollectorSource(limit),
      Math.ceil(limit / 3) * 4 + 1_024,
    )
    if (ran === null) continue
    const judged = taskWorldPiLedgerCollectorOutcome(ran, limit)
    if (judged.kind === "transient") transient = judged.detail
    // The gateway creates its ledger before it listens: absent from the owned volume, nothing
    // could have been forwarded.
    else if (judged.kind === "absent") outcome = { status: "absent", reason: "ledger_missing" }
    else if (judged.kind === "unavailable")
      outcome = { status: "unavailable", reason: judged.reason }
    else
      outcome = {
        status: "collected",
        text: taskWorldPiLiveLedgerWithoutErrorAnswers(judged.text),
      }
  }
  if (outcome === null) return unavailable("DOCKER_UNAVAILABLE", true, transient)
  if (!(await confirmDockerDaemonSession(run.timeoutMs)))
    return unavailable("DOCKER_UNAVAILABLE", true, "LEDGER_ENGINE_RECHECK_UNAVAILABLE")
  await store.persistTaskWorldPiLiveRecord(
    reservation.attempt_id,
    "ledger",
    sealTaskWorldPiLiveLedgerRecord(reservation, outcome),
  )
  return null
}

async function collectExchange(run: Run): Promise<DockerUnavailable | null> {
  const { store, reservation } = run
  const snapshot = await inspectLive(store, reservation.attempt_id)
  const ledger = snapshot.journal.ledger
  if (snapshot.journal.exchange !== null || ledger === null) return null
  let record: TaskWorldPiLiveExchangeRecord | null =
    ledger.status === "absent" && ledger.reason === "gateway_not_started"
      ? sealTaskWorldPiLiveExchangeRecord(reservation, ledger, {
          status: "collected",
          slots: new Map(),
        })
      : ledger.status === "unavailable"
        ? sealTaskWorldPiLiveExchangeRecord(reservation, ledger, {
            status: "unavailable",
            reason: "ledger_unavailable",
          })
        : null
  let transient = "EXCHANGE_COLLECTOR_UNAVAILABLE"
  for (let index = 0; record === null && index < COLLECTOR_ATTEMPTS; index += 1) {
    const ran = await runCollector(
      run,
      taskWorldPiExchangeCollectorSource(),
      TASK_WORLD_PI_EXCHANGE_TRANSPORT_MAX_BYTES,
    )
    if (ran === null) continue
    const judged = taskWorldPiExchangeCollectorOutcome(ran)
    if (judged.kind === "transient") {
      transient = judged.detail
      continue
    }
    if (judged.kind === "unavailable") {
      record = sealTaskWorldPiLiveExchangeRecord(reservation, ledger, {
        status: "unavailable",
        reason: judged.reason,
      })
      continue
    }
    try {
      record = sealTaskWorldPiLiveExchangeRecord(reservation, ledger, {
        status: "collected",
        slots: taskWorldPiLiveSlotsWithoutErrorAnswers(
          reservation,
          ledger,
          parseTaskWorldPiExchangeManifest(judged.text),
        ),
      })
    } catch (cause) {
      // Slots the ledger does not vouch for (or a malformed manifest) are kept for the operator.
      if (!(cause instanceof TypeError)) throw cause
      record = sealTaskWorldPiLiveExchangeRecord(reservation, ledger, {
        status: "unavailable",
        reason: "collector_rejected",
      })
    }
  }
  if (record === null) return unavailable("DOCKER_UNAVAILABLE", true, transient)
  await store.persistTaskWorldPiLiveRecord(reservation.attempt_id, "exchange", record)
  return null
}

/**
 * Collects the stopped candidate's workspace into `<workspaceRoot>/<attempt>/collected`, a fresh
 * owner-only directory, only through a holder this process started and still may use. Otherwise
 * the workspace is recorded lost; the holder and volume are removed in cleanup either way.
 */
async function collectWorkspace(run: Run): Promise<DockerUnavailable | null> {
  const { store, reservation, executable, timeoutMs } = run
  const attemptId = reservation.attempt_id
  const snapshot = await inspectLive(store, attemptId)
  if (snapshot.journal.workspaceCreated === null || snapshot.journal.collected !== null) return null
  const schema = "goppi.task_world_pi_live_workspace_collected.v1"
  const record = (value: unknown) =>
    store.persistTaskWorldPiLiveRecord(attemptId, "collected", value)
  const holder = reservation.names.holder
  if (snapshot.journal.workspaceSeeded?.status !== "seeded") {
    await record({ schema, status: "lost", reason: "workspace_not_seeded" })
    return null
  }
  if (!taskWorldWorkspaceHolderUsable(holder) || run.roots === undefined) {
    await record({ schema, status: "lost", reason: "holder_not_usable_in_this_process" })
    return null
  }
  const destination = join(run.roots.workspaceRoot, attemptId, "collected")
  const collected = await collectTaskWorldWorkspaceVolume({
    executable,
    timeoutMs,
    holder,
    destination,
  })
  if (!taskWorldWorkspaceHolderUsable(holder))
    await store.persistTaskWorldPiLiveRecord(attemptId, "execUnfinished", {
      schema: "goppi.task_world_pi_live_workspace_exec_unfinished.v1",
      stage: "collect",
    })
  if (collected.kind === "collected")
    await record({
      schema,
      status: "accepted",
      destination_leaf: `${attemptId}/collected`,
      files_digest: taskWorldBaseInventoryDigest(collected.files),
      file_count: collected.files.length,
      directory_count: collected.directories.length,
      bytes: collected.bytes,
    })
  else if (collected.kind === "refused")
    await record({
      schema,
      status: "refused",
      refusals: collected.refusals.slice(0, 100).map((refusal) => ({
        code: refusal.code,
        path: refusal.path === null ? null : refusal.path.slice(0, 4_096),
      })),
    })
  else if (collected.retryable)
    return unavailable(collected.code, true, "WORKSPACE_COLLECT_UNAVAILABLE")
  else
    await record({
      schema,
      status: "transport_failure",
      detail: collected.detail ?? collected.code,
    })
  return null
}

/** Removes every owned role once the receipt is durable; each removal is journaled once. */
async function cleanupLiveAttempt(run: Run, phase: CleanupPhase): Promise<Concluded> {
  const { store, reservation, executable, timeoutMs } = run
  const attemptId = reservation.attempt_id
  const record = (key: TaskWorldPiLiveRecordKey, value: unknown) =>
    store.persistTaskWorldPiLiveRecord(attemptId, key, value)
  let gatewayFailure: DockerUnavailable | null = null
  try {
    const snapshot = await inspectLive(store, attemptId)
    let { journal } = snapshot
    const image = reservation.gateway_image.image_id
    if (journal.candidateCleaned === null) {
      const removed = await removeOwnedContainer(
        run,
        "candidate",
        journal.candidate?.container_id ?? reservation.names.candidate,
        reservation.candidate_image.image_id,
      )
      if (removed !== "pending")
        await record("candidateCleaned", {
          schema: "goppi.docker_container_cleaned.v1",
          container_id: journal.candidate?.container_id ?? null,
        })
    }
    for (const role of ["gateway", "relay"] as const) {
      const key = role === "gateway" ? "gatewayCleaned" : "relayCleaned"
      if (journal[key] !== null) continue
      const created = role === "gateway" ? journal.gatewayCreated : journal.relayCreated
      const removed =
        role === "gateway" &&
        (phase === "recovery" || journal.gatewayCreated !== null) &&
        taskWorldPiLiveGatewayCreateUnresolved(snapshot)
          ? await reconcileUnconfirmedGateway(run, phase)
          : await removeOwnedContainer(
              run,
              role,
              created?.container_id ??
                (role === "gateway"
                  ? (journal.gatewayTerminal?.container_id ?? reservation.names.gateway)
                  : reservation.names.relay),
              image,
            )
      if (typeof removed !== "string") {
        gatewayFailure = removed
        continue
      }
      if (removed !== "pending")
        await record(key, {
          schema: `goppi.task_world_pi_live_${role}_cleaned.v1`,
          disposition: created === null && removed === "already_missing" ? "not_created" : removed,
        })
    }
    await removeOwnedContainer(run, "collector", reservation.names.collector, image)
    journal = (await inspectLive(store, attemptId)).journal
    if (journal.workspaceRemoved === null) {
      const holder = await inspectContainer(executable, reservation.names.holder, timeoutMs)
      const volume = await inspectVolume(run, reservation.names.workspace_volume, "workspace")
      const holderOwned =
        holder.kind === "missing" ||
        (holder.kind === "available" &&
          taskWorldPiLiveOwned(reservation, "workspace", holder.state.labels))
      if (
        holder.kind !== "unavailable" &&
        holderOwned &&
        (volume === "owned" || volume === "missing")
      ) {
        const removed =
          holder.kind === "missing" && volume === "missing"
            ? ({ kind: "removed" } as const)
            : await removeTaskWorldWorkspaceVolume({
                executable,
                timeoutMs,
                names: taskWorldPiLiveWorkspaceNames(reservation),
              })
        if (removed.kind === "removed")
          await record("workspaceRemoved", {
            schema: "goppi.task_world_pi_live_workspace_removed.v1",
            state:
              journal.workspaceCreated === null && holder.kind === "missing" && volume === "missing"
                ? "not_created"
                : "removed",
          })
      }
    }
    journal = (await inspectLive(store, attemptId)).journal
    if (
      journal.socketVolumeRemoved === null &&
      journal.candidateCleaned !== null &&
      journal.gatewayCleaned !== null
    ) {
      // The socket volume holds the ledger and slots; it is kept when they could not be captured.
      const retain = taskWorldPiLiveSocketVolumeRetained(journal)
      const volume = await inspectVolume(run, reservation.names.socket_volume, "socket")
      let state: "removed" | "missing" | "not_created" | "retained_for_operator" | null = null
      if (retain && volume === "owned") state = "retained_for_operator"
      else if (volume === "missing")
        state = journal.socketVolume === null ? "not_created" : "missing"
      else if (volume === "owned") {
        const removed = await docker(run, ["volume", "rm", reservation.names.socket_volume])
        state =
          (removed.kind === "completed" && removed.exitCode === 0) ||
          dockerTargetAbsent(removed, "volume")
            ? "removed"
            : null
      }
      if (state !== null)
        await record("socketVolumeRemoved", {
          schema: "goppi.task_world_pi_live_socket_volume_removed.v1",
          state,
        })
    }
    journal = (await inspectLive(store, attemptId)).journal
    if (
      journal.networksRemoved === null &&
      journal.gatewayCleaned !== null &&
      journal.relayCleaned !== null
    ) {
      let removedAll = true
      let existed = false
      for (const name of [reservation.names.internal_network, reservation.names.egress_network]) {
        const inspected = await docker(run, ["network", "inspect", name])
        if (
          inspected.kind === "completed" &&
          inspected.exitCode !== 0 &&
          /no such network|not found/iu.test(inspected.stderr.exactText() ?? "")
        )
          continue
        const value =
          inspected.kind === "completed" && inspected.exitCode === 0 ? json(inspected) : null
        const entry = Array.isArray(value) ? value[0] : null
        if (!isRecord(entry) || !taskWorldPiLiveOwned(reservation, "network", entry["Labels"])) {
          removedAll = false
          continue
        }
        existed = true
        const removed = await docker(run, ["network", "rm", name])
        if (removed.kind !== "completed" || removed.exitCode !== 0) removedAll = false
      }
      if (removedAll)
        await record("networksRemoved", {
          schema: "goppi.task_world_pi_live_networks_removed.v1",
          state: existed || journal.networks !== null ? "removed" : "not_created",
        })
    }
    return (
      gatewayFailure ?? {
        kind: "concluded",
        cleanup: (await inspectLive(store, attemptId)).cleanup,
      }
    )
  } catch {
    return gatewayFailure ?? { kind: "concluded", cleanup: "pending" }
  }
}

/** An unconfirmed create and a not-found lookup can both be true while Docker processes it. */
async function reconcileUnconfirmedGateway(
  run: Run,
  phase: CleanupPhase,
): Promise<"removed_now" | "already_missing" | DockerUnavailable> {
  const { executable, reservation, store, timeoutMs } = run
  const name = reservation.names.gateway
  const found = await inspectContainer(executable, name, timeoutMs)
  if (found.kind === "unavailable")
    return unavailable("DOCKER_UNAVAILABLE", true, "GATEWAY_INSPECT_UNAVAILABLE")
  if (found.kind === "missing") {
    if (phase === "recovery") {
      try {
        await store.persistTaskWorldPiLiveGatewayReconciliation(
          reservation.attempt_id,
          "recovery_missing",
        )
      } catch (cause) {
        return storageFailure(cause)
      }
    }
    return unavailable("DOCKER_UNAVAILABLE", true, "GATEWAY_CREATE_CLEANUP_UNCONFIRMED")
  }
  if (!ownedState(reservation, "gateway", found.state, name, reservation.gateway_image.image_id))
    return unavailable("RESOURCE_OWNERSHIP_MISMATCH", false, "GATEWAY_NOT_OWNED")
  const removed = await removeContainerWithDisposition(executable, found.state.id, timeoutMs)
  return removed === "unavailable"
    ? unavailable("DOCKER_UNAVAILABLE", true, "GATEWAY_REMOVAL_UNCONFIRMED")
    : removed
}

/**
 * The answer of an attempt the owner could not conclude. While the gateway or candidate may still
 * run (a start intent without both stops journaled), it kills both by their owned names and answers
 * `STOP_UNCONFIRMED`; a recovery concludes it. Contact uncertainty stays in the gateway's ledger.
 */
async function unconcluded(
  run: Run,
  failure: DockerUnavailable | TaskWorldPiUnavailableResult,
): Promise<TaskWorldPiUnavailableResult> {
  const snapshot = await run.store
    .inspectTaskWorldPiLive(run.reservation.attempt_id)
    .catch(() => null)
  const journal = snapshot?.journal
  const started =
    journal === undefined || journal.gatewayStartIntent !== null || journal.startIntent !== null
  const stopped =
    journal !== undefined && journal.terminal !== null && journal.gatewayTerminal !== null
  if (started && !stopped) {
    for (const role of ["candidate", "gateway"] as const) {
      const name =
        role === "candidate" ? run.reservation.names.candidate : run.reservation.names.gateway
      const found = await inspectContainer(run.executable, name, run.timeoutMs)
      if (
        found.kind === "available" &&
        taskWorldPiLiveOwned(run.reservation, role, found.state.labels) &&
        found.state.running
      )
        await killOwnedContainer(run.executable, found.state.id, run.timeoutMs)
    }
    return {
      kind: "unavailable",
      code: "STOP_UNCONFIRMED",
      retryable: true,
      detail: failure.detail ?? failure.code,
    }
  }
  if (!failure.retryable) return failure
  return journal?.terminal != null
    ? {
        kind: "unavailable",
        code: "CONCLUSION_PENDING",
        retryable: true,
        detail: failure.detail ?? failure.code,
      }
    : failure
}

async function precreateCheck(
  roots: Roots,
  request: TaskWorldPiDockerRequestV6,
  options: TaskWorldPiLiveExecutionOptions,
  timeoutMs: number,
): Promise<TaskWorldPiPrecreateCheck> {
  const schema = "goppi.task_world_pi_precreate_checked.v1" as const
  const sourceError = await liveSourceError(roots, request)
  if (sourceError !== null)
    return {
      schema,
      status: sourceError === "WORKSPACE_SOURCE_INVALID" ? "workspace_changed" : "controls_changed",
      binding_check: "not_reached",
    }
  const binding = await confirmTaskWorldPiBinding(options, timeoutMs)
  return binding === "caller_confirmed"
    ? { schema, status: "matches_request", binding_check: binding }
    : { schema, status: "binding_unconfirmed", binding_check: binding }
}

/**
 * The private attempt copy is still the reserved directory, owned by this operator and holding the
 * base files; the controls directory still holds exactly the two bound files. The copy is read to
 * seed the volume and is never mounted.
 */
async function liveSourceError(
  roots: Roots,
  request: TaskWorldPiDockerRequestV6,
): Promise<"WORKSPACE_SOURCE_INVALID" | "CONTROLS_SOURCE_INVALID" | null> {
  const owner = request.workspace.identity
  if (
    owner.uid !== process.geteuid?.() ||
    !validTaskWorldWorkspaceSource(
      roots,
      {
        attempt_id: request.attempt_id,
        user: { uid: owner.uid, gid: owner.gid },
        workspace: request.workspace,
      },
      true,
    )
  )
    return "WORKSPACE_SOURCE_INVALID"
  return (await validTaskWorldPiControlsSource(roots.workspaceRoot, request))
    ? null
    : "CONTROLS_SOURCE_INVALID"
}

/** The credential the gateway holds, from the caller's private environment, or null. */
async function resolveCredential(
  request: TaskWorldPiDockerRequestV6,
  options: TaskWorldPiLiveExecutionOptions,
): Promise<string | null> {
  let environment: unknown
  try {
    environment = await options.privateEnvironment()
  } catch {
    return null
  }
  if (!isRecord(environment)) return null
  const entries = Object.entries(environment)
  const value = environment[request.gateway.credential_name]
  return entries.length === 1 && isTaskWorldPiLiveCredential(value) ? value : null
}

function interruptedReceipt(reservation: DockerReservationV6, containerId: string | null) {
  return createReceipt({
    request: {
      attempt_id: reservation.attempt_id,
      image_repo_digest: reservation.candidate_image.repo_digest,
    },
    requestDigest: reservation.request_digest,
    image: {
      imageId: reservation.candidate_image.image_id,
      platform: reservation.candidate_image.platform,
      architecture: reservation.candidate_image.architecture,
    },
    containerId,
    reason: "interrupted_before_start",
    state: null,
    output: null,
  })
}

function ownedState(
  reservation: DockerReservationV6,
  role: TaskWorldPiLiveRole,
  state: DockerContainerState,
  name: string,
  imageId: string,
): boolean {
  return (
    state.name === name &&
    state.imageId === imageId &&
    taskWorldPiLiveOwned(reservation, role, state.labels)
  )
}

/**
 * Creates by fixed name; a failed CLI call is reconciled by inspecting that name. Without a
 * container, it answers the create's refusal class.
 */
async function createOwnedContainer(
  run: Run,
  role: TaskWorldPiLiveRole,
  name: string,
  imageId: string,
  argv: readonly string[],
): Promise<Readonly<{ id: string }> | Readonly<{ refusal: DockerCreateRefusal }>> {
  const created = await docker(run, argv)
  const id =
    created.kind === "completed" && created.exitCode === 0
      ? (created.stdout.exactText()?.trim() ?? "")
      : ""
  if (/^[a-f0-9]{64}$/u.test(id)) return { id }
  const refusal = classifyDockerCreateRefusal(created)
  const found = await inspectContainer(run.executable, name, run.timeoutMs)
  return found.kind === "available" && ownedState(run.reservation, role, found.state, name, imageId)
    ? { id: found.state.id }
    : { refusal }
}

async function removeOwnedContainer(
  run: Run,
  role: TaskWorldPiLiveRole,
  idOrName: string,
  imageId: string,
): Promise<"removed_now" | "already_missing" | "pending"> {
  const found = await inspectContainer(run.executable, idOrName, run.timeoutMs)
  if (found.kind === "missing") return "already_missing"
  if (
    found.kind !== "available" ||
    !taskWorldPiLiveOwned(run.reservation, role, found.state.labels)
  )
    return "pending"
  if (role !== "candidate" && found.state.imageId !== imageId) return "pending"
  const removed = await removeContainerWithDisposition(
    run.executable,
    found.state.id,
    run.timeoutMs,
  )
  return removed === "unavailable" ? "pending" : removed
}

/** Runs one read-only collector over the socket volume and removes it; null when none ran. */
async function runCollector(
  run: Run,
  source: string,
  outputLimitBytes: number,
): Promise<TaskWorldPiCollectorRun | null> {
  const image = run.reservation.gateway_image.image_id
  const leftover = await removeOwnedContainer(
    run,
    "collector",
    run.reservation.names.collector,
    image,
  )
  if (leftover === "pending") return null
  const created = await createOwnedContainer(
    run,
    "collector",
    run.reservation.names.collector,
    image,
    taskWorldPiLiveCollectorCreateArgv(run.reservation, source),
  )
  if (!("id" in created)) return null
  const { id } = created
  try {
    return taskWorldPiCollectorRun(
      await runDockerCli({
        executable: run.executable,
        argv: ["start", "--attach", id],
        timeoutMs: run.timeoutMs,
        outputLimitBytes,
      }),
    )
  } finally {
    await removeOwnedContainer(run, "collector", id, image)
  }
}

async function inspectVolume(
  run: Run,
  name: string,
  role: TaskWorldPiLiveRole,
): Promise<"owned" | "foreign" | "missing" | "unavailable"> {
  const result = await docker(run, ["volume", "inspect", name])
  if (dockerTargetAbsent(result, "volume")) return "missing"
  if (result.kind !== "completed" || result.exitCode !== 0) return "unavailable"
  const value = json(result)
  const entry = Array.isArray(value) && value.length === 1 ? value[0] : null
  return isRecord(entry) &&
    entry["Name"] === name &&
    taskWorldPiLiveOwned(run.reservation, role, entry["Labels"])
    ? "owned"
    : "foreign"
}

async function inspectFull(run: Run, id: string): Promise<unknown> {
  const result = await docker(run, ["container", "inspect", id])
  return result.kind === "completed" && result.exitCode === 0 ? json(result) : null
}

async function waitForLog(
  run: Run,
  id: string,
  line: string,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const deadline = Date.now() + run.timeoutMs
  while (Date.now() < deadline && signal?.aborted !== true) {
    const logs = await runDockerCli({
      executable: run.executable,
      argv: ["logs", id],
      timeoutMs: Math.max(1, deadline - Date.now()),
      outputLimitBytes: 64 * 1024,
    })
    if (
      logs.kind === "completed" &&
      logs.exitCode === 0 &&
      logs.stdout.exactText()?.split("\n").includes(line)
    )
      return true
    const state = await inspectContainer(run.executable, id, run.timeoutMs)
    if (state.kind !== "available" || !state.state.running) return false
    await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 100))
  }
  return false
}

function docker(run: Run, argv: readonly string[]): Promise<DockerCliResult> {
  return runDockerCli({
    executable: run.executable,
    argv,
    timeoutMs: run.timeoutMs,
    outputLimitBytes: PREFLIGHT_OUTPUT_LIMIT,
  })
}

function json(result: DockerCliResult): unknown {
  try {
    return result.stdout.json()
  } catch {
    return null
  }
}

async function inspectLive(
  store: DockerAttemptStore,
  attemptId: string,
): Promise<DockerPiLiveSnapshot> {
  const snapshot = await store.inspectTaskWorldPiLive(attemptId)
  if (snapshot === null) throw new TypeError("DOCKER_TASK_WORLD_PI_JOURNAL_MISSING")
  return snapshot
}

function profileMismatch(cause: unknown): boolean {
  return cause instanceof TypeError && cause.message === "DOCKER_RESERVATION_PROFILE_MISMATCH"
}
