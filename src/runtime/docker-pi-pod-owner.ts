import { lstatSync } from "node:fs"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { storageFailureMayClear } from "../project/errors.js"
import { credentialLeakScannable } from "../security/credential-leak-scan.js"
import {
  captureDockerDaemonSession,
  confirmDockerDaemonSession,
  dockerDaemonSessionBindingValid,
  resumeDockerDaemonSession,
  runDockerCli,
  withDockerDaemonSession,
} from "./docker-cli.js"
import {
  createReceipt,
  type DockerContainerState,
  type DockerImageIdentity,
  type DockerUnavailable,
  discoverOwnedPiContainer,
  dockerTargetAbsent,
  endAttemptContainer,
  storageFailureDetail as failureDetail,
  inspectContainer,
  isRecord,
  killOwnedContainer,
  LABEL_ATTEMPT,
  LABEL_MANAGED,
  LABEL_OWNER,
  LABEL_PROJECT,
  LABEL_REQUEST,
  LABEL_ROLE,
  matchesAttemptContainer,
  observeAttachedStart,
  ownedLabelArgs,
  ownedLabels,
  PREFLIGHT_OUTPUT_LIMIT,
  recorded,
  releaseRecovery,
  releaseUncommitted,
  removeContainer,
  removeContainerWithDisposition,
  reportedExitCode,
  storageFailure,
  unavailable,
} from "./docker-container-ops.js"
import {
  type DockerCleanupState,
  type DockerErrorCode,
  type DockerProcessReceipt,
  type DockerRecoveryResult,
  isSafeDockerAttemptId,
  type TaskWorldBaseFile,
  type TaskWorldPiDockerRequestV5,
  type TaskWorldPiExecutionOptions,
  type TaskWorldPiProcessObservation,
  type TaskWorldPiRecoveryResult,
  type TaskWorldPiRole,
  type TaskWorldPiUnavailableResult,
  taskWorldPiGatewayCredentialNames,
  validateTaskWorldPiDockerRequestV5,
} from "./docker-contracts.js"
import { classifyDockerCreateRefusal, type DockerCreateRefusal } from "./docker-create-refusal.js"
import { inspectExactDockerImage } from "./docker-image-identity.js"
import {
  type DockerAttemptSnapshot,
  type DockerAttemptStore,
  type DockerReservationV5,
  dockerAttemptSettled,
  dockerContainerName,
  dockerRecoveryAuthority,
  dockerRecoveryIdentityMatches,
  openDockerAttemptReader,
  PROCESS_HOST,
  PROCESS_PID_NAMESPACE_IDENTITY,
  sealTaskWorldPiAttemptObservation,
  sealTaskWorldPiExchangeRecord,
  sealTaskWorldPiLedgerRecord,
  type TaskWorldPiBindingCheck,
  type TaskWorldPiExchangeUnavailableReason,
  type TaskWorldPiGatewayTerminal,
  type TaskWorldPiLedgerUnavailableReason,
  type TaskWorldPiOwnership,
  type TaskWorldPiPodJournal,
  type TaskWorldPiPrecreateCheck,
  type TaskWorldPiScanFailure,
  type TaskWorldPiVolumeRemoval,
} from "./docker-store.js"
import { admitDockerUserNamespace } from "./docker-user-namespace.js"
import {
  validTaskWorldPiControlsSource,
  validTaskWorldWorkspaceSource,
} from "./docker-workspace-source.js"
import {
  checkTaskWorldPiCandidateInspection,
  checkTaskWorldPiCollectorInspection,
  checkTaskWorldPiGatewayInspection,
  taskWorldPiCandidateCreateArgv,
  taskWorldPiCollectorCreateArgv,
  taskWorldPiGatewayCreateArgv,
} from "./task-world-pi-attempt.js"
import {
  sealTaskWorldPiCandidateOutput,
  taskWorldPiStdoutArrivals,
} from "./task-world-pi-candidate-output.js"
import { TASK_WORLD_PI_EXCHANGE_TRANSPORT_MAX_BYTES } from "./task-world-pi-exchange-v2.js"
import {
  TASK_WORLD_PI_GATEWAY_READY,
  taskWorldPiCollectorRun,
  taskWorldPiExchangeCollectorOutcome,
  taskWorldPiLedgerCollectorOutcome,
} from "./task-world-pi-gateway-source.js"
import {
  scanTaskWorldWorkspace,
  TaskWorldWorkspaceReadError,
} from "./task-world-workspace-reader.js"

// The v5 Pi pod owner behind `executeTaskWorldPi` and `recoverTaskWorldPi`: one socket volume,
// gateway, candidate and ledger collector per attempt, journaled in the shared attempt store.
// Container primitives come from `docker-container-ops`; every process goes through `runDockerCli`.

/** Executor state shared with the pod owner; `roots` is read at each call, as for v3/v4. */
export type TaskWorldPiPodContext = Readonly<{
  getStore: () => Promise<DockerAttemptStore>
  executable: string | null
  roots: Readonly<{ projectRoot: string; workspaceRoot?: string }>
}>

export async function executeTaskWorldPiPod(
  context: TaskWorldPiPodContext,
  request: TaskWorldPiDockerRequestV5,
  options: TaskWorldPiExecutionOptions,
): Promise<TaskWorldPiProcessObservation> {
  const validated = validateTaskWorldPiDockerRequestV5(request)
  if (!validated.ok) return unavailable(validated.code, false)
  const confirmBinding = options.confirmBinding
  const gatewayEnvironmentInput = options.gatewayEnvironment
  const signal = options.signal
  const onStdoutChunk = options.onStdoutChunk
  const optionSnapshot: TaskWorldPiExecutionOptions = Object.freeze({
    confirmBinding,
    gatewayEnvironment: gatewayEnvironmentInput,
    ...(signal === undefined ? {} : { signal }),
    ...(onStdoutChunk === undefined ? {} : { onStdoutChunk }),
  })
  const workspaceRoot = context.roots.workspaceRoot
  if (workspaceRoot === undefined) return unavailable("WORKSPACE_SOURCE_INVALID", false)
  let retained: DockerAttemptSnapshot | null
  try {
    retained = await (await openDockerAttemptReader(context.roots.projectRoot)).inspect(
      validated.request.attempt_id,
    )
  } catch {
    return unavailable("STORAGE_FAILED", true)
  }
  if (retained !== null) {
    if (
      retained.reservation.request_digest !== validated.requestDigest ||
      retained.reservation.schema !== "goppi.docker_attempt_reservation.v5"
    )
      return unavailable("ATTEMPT_CONFLICT", false)
    if (retained.receipt !== null) return recorded(retained.receipt, retained.cleanup)
    return unavailable("ATTEMPT_IN_PROGRESS", true)
  }
  // Fail every request-only refusal before the first durable store use.
  if (typeof optionSnapshot.confirmBinding !== "function")
    return unavailable("INVALID_REQUEST", false)
  const gatewayEnvironment = taskWorldPiGatewayEnvironment(
    validated.request,
    optionSnapshot.gatewayEnvironment,
  )
  if (typeof gatewayEnvironment === "string")
    return unavailable("INVALID_REQUEST", false, gatewayEnvironment)
  if (Object.keys(gatewayEnvironment).length > 0 && optionSnapshot.onStdoutChunk !== undefined)
    return unavailable("INVALID_REQUEST", false, "CREDENTIAL_PROFILE_STDOUT_CALLBACK_UNSUPPORTED")
  if (optionSnapshot.signal?.aborted) return unavailable("ABORTED", false)
  let store: DockerAttemptStore
  let existing: DockerAttemptSnapshot | null
  try {
    store = await context.getStore()
    existing = await store.inspect(validated.request.attempt_id)
  } catch {
    return unavailable("STORAGE_FAILED", true)
  }
  // An existing journal is answered without Docker: never a second gateway or candidate.
  if (existing !== null) {
    if (
      existing.reservation.request_digest !== validated.requestDigest ||
      existing.reservation.schema !== "goppi.docker_attempt_reservation.v5"
    )
      return unavailable("ATTEMPT_CONFLICT", false)
    if (existing.receipt !== null) return recorded(existing.receipt, existing.cleanup)
    return unavailable("ATTEMPT_IN_PROGRESS", true)
  }
  const roots = { projectRoot: context.roots.projectRoot, workspaceRoot }
  const sourceError = await taskWorldPiSourceError(roots, validated.request)
  if (sourceError !== null) return unavailable(sourceError, false)
  const executable = context.executable
  if (executable === null) return unavailable("DOCKER_UNAVAILABLE", true)
  // Container root (a rootless-form request) is admitted only on a rootless daemon.
  const admission = await admitDockerUserNamespace({
    executable,
    request: validated.request,
    user: validated.request.candidate.user,
    timeoutMs: validated.request.limits.docker_cli_timeout_ms,
    ...(optionSnapshot.signal === undefined ? {} : { signal: optionSnapshot.signal }),
  })
  if (admission === "aborted") return unavailable("ABORTED", false)
  if (admission === "unavailable") return unavailable("DOCKER_UNAVAILABLE", true)
  if (admission === "mismatch") return unavailable("MOUNT_POLICY_MISMATCH", false)
  return executeTaskWorldPiReserved(
    store,
    executable,
    validated.request,
    validated.requestDigest,
    roots,
    optionSnapshot,
    gatewayEnvironment,
  )
}

export async function recoverTaskWorldPiPod(
  context: TaskWorldPiPodContext,
  attemptId: string,
): Promise<TaskWorldPiRecoveryResult> {
  if (!isSafeDockerAttemptId(attemptId)) return unavailable("INVALID_REQUEST", false)
  let store: DockerAttemptStore
  let existing: DockerAttemptSnapshot | null
  try {
    store = await context.getStore()
    existing = await store.inspect(attemptId)
  } catch {
    return unavailable("STORAGE_FAILED", true)
  }
  if (existing?.reservation.schema !== "goppi.docker_attempt_reservation.v5")
    return unavailable("INVALID_REQUEST", false)
  const roots =
    context.roots.workspaceRoot === undefined
      ? undefined
      : { projectRoot: context.roots.projectRoot, workspaceRoot: context.roots.workspaceRoot }
  if (existing.daemonBinding === null) {
    if (existing.receipt !== null)
      return existing.cleanup === "pending"
        ? recorded(existing.receipt, existing.cleanup)
        : recoverTaskWorldPiAttempt(store, null, existing, roots)
    if (taskWorldPiTerminalReceiptPromotable(existing))
      return recoverTaskWorldPiAttempt(store, null, existing, roots)
    return unavailable("DOCKER_UNAVAILABLE", false, "DOCKER_DAEMON_BINDING_MISSING")
  }
  if (context.executable === null) return recoverTaskWorldPiAttempt(store, null, existing, roots)
  const session = resumeDockerDaemonSession(context.executable, existing.daemonBinding)
  return withDockerDaemonSession(session, () =>
    recoverTaskWorldPiAttempt(store, context.executable, existing, roots),
  )
}

/**
 * A frozen copy of the environment the attempt's gateway is created with, and so the one source of
 * the values its candidate's output is scanned for: exactly the provider credentials its profile's
 * gateway holds, each a value an environment can carry (no NUL, line break or surrounding space)
 * that is long enough for the leak scan to look for. Otherwise the refusal's cause:
 * `GATEWAY_ENVIRONMENT_INVALID` for other names, a profile this build does not describe or a value
 * no environment carries as given, and `GATEWAY_CREDENTIAL_TOO_SHORT` for a value the scan would
 * pass over. A value the gateway was not given would be scanned for in place of the one it was.
 */
function taskWorldPiGatewayEnvironment(
  request: TaskWorldPiDockerRequestV5,
  environment: unknown,
):
  | Readonly<Record<string, string>>
  | "GATEWAY_ENVIRONMENT_INVALID"
  | "GATEWAY_CREDENTIAL_TOO_SHORT" {
  const names = taskWorldPiGatewayCredentialNames(request.profile)
  if (names === null || !isRecord(environment)) return "GATEWAY_ENVIRONMENT_INVALID"
  const entries = Object.entries(environment)
  if (
    entries.length !== names.length ||
    !entries.every(
      ([name, value]) =>
        names.includes(name) &&
        typeof value === "string" &&
        value === value.trim() &&
        value.length <= 8_192 &&
        !/[\r\n\0]/u.test(value),
    )
  )
    return "GATEWAY_ENVIRONMENT_INVALID"
  if (!entries.every(([, value]) => credentialLeakScannable(value as string)))
    return "GATEWAY_CREDENTIAL_TOO_SHORT"
  return Object.freeze(Object.fromEntries(entries) as Record<string, string>)
}

type TaskWorldPiRoots = Readonly<{ projectRoot: string; workspaceRoot: string }>
type TaskWorldPiConcluded =
  | Readonly<{ kind: "concluded"; cleanup: DockerCleanupState }>
  | DockerUnavailable
type TaskWorldPiLedgerOutcome = Parameters<typeof sealTaskWorldPiLedgerRecord>[1]
type TaskWorldPiContainerRole = Exclude<TaskWorldPiRole, "socket">
/** A sealed outcome is written to `46`; a transient one leaves it unwritten for a retry. */
type TaskWorldPiLedgerAttempt =
  | Readonly<{ kind: "sealed"; outcome: TaskWorldPiLedgerOutcome }>
  | Readonly<{ kind: "transient"; detail: string }>

const PI_RECOVERY_TIMEOUT_MS = 30_000
const PI_LEDGER_ATTEMPTS = 3
const PI_LEDGER_RETRY_DELAY_MS = 250

/**
 * v5 owner flow. Stage numbers follow the v3/v4 executor: exact images, reservation, recheck,
 * volume and gateway, precreate recheck, candidate, one start, then the shared conclusion.
 */
async function executeTaskWorldPiReserved(
  store: DockerAttemptStore,
  dockerExecutable: string,
  request: TaskWorldPiDockerRequestV5,
  requestDigest: string,
  roots: TaskWorldPiRoots,
  options: TaskWorldPiExecutionOptions,
  gatewayEnvironment: Readonly<Record<string, string>>,
): Promise<TaskWorldPiProcessObservation> {
  const timeoutMs = request.limits.docker_cli_timeout_ms
  const signal = options.signal
  const captured = await captureDockerDaemonSession({
    executable: dockerExecutable,
    timeoutMs,
    ...(signal === undefined ? {} : { signal }),
  })
  if (captured.kind === "unavailable")
    return unavailable(captured.code, captured.code !== "ABORTED")
  return withDockerDaemonSession(captured.session, () =>
    executeTaskWorldPiReservedInSession(
      store,
      dockerExecutable,
      request,
      requestDigest,
      roots,
      options,
      gatewayEnvironment,
      captured.session.binding,
    ),
  )
}

async function executeTaskWorldPiReservedInSession(
  store: DockerAttemptStore,
  dockerExecutable: string,
  request: TaskWorldPiDockerRequestV5,
  requestDigest: string,
  roots: TaskWorldPiRoots,
  options: TaskWorldPiExecutionOptions,
  gatewayEnvironment: Readonly<Record<string, string>>,
  daemonBinding: import("./docker-store.js").DockerDaemonBinding,
): Promise<TaskWorldPiProcessObservation> {
  const timeoutMs = request.limits.docker_cli_timeout_ms
  const signal = options.signal
  const signalOption = signal === undefined ? {} : { signal }
  const candidateImage = await inspectExactDockerImage({
    executable: dockerExecutable,
    reference: request.candidate.image_repo_digest,
    timeoutMs,
    ...signalOption,
  })
  if (candidateImage.kind === "unavailable") return candidateImage
  const gatewayImage = await inspectExactDockerImage({
    executable: dockerExecutable,
    reference: request.gateway.image_repo_digest,
    timeoutMs,
    ...signalOption,
  })
  if (gatewayImage.kind === "unavailable") return gatewayImage
  if (signal?.aborted) return unavailable("ABORTED", false)
  const name = dockerContainerName(store.projectScopeId, request.attempt_id)
  let reserved: Awaited<ReturnType<DockerAttemptStore["reserveTaskWorldPi"]>>
  try {
    if (!(await confirmDockerDaemonSession(timeoutMs)))
      return unavailable("DOCKER_UNAVAILABLE", true)
    reserved = await store.reserveTaskWorldPi(
      {
        attempt_id: request.attempt_id,
        request_digest: requestDigest,
        image_repo_digest: request.candidate.image_repo_digest,
        image_id: candidateImage.identity.imageId,
        platform: candidateImage.identity.platform,
        architecture: candidateImage.identity.architecture,
        container_name: name,
        project_scope_id: store.projectScopeId,
        request,
        gateway: {
          image_repo_digest: request.gateway.image_repo_digest,
          image_id: gatewayImage.identity.imageId,
          container_name: `${name}-gateway`,
        },
        volume_name: `${name}-sock`,
        collector_name: `${name}-collector`,
      },
      daemonBinding,
      () => confirmDockerDaemonSession(timeoutMs),
    )
  } catch (cause) {
    if (!dockerDaemonSessionBindingValid()) return unavailable("DOCKER_UNAVAILABLE", true)
    return storageFailure(cause)
  }
  if (reserved.kind === "existing") {
    if (reserved.snapshot.reservation.request_digest !== requestDigest)
      return unavailable("ATTEMPT_CONFLICT", false)
    if (reserved.snapshot.receipt !== null)
      return recorded(reserved.snapshot.receipt, reserved.snapshot.cleanup)
    return unavailable("ATTEMPT_IN_PROGRESS", true)
  }
  const reservation = reserved.reservation
  const attemptId = request.attempt_id
  const image: DockerImageIdentity = candidateImage.identity
  let gatewayId: string | null = null
  let candidateId: string | null = null
  const conclude = (receipt: DockerProcessReceipt): Promise<TaskWorldPiConcluded> =>
    concludeTaskWorldPiAttempt(store, dockerExecutable, attemptId, receipt, roots, timeoutMs)
  // A refusal before `20-start-intended` still concludes the pod: gateway, ledger and cleanup. A
  // conclusion that cannot finish now keeps the refusal as the detail of its retryable failure.
  // `detail` names why, where the code alone does not: a create's refusal class (#365).
  const refuse = async (code: DockerErrorCode, detail?: string): Promise<DockerUnavailable> => {
    if (!dockerDaemonSessionBindingValid()) return unavailable("DOCKER_UNAVAILABLE", true)
    const concluded = await conclude(
      createReceipt({
        request: { attempt_id: attemptId, image_repo_digest: request.candidate.image_repo_digest },
        requestDigest,
        image,
        containerId: candidateId,
        reason: "interrupted_before_start",
        state: null,
        output: null,
      }),
    )
    if (concluded.kind === "concluded") return unavailable(code, false, detail)
    return concluded.retryable ? unavailable(concluded.code, true, code) : concluded
  }
  // Every answer after the reservation leaves through the boundary below.
  const run = async (): Promise<TaskWorldPiProcessObservation> => {
    const reserveCheck = await taskWorldPiSourceError(roots, request)
    if (reserveCheck !== null) return await refuse(reserveCheck)
    if (!(await store.confirmFirstMutation(attemptId, reservation, daemonBinding)))
      return unavailable("ATTEMPT_IN_PROGRESS", true)
    const volume = await createTaskWorldPiVolume(dockerExecutable, reservation, timeoutMs)
    if (volume !== "owned")
      return await refuse(
        volume === "foreign" ? "RESOURCE_OWNERSHIP_MISMATCH" : "DOCKER_UNAVAILABLE",
      )
    await store.persistTaskWorldPiRecord(attemptId, {
      schema: "goppi.task_world_pi_volume_created.v1",
      volume_name: reservation.volume_name,
    })
    // The gateway's credentials are named in argv and passed in the Docker CLI's environment.
    const gateway = await createOwnedContainer(
      dockerExecutable,
      reservation,
      "gateway",
      taskWorldPiGatewayCreateArgv(
        reservation,
        roleLabelArgs(reservation, "gateway"),
        Object.keys(gatewayEnvironment),
      ),
      timeoutMs,
      gatewayEnvironment,
    )
    if (gateway.kind !== "created")
      return await refuse(
        gateway.kind === "foreign" ? "RESOURCE_OWNERSHIP_MISMATCH" : "DOCKER_UNAVAILABLE",
        `GATEWAY_CREATE_${gateway.refusal}`,
      )
    await store.persistTaskWorldPiRecord(attemptId, {
      schema: "goppi.task_world_pi_gateway_created.v1",
      container_id: gateway.id,
      container_name: reservation.gateway.container_name,
      image_id: reservation.gateway.image_id,
    })
    gatewayId = gateway.id
    const gatewayInspection = await inspectOwnedContainerConfig(
      dockerExecutable,
      reservation,
      "gateway",
      gateway.id,
      timeoutMs,
    )
    if (gatewayInspection.kind !== "inspected")
      return await refuse(inspectionRefusal(gatewayInspection.kind))
    const gatewayCheck = checkTaskWorldPiGatewayInspection(
      gatewayInspection.value,
      reservation,
      gateway.id,
      gatewayEnvironment,
    )
    if (gatewayCheck === null) return await refuse("MOUNT_POLICY_MISMATCH")
    await store.persistTaskWorldPiRecord(attemptId, gatewayCheck)
    await store.persistTaskWorldPiRecord(attemptId, {
      schema: "goppi.task_world_pi_gateway_start_intended.v1",
      owner_instance_id: store.owner.instance_id,
    })
    // The only gateway start: after the checked configuration and `09` are durable.
    const gatewayStarted = await runDockerCli({
      executable: dockerExecutable,
      argv: ["start", gateway.id],
      timeoutMs,
      outputLimitBytes: PREFLIGHT_OUTPUT_LIMIT,
      ...signalOption,
    })
    if (
      gatewayStarted.kind !== "completed" ||
      gatewayStarted.exitCode !== 0 ||
      !(await waitForTaskWorldPiGateway(dockerExecutable, gateway.id, timeoutMs, signal))
    )
      return await refuse(signal?.aborted ? "ABORTED" : "GATEWAY_UNAVAILABLE")
    const precreate = await taskWorldPiPrecreateCheck(roots, request, options, timeoutMs)
    await store.persistTaskWorldPiRecord(attemptId, precreate)
    if (precreate.status !== "matches_request")
      return await refuse(
        precreate.status === "workspace_changed"
          ? "WORKSPACE_SOURCE_INVALID"
          : precreate.status === "controls_changed"
            ? "CONTROLS_SOURCE_INVALID"
            : precreate.binding_check === "caller_aborted"
              ? "ABORTED"
              : "INPUT_BINDING_MISMATCH",
      )
    if (signal?.aborted) return await refuse("ABORTED")
    const candidate = await createOwnedContainer(
      dockerExecutable,
      reservation,
      "candidate",
      taskWorldPiCandidateCreateArgv(reservation, roleLabelArgs(reservation, "candidate")),
      timeoutMs,
    )
    if (candidate.kind !== "created")
      return await refuse(
        candidate.kind === "foreign" ? "RESOURCE_OWNERSHIP_MISMATCH" : "DOCKER_UNAVAILABLE",
        `CANDIDATE_CREATE_${candidate.refusal}`,
      )
    await store.persistContainer(attemptId, {
      schema: "goppi.docker_container_created.v1",
      container_id: candidate.id,
      container_name: reservation.container_name,
      image_id: reservation.image_id,
    })
    candidateId = candidate.id
    const candidateInspection = await inspectOwnedContainerConfig(
      dockerExecutable,
      reservation,
      "candidate",
      candidate.id,
      timeoutMs,
    )
    if (candidateInspection.kind !== "inspected")
      return await refuse(inspectionRefusal(candidateInspection.kind))
    const mountCheck = checkTaskWorldPiCandidateInspection(
      candidateInspection.value,
      reservation,
      candidate.id,
    )
    if (mountCheck === null) return await refuse("MOUNT_POLICY_MISMATCH")
    await store.persistMountCheck(attemptId, mountCheck)
    // As in v3 after creation, the bind sources must still be the reserved directories. A
    // refusal here leaves `15` without `20`, distinguishing it from a mount mismatch.
    const afterCreate = await taskWorldPiSourceError(roots, request)
    if (afterCreate !== null) return await refuse(afterCreate)
    await store.persistStartIntent(attemptId)

    // The only candidate start; any later call reads this journal instead of reaching Docker.
    // When each stdout chunk arrived is observed only during it, so it is indexed then.
    const arrivals = taskWorldPiStdoutArrivals()
    const started = await runDockerCli({
      executable: dockerExecutable,
      argv: ["start", "--attach", "--interactive", candidate.id],
      timeoutMs: request.limits.workload_timeout_ms,
      outputLimitBytes: request.limits.candidate.output_bytes,
      stdin: request.stdin.content,
      ...signalOption,
      onStdoutChunk: (chunk, observedAtUnixNano) => {
        arrivals.record(chunk.byteLength, observedAtUnixNano)
        options.onStdoutChunk?.(chunk, observedAtUnixNano)
      },
    })
    const terminal = await observeAttachedStart(dockerExecutable, candidate.id, started, timeoutMs)
    // Without the candidate's observed end, `30` is not written and the pod stays unconcluded.
    if (terminal.kind === "unconfirmed")
      return unavailable("DOCKER_UNAVAILABLE", true, "CANDIDATE_END_UNCONFIRMED")
    const receipt = createReceipt({
      request: { attempt_id: attemptId, image_repo_digest: request.candidate.image_repo_digest },
      requestDigest,
      image,
      containerId: candidate.id,
      reason: terminal.reason,
      state: terminal.state,
      output: terminal.output,
    })
    // The streams the receipt vouches for are journaled before it, from this executor's memory,
    // which a recovery cannot reach; a write that fails leaves the pod to its boundary.
    const candidateOutput =
      terminal.output === null
        ? null
        : sealTaskWorldPiCandidateOutput(reservation, {
            containerId: candidate.id,
            output: terminal.output,
            index: arrivals.index(),
            credentials: Object.values(gatewayEnvironment),
          })
    if (candidateOutput !== null)
      await store.persistTaskWorldPiCandidateOutput(attemptId, candidateOutput)
    const concluded = await conclude(receipt)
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
  const outcome = await run().catch((cause: unknown) => storageFailure(cause))
  if (outcome.kind !== "unavailable") return outcome
  // The owner's one boundary: what it could not conclude is answered from the journal.
  return unconcludedTaskWorldPi(store, attemptId, outcome, {
    dockerExecutable,
    reservation,
    containers: [
      { role: "candidate", ids: [candidateId] },
      { role: "gateway", ids: [gatewayId] },
    ],
    timeoutMs,
  })
}

/**
 * Recovery never starts a candidate or gateway: it stops, journals, collects and removes. It
 * changes the journal only on the recorded host, once no process holds the owner PID, and only
 * under the recovery lock; a receipt it may not or need not settle is answered from the journal.
 */
async function recoverTaskWorldPiAttempt(
  store: DockerAttemptStore,
  dockerExecutable: string | null,
  snapshot: DockerAttemptSnapshot,
  roots: TaskWorldPiRoots | undefined,
): Promise<TaskWorldPiRecoveryResult> {
  const attemptId = snapshot.reservation.attempt_id
  const settled =
    snapshot.receipt === null ? false : await taskWorldPiSettled(store, snapshot, roots)
  if (settled === true && snapshot.receipt !== null)
    return recorded(snapshot.receipt, snapshot.cleanup)
  // A delta that fails verification is answered without the lock: no retry repairs it.
  if (typeof settled !== "boolean" && !settled.retryable) return settled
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
  const lock = await store
    .reserveRecovery(attemptId)
    .catch((cause: unknown) => storageFailure(cause))
  if (lock === "existing")
    return snapshot.receipt === null
      ? unavailable("RECOVERY_IN_PROGRESS", true)
      : recorded(snapshot.receipt, snapshot.cleanup)
  if (lock !== "reserved") return lock
  const locked = await recoverTaskWorldPiLocked(store, dockerExecutable, snapshot, roots).catch(
    (cause: unknown): TaskWorldPiLockedRecoveryResult => ({
      kind: "non_fallback_result",
      result: storageFailure(cause),
    }),
  )
  if (locked.kind === "scope_invalid_result") return locked.result
  const result = locked.result
  if (result.kind !== "unavailable") {
    await releaseRecovery(store, attemptId)
    return result
  }
  if (locked.kind === "non_fallback_result") return releaseUncommitted(store, attemptId, result)
  // Recovery's one boundary: what it could not conclude is answered from the journal, and only a
  // recovery holding the lock acts on the pod.
  const answer = await unconcludedTaskWorldPi(
    store,
    attemptId,
    result,
    locked.kind === "admitted_result" && dockerExecutable !== null
      ? {
          dockerExecutable,
          ...locked.stop,
          timeoutMs: PI_RECOVERY_TIMEOUT_MS,
        }
      : undefined,
  )
  return releaseUncommitted(store, attemptId, answer)
}

function taskWorldPiTerminalReceiptPromotable(
  snapshot: DockerAttemptSnapshot,
): snapshot is DockerAttemptSnapshot &
  Readonly<{
    terminalObserved: DockerProcessReceipt
    pod: TaskWorldPiPodJournal &
      Readonly<{
        gatewayTerminal: TaskWorldPiGatewayTerminal
        ledger: NonNullable<TaskWorldPiPodJournal["ledger"]>
      }>
  }> {
  return (
    snapshot.terminalObserved !== null &&
    snapshot.pod?.gatewayTerminal !== null &&
    snapshot.pod?.ledger !== null
  )
}

type TaskWorldPiLockedRecoveryResult =
  | Readonly<{
      kind: "non_fallback_result" | "read_only_result"
      result: DockerRecoveryResult | TaskWorldPiUnavailableResult
    }>
  | Readonly<{ kind: "scope_invalid_result"; result: TaskWorldPiUnavailableResult }>
  | Readonly<{
      kind: "admitted_result"
      result: DockerRecoveryResult
      stop: TaskWorldPiEmergencyStopAuthority
    }>

type TaskWorldPiEmergencyStopAuthority = Readonly<{
  reservation: DockerReservationV5
  expected?: DockerAttemptSnapshot
  containers: readonly Readonly<{
    role: "candidate" | "gateway"
    ids: readonly (string | null)[]
    unrecordedPossible?: boolean
  }>[]
}>

type TaskWorldPiEmergencyStopInput = TaskWorldPiEmergencyStopAuthority &
  Readonly<{ dockerExecutable: string; timeoutMs: number }>

/** Under the recovery lock: re-reads the journal, then settles its receipt or concludes it. */
async function recoverTaskWorldPiLocked(
  store: DockerAttemptStore,
  dockerExecutable: string | null,
  expected: DockerAttemptSnapshot,
  roots: TaskWorldPiRoots | undefined,
): Promise<TaskWorldPiLockedRecoveryResult> {
  const attemptId = expected.reservation.attempt_id
  let envelope: Awaited<ReturnType<DockerAttemptStore["readReservationEnvelope"]>>
  try {
    envelope = await store.readReservationEnvelope(attemptId)
  } catch (cause) {
    return { kind: "non_fallback_result", result: storageFailure(cause) }
  }
  if (!dockerRecoveryIdentityMatches(expected, envelope))
    return { kind: "non_fallback_result", result: unavailable("STORAGE_FAILED", true) }
  let current: DockerAttemptSnapshot | null
  try {
    current = await store.inspect(attemptId)
  } catch (cause) {
    return {
      kind: "non_fallback_result",
      result: taskWorldPiHasStopEvidence(expected)
        ? unconcluded("STOP_UNCONFIRMED", "STORAGE_FAILED")
        : storageFailure(cause),
    }
  }
  if (current === null && taskWorldPiHasStopEvidence(expected))
    return {
      kind: "non_fallback_result",
      result: unconcluded("STOP_UNCONFIRMED", "STORAGE_FAILED"),
    }
  if (
    current?.reservation.schema !== "goppi.docker_attempt_reservation.v5" ||
    !dockerRecoveryIdentityMatches(expected, current)
  )
    return { kind: "non_fallback_result", result: unavailable("STORAGE_FAILED", true) }
  if (
    current.ownerScopeVerified !== true ||
    (process.platform === "linux" &&
      (PROCESS_PID_NAMESPACE_IDENTITY === null ||
        current.ownerPidNamespaceIdentity !== PROCESS_PID_NAMESPACE_IDENTITY))
  )
    return {
      kind: "scope_invalid_result",
      result: unavailable("OWNER_ALIVE", true),
    }
  if (taskWorldPiRecoveryStopEvidenceRegressed(expected, current))
    return {
      kind: "non_fallback_result",
      result: unconcluded("STOP_UNCONFIRMED", "STORAGE_FAILED"),
    }
  const currentV5 = current as DockerAttemptSnapshot &
    Readonly<{ reservation: DockerReservationV5 }>
  if (current.receipt !== null) {
    const settled = await taskWorldPiSettled(store, current, roots)
    if (settled === true)
      return {
        kind: "non_fallback_result",
        result: recorded(current.receipt, current.cleanup),
      }
    if (typeof settled !== "boolean" && !settled.retryable)
      return { kind: "non_fallback_result", result: settled }
  }
  const authority = dockerRecoveryAuthority(
    current.reservation.owner,
    true,
    PROCESS_HOST,
    current.ownerPidNamespaceIdentity,
    current.ownerScopeVerified === true,
  )
  if (authority.kind !== "authorized")
    return {
      kind: "non_fallback_result",
      result:
        authority.reason === "other_host"
          ? unavailable("FOREIGN_OWNER", false)
          : unavailable("OWNER_ALIVE", true),
    }
  if (current.receipt === null && taskWorldPiTerminalReceiptPromotable(current)) {
    try {
      await store.persistReceipt(attemptId, current.terminalObserved)
    } catch (cause) {
      return { kind: "non_fallback_result", result: storageFailure(cause) }
    }
    if (dockerExecutable === null || current.daemonBinding === null)
      return {
        kind: "non_fallback_result",
        result: {
          kind: "recovered",
          receipt: current.terminalObserved,
          output_available: false,
          cleanup: current.cleanup,
        },
      }
    const engine = await confirmTaskWorldPiRecoveryEngine()
    if (engine !== true)
      return {
        kind: "non_fallback_result",
        result: engine,
      }
    let promoted: DockerAttemptSnapshot | null
    try {
      promoted = await store.inspect(attemptId)
    } catch (cause) {
      return { kind: "non_fallback_result", result: storageFailure(cause) }
    }
    if (
      !dockerRecoveryIdentityMatches(expected, promoted) ||
      promoted?.reservation.schema !== "goppi.docker_attempt_reservation.v5" ||
      promoted.receipt === null
    )
      return { kind: "non_fallback_result", result: unavailable("STORAGE_FAILED", true) }
    const promotedReceipt = promoted.receipt
    return admittedTaskWorldPiRecovery(currentV5, () =>
      recordedTaskWorldPi(store, dockerExecutable, promoted, promotedReceipt, roots),
    )
  }
  if (current.receipt !== null) {
    const currentReceipt = current.receipt
    const engine =
      dockerExecutable !== null && current.cleanup === "pending"
        ? await confirmTaskWorldPiRecoveryEngine()
        : true
    if (engine !== true)
      return {
        kind: "non_fallback_result",
        result: engine,
      }
    return dockerExecutable !== null && current.cleanup === "pending"
      ? admittedTaskWorldPiRecovery(currentV5, () =>
          recordedTaskWorldPi(store, dockerExecutable, current, currentReceipt, roots),
        )
      : {
          kind: "read_only_result",
          result: await recordedTaskWorldPi(
            store,
            dockerExecutable,
            current,
            currentReceipt,
            roots,
          ),
        }
  }
  if (dockerExecutable === null)
    return {
      kind: "read_only_result",
      result: unavailable("DOCKER_UNAVAILABLE", true, "DOCKER_EXECUTABLE_UNAVAILABLE"),
    }
  const engine =
    current.daemonBinding === null
      ? unavailable("DOCKER_UNAVAILABLE", true)
      : await confirmTaskWorldPiRecoveryEngine()
  if (engine !== true)
    return {
      kind: "non_fallback_result",
      result: engine,
    }
  return admittedTaskWorldPiRecovery(currentV5, () =>
    recoverTaskWorldPiAdmitted(store, dockerExecutable, currentV5, roots),
  )
}

async function admittedTaskWorldPiRecovery(
  snapshot: DockerAttemptSnapshot & Readonly<{ reservation: DockerReservationV5 }>,
  action: () => Promise<DockerRecoveryResult>,
): Promise<TaskWorldPiLockedRecoveryResult> {
  try {
    const result = await action()
    return { kind: "admitted_result", result, stop: emergencyStopAuthority(snapshot) }
  } catch (cause) {
    return {
      kind: "admitted_result",
      result: storageFailure(cause),
      stop: emergencyStopAuthority(snapshot),
    }
  }
}

function emergencyStopAuthority(
  snapshot: DockerAttemptSnapshot & Readonly<{ reservation: DockerReservationV5 }>,
): TaskWorldPiEmergencyStopAuthority {
  return {
    reservation: snapshot.reservation,
    expected: snapshot,
    containers: [
      {
        role: "candidate",
        ids: [snapshot.container?.container_id ?? null],
        unrecordedPossible: snapshot.pod?.precreateCheck?.status === "matches_request",
      },
      {
        role: "gateway",
        ids: [snapshot.pod?.gateway?.container_id ?? null],
        unrecordedPossible: snapshot.pod?.volume != null,
      },
    ],
  }
}

function taskWorldPiStopEvidence(snapshot: DockerAttemptSnapshot) {
  return {
    volume: snapshot.pod?.volume != null,
    gatewayId: snapshot.pod?.gateway?.container_id ?? null,
    gatewayStart: snapshot.pod?.gatewayStartIntent != null,
    candidatePrecreate: snapshot.pod?.precreateCheck?.status === "matches_request",
    candidateId: snapshot.container?.container_id ?? null,
    candidateStart: snapshot.startIntended,
  }
}

function taskWorldPiHasStopEvidence(snapshot: DockerAttemptSnapshot): boolean {
  if (
    snapshot.pod?.candidateCleaned === true &&
    (snapshot.container !== null || snapshot.pod.precreateCheck?.status !== "matches_request") &&
    snapshot.pod.gatewayCleanup?.schema === "goppi.task_world_pi_gateway_cleaned.v2" &&
    snapshot.pod.gatewayCleanup.disposition !== "not_created"
  )
    return false
  const evidence = taskWorldPiStopEvidence(snapshot)
  return (
    evidence.volume ||
    evidence.gatewayId !== null ||
    evidence.gatewayStart ||
    evidence.candidatePrecreate ||
    evidence.candidateId !== null ||
    evidence.candidateStart
  )
}

function taskWorldPiRecoveryStopEvidenceRegressed(
  expected: DockerAttemptSnapshot,
  current: DockerAttemptSnapshot,
): boolean {
  const before = taskWorldPiStopEvidence(expected)
  const after = taskWorldPiStopEvidence(current)
  return (
    (before.volume && !after.volume) ||
    (before.gatewayId !== null && after.gatewayId !== before.gatewayId) ||
    (before.gatewayStart && !after.gatewayStart) ||
    (before.candidatePrecreate && !after.candidatePrecreate) ||
    (before.candidateId !== null && after.candidateId !== before.candidateId) ||
    (before.candidateStart && !after.candidateStart)
  )
}

async function recoverTaskWorldPiAdmitted(
  store: DockerAttemptStore,
  dockerExecutable: string,
  current: DockerAttemptSnapshot & Readonly<{ reservation: DockerReservationV5 }>,
  roots: TaskWorldPiRoots | undefined,
): Promise<DockerRecoveryResult> {
  const attemptId = current.reservation.attempt_id
  const reservation = current.reservation
  let receipt = current.terminalObserved
  if (receipt === null) {
    let container = current.container
    let state: DockerContainerState | null = null
    const inspected = await inspectContainer(
      dockerExecutable,
      container?.container_id ?? reservation.container_name,
      PI_RECOVERY_TIMEOUT_MS,
    )
    if (inspected.kind === "unavailable")
      return retryableCause(inspected, "CANDIDATE_INSPECT_UNAVAILABLE")
    if (
      inspected.kind === "missing" &&
      container === null &&
      current.pod?.precreateCheck?.status === "matches_request"
    )
      return unavailable("DOCKER_UNAVAILABLE", true)
    if (inspected.kind === "available") {
      const ownership = taskWorldPiOwnership(
        reservation,
        "candidate",
        inspected.state,
        container?.container_id,
      )
      if (ownership === "foreign" && container !== null)
        return unavailable("RESOURCE_OWNERSHIP_MISMATCH", false)
      if (ownership === "foreign" && current.pod?.precreateCheck?.status === "matches_request")
        return unavailable("DOCKER_UNAVAILABLE", true)
      // A same-name container without this reservation's labels was never this attempt's.
      if (ownership !== "foreign") state = inspected.state
      if (ownership === "labels_only" && container !== null)
        await store.persistTaskWorldPiRecord(attemptId, {
          schema: "goppi.task_world_pi_candidate_ownership.v1",
          container_id: container.container_id,
          ownership: "labels_only",
        })
      // Only an exactly matching unjournaled candidate can be journaled as `10`.
      if (container === null && ownership === "exact") {
        container = Object.freeze({
          schema: "goppi.docker_container_created.v1",
          container_id: inspected.state.id,
          container_name: inspected.state.name,
          image_id: inspected.state.imageId,
        })
        await store.persistContainer(attemptId, container)
      }
    }
    // `30` follows only an observed end of this attempt's candidate.
    if (state !== null) {
      const end = await endAttemptContainer({
        executable: dockerExecutable,
        id: state.id,
        timeoutMs: PI_RECOVERY_TIMEOUT_MS,
        startRequested: current.startIntended,
        observed: { kind: "available", state },
      })
      if (end.kind === "unconfirmed")
        return unavailable("DOCKER_UNAVAILABLE", true, "CANDIDATE_END_UNCONFIRMED")
      state = end.state
    }
    receipt = createReceipt({
      request: { attempt_id: attemptId, image_repo_digest: reservation.image_repo_digest },
      requestDigest: reservation.request_digest,
      image: {
        imageId: reservation.image_id,
        platform: reservation.platform,
        architecture: reservation.architecture,
      },
      containerId: container?.container_id ?? null,
      reason: current.startIntended ? "outcome_unknown_after_start" : "interrupted_before_start",
      state: container === null ? null : state,
      output: null,
    })
  }
  const concluded = await concludeTaskWorldPiAttempt(
    store,
    dockerExecutable,
    attemptId,
    receipt,
    roots,
    PI_RECOVERY_TIMEOUT_MS,
  )
  if (concluded.kind === "unavailable") return concluded
  return { kind: "recovered", receipt, output_available: false, cleanup: concluded.cleanup }
}

async function confirmTaskWorldPiRecoveryEngine(): Promise<true | DockerUnavailable> {
  try {
    return (await confirmDockerDaemonSession(PI_RECOVERY_TIMEOUT_MS))
      ? true
      : unavailable("DOCKER_UNAVAILABLE", true)
  } catch (cause) {
    return storageFailure(cause)
  }
}

/** Under the recovery lock: settles a journal with a receipt by idempotent removal and its `60`. */
async function recordedTaskWorldPi(
  store: DockerAttemptStore,
  dockerExecutable: string | null,
  snapshot: DockerAttemptSnapshot,
  receipt: DockerProcessReceipt,
  roots: TaskWorldPiRoots | undefined,
): Promise<DockerRecoveryResult> {
  const attemptId = snapshot.reservation.attempt_id
  // Another recovery may have settled it between the check outside the lock and this one.
  const settled = await taskWorldPiSettled(store, snapshot, roots)
  if (typeof settled !== "boolean") return settled
  if (settled) return recorded(receipt, snapshot.cleanup)
  // Every gateway and ledger record precedes the receipt, so only idempotent removal remains.
  const cleanup =
    dockerExecutable === null || snapshot.cleanup !== "pending"
      ? snapshot.cleanup
      : await cleanupTaskWorldPiPod(store, dockerExecutable, attemptId, PI_RECOVERY_TIMEOUT_MS)
  const observed = await observeTaskWorldPiAttempt(store, attemptId, roots)
  return observed.kind === "failed" ? observed.failure : recorded(receipt, cleanup)
}

/**
 * The shared settlement rule (`dockerAttemptSettled`) for a v5 journal with a receipt; the delta
 * is derivable only with the attempt roots.
 */
async function taskWorldPiSettled(
  store: DockerAttemptStore,
  snapshot: DockerAttemptSnapshot,
  roots: TaskWorldPiRoots | undefined,
): Promise<boolean | DockerUnavailable> {
  const observed = await readTaskWorldPiDelta(store, snapshot.reservation.attempt_id)
  return typeof observed === "boolean"
    ? dockerAttemptSettled(snapshot, { observed, derivable: roots !== undefined })
    : observed
}

/** Whether `60` is stored; only a failure that may clear (`storageFailureMayClear`) is retryable. */
async function readTaskWorldPiDelta(
  store: DockerAttemptStore,
  attemptId: string,
): Promise<boolean | DockerUnavailable> {
  try {
    return (await store.readTaskWorldPiObservation(attemptId)) !== null
  } catch (cause) {
    const detail = failureDetail(cause)
    return storageFailureMayClear(cause)
      ? unavailable("STORAGE_FAILED", true, `OBSERVATION_${detail}`)
      : unavailable("STORAGE_FAILED", false, detail)
  }
}

/**
 * Shared by the owner, refusals and recovery: terminal (30), gateway stopped (45), ledger
 * collected (46), receipt (receipt/40), then removals (50, 51, collector, 52) and delta (60). It
 * returns the failure that stopped it, which the caller's boundary answers.
 */
async function concludeTaskWorldPiAttempt(
  store: DockerAttemptStore,
  dockerExecutable: string,
  attemptId: string,
  receipt: DockerProcessReceipt,
  roots: TaskWorldPiRoots | undefined,
  timeoutMs: number,
): Promise<TaskWorldPiConcluded> {
  try {
    if (!(await confirmDockerDaemonSession(timeoutMs)))
      return unavailable("DOCKER_UNAVAILABLE", true, "TERMINAL_ENGINE_RECHECK_UNAVAILABLE")
    await store.persistTerminalObserved(attemptId, receipt)
    const stopped = await stopTaskWorldPiGateway(store, dockerExecutable, attemptId, timeoutMs)
    if (stopped !== null) return stopped
    const current = await inspectTaskWorldPi(store, attemptId)
    if (current.reservation.request.profile === "pi_socket_v2") {
      const exchange = await collectTaskWorldPiExchange(
        store,
        dockerExecutable,
        attemptId,
        timeoutMs,
      )
      if (exchange !== null) return exchange
    }
    const collected = await collectTaskWorldPiLedger(store, dockerExecutable, attemptId, timeoutMs)
    if (collected !== null) return collected
    if (!(await confirmDockerDaemonSession(timeoutMs)))
      return unavailable("DOCKER_UNAVAILABLE", true, "RECEIPT_ENGINE_RECHECK_UNAVAILABLE")
    await store.persistReceipt(attemptId, receipt)
  } catch (cause) {
    return storageFailure(cause)
  }
  const cleanup = await cleanupTaskWorldPiPod(store, dockerExecutable, attemptId, timeoutMs)
  const observed = await observeTaskWorldPiAttempt(store, attemptId, roots)
  return observed.kind === "failed" ? observed.failure : { kind: "concluded", cleanup }
}

/**
 * The one answer of a v5 attempt a run or a recovery could not conclude, given at each one's
 * boundary. A start intent (09 or 20) without both recorded stops (30 and 45), an unreadable
 * journal, or a retained pod resource may still spend. Where this call has authority, it probes
 * role-owned containers, stops any it observes running, and keeps them as evidence. A retryable
 * failure becomes `STOP_UNCONFIRMED` when the pod may run, a stop remains unknown, or a running
 * container was observed. Once both stops are recorded, or nothing may run, a retryable failure
 * follows the recorded conclusion state. Deterministic failures retain their code unless a
 * potentially owned stop remains unknown.
 */
async function unconcludedTaskWorldPi(
  store: DockerAttemptStore,
  attemptId: string,
  failure: DockerUnavailable | TaskWorldPiUnavailableResult,
  stop?: TaskWorldPiEmergencyStopInput,
): Promise<TaskWorldPiUnavailableResult> {
  const journal = await store.inspect(attemptId).catch(() => null)
  const started =
    journal === null || journal.startIntended || (journal.pod?.gatewayStartIntent ?? null) !== null
  const stopped =
    journal !== null &&
    journal.terminalObserved !== null &&
    (journal.pod?.gatewayTerminal ?? null) !== null
  const mayRun = started && !stopped
  if (
    stop?.expected !== undefined &&
    journal !== null &&
    !dockerRecoveryIdentityMatches(stop.expected, journal)
  ) {
    // The changed journal cannot grant new authority or IDs. The lock-held snapshot still
    // authorizes a guarded stop of its own containers before reporting storage corruption.
    const stopped = await stopOwnedTaskWorldPiContainers(stop)
    return stopped.pending || stopped.observedRunning
      ? unconcluded("STOP_UNCONFIRMED", "STORAGE_FAILED")
      : unavailable("STORAGE_FAILED", true)
  }
  const currentStop =
    stop?.expected === undefined || journal === null
      ? stop
      : {
          ...stop,
          containers: stop.containers.map((container) => ({
            ...container,
            ids: [
              ...container.ids,
              container.role === "candidate"
                ? (journal.container?.container_id ?? null)
                : (journal.pod?.gateway?.container_id ?? null),
            ],
            unrecordedPossible:
              container.unrecordedPossible === true ||
              (container.role === "candidate"
                ? journal.pod?.precreateCheck?.status === "matches_request"
                : journal.pod?.volume != null),
          })),
        }
  const shouldProbe =
    mayRun ||
    (currentStop !== undefined &&
      (currentStop.containers.some((container) => container.unrecordedPossible === true) ||
        journal?.container != null ||
        journal?.pod?.gateway != null ||
        journal?.pod?.volume != null))
  const stopResult =
    shouldProbe && currentStop !== undefined
      ? await stopOwnedTaskWorldPiContainers(currentStop)
      : { pending: false, observedRunning: false }
  const mayStillRun = mayRun || stopResult.pending || stopResult.observedRunning
  if (mayStillRun && stopResult.pending)
    return unconcluded("STOP_UNCONFIRMED", failure.detail ?? failure.code)
  if (!failure.retryable) return failure
  const detail = failure.detail ?? failure.code
  if (mayStillRun) return unconcluded("STOP_UNCONFIRMED", detail)
  return journal !== null && journal.terminalObserved !== null
    ? unconcluded("CONCLUSION_PENDING", detail)
    : failure
}

async function stopTaskWorldPiGateway(
  store: DockerAttemptStore,
  dockerExecutable: string,
  attemptId: string,
  timeoutMs: number,
): Promise<DockerUnavailable | null> {
  const { reservation, pod } = await inspectTaskWorldPi(store, attemptId)
  if (pod.gatewayTerminal !== null) return null
  let gatewayId = pod.gateway?.container_id ?? null
  if (gatewayId === null) {
    const discovered = await inspectContainer(
      dockerExecutable,
      reservation.gateway.container_name,
      timeoutMs,
    )
    if (discovered.kind === "unavailable")
      return retryableCause(discovered, "GATEWAY_INSPECT_UNAVAILABLE")
    if (!dockerDaemonSessionBindingValid()) return unavailable("DOCKER_UNAVAILABLE", true)
    // Only an exact same-name gateway can be journaled as `07`; anything else was never ours.
    if (discovered.kind === "missing")
      return pod.volume !== null ? unavailable("DOCKER_UNAVAILABLE", true) : null
    if (taskWorldPiOwnership(reservation, "gateway", discovered.state) !== "exact")
      return pod.volume !== null ? unavailable("DOCKER_UNAVAILABLE", true) : null
    await store.persistTaskWorldPiRecord(attemptId, {
      schema: "goppi.task_world_pi_gateway_created.v1",
      container_id: discovered.state.id,
      container_name: reservation.gateway.container_name,
      image_id: reservation.gateway.image_id,
    })
    gatewayId = discovered.state.id
  }
  const found = await inspectContainer(dockerExecutable, gatewayId, timeoutMs)
  if (found.kind === "unavailable") return retryableCause(found, "GATEWAY_INSPECT_UNAVAILABLE")
  if (!dockerDaemonSessionBindingValid()) return unavailable("DOCKER_UNAVAILABLE", true)
  let ownership: TaskWorldPiOwnership = "absent"
  let terminal: TaskWorldPiGatewayTerminal["state"] = "missing"
  let endDisposition: "observed_stopped" | "removed_now" | "already_missing" = "already_missing"
  let observed: DockerContainerState | null = null
  if (found.kind === "available") {
    const owned = taskWorldPiOwnership(reservation, "gateway", found.state, gatewayId)
    if (owned === "foreign") return unavailable("RESOURCE_OWNERSHIP_MISMATCH", false)
    ownership = owned
    // `45` follows only an observed end of the gateway, the pod's one route to a provider.
    const end = await endAttemptContainer({
      executable: dockerExecutable,
      id: gatewayId,
      timeoutMs,
      startRequested: pod.gatewayStartIntent !== null,
      observed: found,
    })
    if (end.kind === "unconfirmed")
      return unavailable("DOCKER_UNAVAILABLE", true, "GATEWAY_END_UNCONFIRMED")
    if (!dockerDaemonSessionBindingValid()) return unavailable("DOCKER_UNAVAILABLE", true)
    endDisposition = end.disposition
    observed = end.state
    // Docker reports no start time for a never-started container; record that observation.
    if (observed === null || observed.startedAt === null) terminal = "never_started"
    else if (pod.gatewayStartIntent === null)
      // It ran without this owner's start intent, so this attempt did not start it.
      return unavailable("RESOURCE_OWNERSHIP_MISMATCH", false, "GATEWAY_STARTED_WITHOUT_INTENT")
    else terminal = end.killedRunning ? "killed" : "exited_before_kill"
  }
  const ran = terminal === "killed" || terminal === "exited_before_kill"
  if (!(await confirmDockerDaemonSession(timeoutMs)))
    return unavailable("DOCKER_UNAVAILABLE", true, "GATEWAY_ENGINE_RECHECK_UNAVAILABLE")
  await store.persistTaskWorldPiRecord(attemptId, {
    schema: "goppi.task_world_pi_gateway_terminal.v2",
    container_id: gatewayId,
    state: terminal,
    ownership,
    end_disposition: endDisposition,
    exit_code: ran && observed !== null ? reportedExitCode(observed) : null,
    oom_killed: ran && observed !== null ? observed.oomKilled : false,
    observed_started_at: observed?.startedAt ?? null,
    observed_finished_at: ran ? (observed?.finishedAt ?? null) : null,
  })
  return null
}

async function collectTaskWorldPiLedger(
  store: DockerAttemptStore,
  dockerExecutable: string,
  attemptId: string,
  timeoutMs: number,
): Promise<DockerUnavailable | null> {
  const { reservation, pod } = await inspectTaskWorldPi(store, attemptId)
  if (pod.ledger !== null) return null
  if (pod.volume === null) {
    const discovered = await inspectTaskWorldPiVolume(dockerExecutable, reservation, timeoutMs)
    if (discovered === "unavailable")
      return unavailable("DOCKER_UNAVAILABLE", true, "LEDGER_VOLUME_INSPECT_UNAVAILABLE")
    if (discovered !== "owned") return null
    await store.persistTaskWorldPiRecord(attemptId, {
      schema: "goppi.task_world_pi_volume_created.v1",
      volume_name: reservation.volume_name,
    })
  }
  let attempt: TaskWorldPiLedgerAttempt = {
    kind: "sealed",
    outcome: { status: "absent", reason: "gateway_not_started" },
  }
  if (pod.gatewayStartIntent !== null) {
    // Bounded retries absorb a momentary daemon or CLI failure; only a deterministic outcome
    // is sealed, so a persistent transient failure leaves `46` for the next recovery.
    for (let index = 0; index < PI_LEDGER_ATTEMPTS; index += 1) {
      if (index > 0)
        await new Promise<void>((resolveDelay) =>
          setTimeout(resolveDelay, PI_LEDGER_RETRY_DELAY_MS * index),
        )
      const volume = await inspectTaskWorldPiVolume(dockerExecutable, reservation, timeoutMs)
      if (volume === "foreign") return unavailable("RESOURCE_OWNERSHIP_MISMATCH", false)
      attempt =
        volume === "unavailable"
          ? { kind: "transient", detail: "LEDGER_VOLUME_INSPECT_UNAVAILABLE" }
          : volume === "missing"
            ? { kind: "sealed", outcome: { status: "unavailable", reason: "volume_missing" } }
            : await readTaskWorldPiLedger(dockerExecutable, reservation, timeoutMs)
      if (attempt.kind === "sealed") break
    }
  }
  if (attempt.kind === "transient") return unavailable("DOCKER_UNAVAILABLE", true, attempt.detail)
  if (!(await confirmDockerDaemonSession(timeoutMs)))
    return unavailable("DOCKER_UNAVAILABLE", true, "LEDGER_ENGINE_RECHECK_UNAVAILABLE")
  if (reservation.request.profile === "pi_socket_v2") {
    const current = await inspectTaskWorldPi(store, attemptId)
    const exchange = current.pod.exchange
    if (exchange === null) return unavailable("STORAGE_FAILED", true, "EXCHANGE_RECORD_MISSING")
    const present = await store.readTaskWorldPiCandidateOutputCitation(attemptId)
    const candidateOutput =
      present ??
      ({
        artifact: "25-candidate-output.json",
        state: "missing",
        reason: current.snapshot.startIntended
          ? "output_unavailable_after_recovery"
          : "candidate_not_started",
        content_digest: null,
      } as const)
    await store.persistTaskWorldPiRecord(
      attemptId,
      sealTaskWorldPiLedgerRecord(reservation, {
        ...attempt.outcome,
        exchange: {
          artifact: "47-gateway-exchange.json",
          status: exchange.status,
          reason: exchange.reason,
          content_digest: exchange.content_digest,
        },
        candidate_output: candidateOutput,
      }),
    )
  } else {
    await store.persistTaskWorldPiRecord(
      attemptId,
      sealTaskWorldPiLedgerRecord(reservation, attempt.outcome),
    )
  }
  return null
}

async function collectTaskWorldPiExchange(
  store: DockerAttemptStore,
  dockerExecutable: string,
  attemptId: string,
  timeoutMs: number,
): Promise<DockerUnavailable | null> {
  const current = await inspectTaskWorldPi(store, attemptId)
  const { reservation, pod } = current
  if (pod.exchange !== null) return null
  let ledgerAttempt: TaskWorldPiLedgerAttempt = {
    kind: "sealed",
    outcome: { status: "absent", reason: "gateway_not_started" },
  }
  let exchangeAttempt:
    | Readonly<{ kind: "sealed"; collectorText: string }>
    | Readonly<{
        kind: "unavailable"
        reason: TaskWorldPiExchangeUnavailableReason
      }>
    | Readonly<{ kind: "transient"; detail: string }> = {
    kind: "sealed",
    collectorText: '{"slots":[]}',
  }
  if (pod.gatewayStartIntent !== null) {
    ledgerAttempt = await readTaskWorldPiLedger(dockerExecutable, reservation, timeoutMs)
    if (ledgerAttempt.kind === "transient")
      return unavailable("DOCKER_UNAVAILABLE", true, ledgerAttempt.detail)
    exchangeAttempt = await readTaskWorldPiExchangeManifest(
      dockerExecutable,
      reservation,
      timeoutMs,
    )
  }
  if (exchangeAttempt.kind === "transient")
    return unavailable("DOCKER_UNAVAILABLE", true, exchangeAttempt.detail)
  if (!(await confirmDockerDaemonSession(timeoutMs)))
    return unavailable("DOCKER_UNAVAILABLE", true, "EXCHANGE_ENGINE_RECHECK_UNAVAILABLE")
  const sealedLedger =
    ledgerAttempt.kind === "sealed"
      ? sealTaskWorldPiLedgerRecord(reservation, ledgerAttempt.outcome)
      : null
  const ledgerSupportsCollectedExchange =
    sealedLedger !== null &&
    ((pod.gatewayStartIntent === null &&
      sealedLedger.status === "absent" &&
      sealedLedger.reason === "gateway_not_started") ||
      (sealedLedger.status === "collected" &&
        sealedLedger.reason === null &&
        (sealedLedger.summary?.admitted ?? 0) > 0))
  let record = sealTaskWorldPiExchangeRecord(reservation, {
    status: "unavailable",
    reason: exchangeAttempt.kind === "unavailable" ? exchangeAttempt.reason : "collector_rejected",
  })
  if (exchangeAttempt.kind === "sealed" && ledgerSupportsCollectedExchange) {
    try {
      record = sealTaskWorldPiExchangeRecord(reservation, {
        status: "collected",
        collector_text: exchangeAttempt.collectorText,
        ledger: sealedLedger,
        gateway_terminal: pod.gatewayTerminal,
      })
    } catch (cause) {
      if (!(cause instanceof TypeError)) throw cause
    }
  }
  await store.persistTaskWorldPiRecord(attemptId, record)
  return null
}

async function readTaskWorldPiExchangeManifest(
  dockerExecutable: string,
  reservation: DockerReservationV5,
  timeoutMs: number,
): Promise<
  | Readonly<{ kind: "sealed"; collectorText: string }>
  | Readonly<{ kind: "unavailable"; reason: TaskWorldPiExchangeUnavailableReason }>
  | Readonly<{ kind: "transient"; detail: string }>
> {
  const leftover = await removeTaskWorldPiContainer(
    dockerExecutable,
    reservation,
    "collector",
    reservation.collector_name,
    timeoutMs,
  )
  if (leftover === "pending")
    return { kind: "transient", detail: "EXCHANGE_COLLECTOR_LEFTOVER_PENDING" }
  if (leftover === "foreign") return { kind: "unavailable", reason: "collector_rejected" }
  const created = await createOwnedContainer(
    dockerExecutable,
    reservation,
    "collector",
    taskWorldPiCollectorCreateArgv(
      reservation,
      roleLabelArgs(reservation, "collector"),
      "exchange",
    ),
    timeoutMs,
  )
  if (created.kind === "foreign") return { kind: "unavailable", reason: "collector_rejected" }
  if (created.kind !== "created")
    return { kind: "transient", detail: "EXCHANGE_COLLECTOR_CREATE_UNAVAILABLE" }
  try {
    const inspected = await inspectOwnedContainerConfig(
      dockerExecutable,
      reservation,
      "collector",
      created.id,
      timeoutMs,
    )
    if (inspected.kind === "unavailable")
      return { kind: "transient", detail: "EXCHANGE_COLLECTOR_INSPECT_UNAVAILABLE" }
    if (
      inspected.kind !== "inspected" ||
      !checkTaskWorldPiCollectorInspection(inspected.value, reservation, created.id, "exchange")
    )
      return { kind: "unavailable", reason: "collector_rejected" }
    const output = await runDockerCli({
      executable: dockerExecutable,
      argv: ["start", "--attach", created.id],
      timeoutMs,
      outputLimitBytes: TASK_WORLD_PI_EXCHANGE_TRANSPORT_MAX_BYTES,
    })
    const judged = taskWorldPiExchangeCollectorOutcome(taskWorldPiCollectorRun(output))
    return judged.kind === "collected" ? { kind: "sealed", collectorText: judged.text } : judged
  } finally {
    await removeTaskWorldPiContainer(
      dockerExecutable,
      reservation,
      "collector",
      created.id,
      timeoutMs,
    )
  }
}

/** The same labelled read-only collector serves the owner path and every recovery. */
async function readTaskWorldPiLedger(
  dockerExecutable: string,
  reservation: DockerReservationV5,
  timeoutMs: number,
): Promise<TaskWorldPiLedgerAttempt> {
  const transient = (detail: string): TaskWorldPiLedgerAttempt => ({ kind: "transient", detail })
  const sealed = (reason: TaskWorldPiLedgerUnavailableReason): TaskWorldPiLedgerAttempt => ({
    kind: "sealed",
    outcome: { status: "unavailable", reason },
  })
  const leftover = await removeTaskWorldPiContainer(
    dockerExecutable,
    reservation,
    "collector",
    reservation.collector_name,
    timeoutMs,
  )
  if (leftover === "pending") return transient("LEDGER_COLLECTOR_LEFTOVER_PENDING")
  if (leftover === "foreign") return sealed("collector_rejected")
  const created = await createOwnedContainer(
    dockerExecutable,
    reservation,
    "collector",
    taskWorldPiCollectorCreateArgv(reservation, roleLabelArgs(reservation, "collector")),
    timeoutMs,
  )
  if (created.kind === "foreign") return sealed("collector_rejected")
  if (created.kind !== "created") return transient("LEDGER_COLLECTOR_CREATE_UNAVAILABLE")
  try {
    const inspected = await inspectOwnedContainerConfig(
      dockerExecutable,
      reservation,
      "collector",
      created.id,
      timeoutMs,
    )
    if (inspected.kind === "unavailable") return transient("LEDGER_COLLECTOR_INSPECT_UNAVAILABLE")
    if (
      inspected.kind !== "inspected" ||
      !checkTaskWorldPiCollectorInspection(inspected.value, reservation, created.id)
    )
      return sealed("collector_rejected")
    const limit = reservation.request.limits.gateway.output_bytes
    const output = await runDockerCli({
      executable: dockerExecutable,
      argv: ["start", "--attach", created.id],
      timeoutMs,
      outputLimitBytes: Math.ceil(limit / 3) * 4 + 1_024,
    })
    const judged = taskWorldPiLedgerCollectorOutcome(taskWorldPiCollectorRun(output), limit)
    if (judged.kind === "transient") return transient(judged.detail)
    if (judged.kind === "unavailable") return sealed(judged.reason)
    return {
      kind: "sealed",
      outcome:
        judged.kind === "absent"
          ? { status: "absent", reason: "ledger_missing" }
          : { status: "collected", text: judged.text },
    }
  } finally {
    await removeTaskWorldPiContainer(
      dockerExecutable,
      reservation,
      "collector",
      created.id,
      timeoutMs,
    )
  }
}

async function cleanupTaskWorldPiPod(
  store: DockerAttemptStore,
  dockerExecutable: string,
  attemptId: string,
  timeoutMs: number,
): Promise<DockerCleanupState> {
  try {
    const first = await inspectTaskWorldPi(store, attemptId)
    const { reservation, pod } = first
    if (first.snapshot.receipt === null) return "pending"
    if (!pod.candidateCleaned) {
      const container = first.snapshot.container
      if (container !== null)
        await cleanupTaskWorldPiCandidate(
          store,
          dockerExecutable,
          reservation,
          container.container_id,
          timeoutMs,
        )
      else {
        const leftover = await removeTaskWorldPiContainer(
          dockerExecutable,
          reservation,
          "candidate",
          reservation.container_name,
          timeoutMs,
        )
        if (leftover !== "pending" && dockerDaemonSessionBindingValid())
          await store.persistCleanup(attemptId, null)
      }
    }
    if (pod.gatewayCleanup === null) {
      const gatewayId = pod.gateway?.container_id ?? null
      const terminalDisposition =
        pod.gatewayTerminal?.schema === "goppi.task_world_pi_gateway_terminal.v2" &&
        pod.gatewayTerminal.end_disposition !== "observed_stopped"
          ? pod.gatewayTerminal
          : null
      const removed =
        gatewayId === null
          ? ({ kind: "not_created" } as const)
          : terminalDisposition !== null
            ? ({
                kind:
                  terminalDisposition.end_disposition === "removed_now"
                    ? "removed_now"
                    : "already_missing",
                ownership: terminalDisposition.ownership,
                source: "terminal" as const,
              } as const)
            : await removeTaskWorldPiContainerWithDisposition(
                dockerExecutable,
                reservation,
                "gateway",
                gatewayId,
                timeoutMs,
              )
      if (
        removed.kind !== "pending" &&
        removed.kind !== "foreign" &&
        dockerDaemonSessionBindingValid()
      )
        await store.persistTaskWorldPiRecord(attemptId, {
          schema: "goppi.task_world_pi_gateway_cleaned.v2",
          container_id: gatewayId,
          disposition: removed.kind,
          ownership: "ownership" in removed ? removed.ownership : "absent",
          source: "source" in removed ? removed.source : "cleanup",
        })
    }
    const collector = await removeTaskWorldPiContainer(
      dockerExecutable,
      reservation,
      "collector",
      reservation.collector_name,
      timeoutMs,
    )
    if (!dockerDaemonSessionBindingValid()) return "pending"
    const current = (await inspectTaskWorldPi(store, attemptId)).pod
    if (
      current.volumeRemoval === null &&
      current.candidateCleaned &&
      current.gatewayCleanup !== null &&
      collector !== "pending"
    ) {
      const state = await taskWorldPiVolumeDisposition(
        dockerExecutable,
        reservation,
        current,
        timeoutMs,
      )
      if (state !== null && dockerDaemonSessionBindingValid())
        await store.persistTaskWorldPiRecord(attemptId, {
          schema: "goppi.task_world_pi_volume_removed.v1",
          volume_name: reservation.volume_name,
          state,
        })
    }
    return (await store.inspect(attemptId))?.cleanup ?? "pending"
  } catch {
    return "pending"
  }
}

/** Removes the journaled candidate; label-only ownership is recorded instead of blocking. */
async function cleanupTaskWorldPiCandidate(
  store: DockerAttemptStore,
  dockerExecutable: string,
  reservation: DockerReservationV5,
  containerId: string,
  timeoutMs: number,
): Promise<void> {
  const attemptId = reservation.attempt_id
  const inspected = await inspectContainer(dockerExecutable, containerId, timeoutMs)
  if (inspected.kind === "unavailable" || !dockerDaemonSessionBindingValid()) return
  if (inspected.kind === "available") {
    const ownership = taskWorldPiOwnership(reservation, "candidate", inspected.state, containerId)
    if (ownership === "foreign") return
    if (ownership === "labels_only")
      await store.persistTaskWorldPiRecord(attemptId, {
        schema: "goppi.task_world_pi_candidate_ownership.v1",
        container_id: containerId,
        ownership: "labels_only",
      })
    if (!(await removeContainer(dockerExecutable, containerId, timeoutMs))) return
    if (!dockerDaemonSessionBindingValid()) return
  }
  await store.persistCleanup(attemptId, containerId)
}

/** A sealed ledger failure keeps the volume for the operator; this is terminal, not pending. */
async function taskWorldPiVolumeDisposition(
  dockerExecutable: string,
  reservation: DockerReservationV5,
  pod: TaskWorldPiPodJournal,
  timeoutMs: number,
): Promise<TaskWorldPiVolumeRemoval["state"] | null> {
  if (pod.volume === null) return "not_created"
  if (pod.ledger === null) return null
  if (reservation.request.profile === "pi_socket_v2" && pod.exchange === null) return null
  if (pod.exchange?.status === "unavailable") return "retained_for_operator"
  if (pod.ledger.status === "unavailable")
    return pod.ledger.reason === "volume_missing" ? "missing" : "retained_for_operator"
  const volume = await inspectTaskWorldPiVolume(dockerExecutable, reservation, timeoutMs)
  if (volume === "missing") return "missing"
  if (volume !== "owned") return null
  const removed = await runDockerCli({
    executable: dockerExecutable,
    argv: ["volume", "rm", reservation.volume_name],
    timeoutMs,
    outputLimitBytes: PREFLIGHT_OUTPUT_LIMIT,
  })
  if (removed.kind === "completed" && removed.exitCode === 0) return "removed"
  return dockerTargetAbsent(removed, "volume") ? "missing" : null
}

/** What became of the `60` delta in one call; `failed` carries the failure for the boundary. */
type TaskWorldPiObservationState =
  | Readonly<{ kind: "published" | "present" | "not_ready" | "not_derivable" }>
  | Readonly<{ kind: "failed"; failure: DockerUnavailable }>

/**
 * Derives and publishes `60` once the pod is stopped and removed. A scan failure is sealed into
 * it. A publication that fails is a retryable failure (`OBSERVATION_*`), and a later recovery
 * publishes the same delta from the same journal; reading an existing `60` follows
 * `readTaskWorldPiDelta`.
 */
async function observeTaskWorldPiAttempt(
  store: DockerAttemptStore,
  attemptId: string,
  roots: TaskWorldPiRoots | undefined,
): Promise<TaskWorldPiObservationState> {
  if (roots === undefined) return { kind: "not_derivable" }
  const pending = (cause: unknown): TaskWorldPiObservationState => ({
    kind: "failed",
    failure: unavailable("STORAGE_FAILED", true, `OBSERVATION_${failureDetail(cause)}`),
  })
  let snapshot: DockerAttemptSnapshot | null
  try {
    snapshot = await store.inspect(attemptId)
  } catch (cause) {
    return pending(cause)
  }
  if (
    snapshot?.reservation.schema !== "goppi.docker_attempt_reservation.v5" ||
    snapshot.receipt === null ||
    snapshot.pod?.candidateCleaned !== true ||
    snapshot.pod.gatewayCleanup === null
  )
    return { kind: "not_ready" }
  const present = await readTaskWorldPiDelta(store, attemptId)
  if (present === true) return { kind: "present" }
  if (present !== false) return { kind: "failed", failure: present }
  const workspace = snapshot.reservation.request.workspace
  const before = currentDirectoryIdentity(workspace.canonical_path)
  let scan: readonly TaskWorldBaseFile[] | TaskWorldPiScanFailure = "workspace_invalid"
  if (before?.dev === workspace.identity.dev && before.ino === workspace.identity.ino) {
    try {
      scan = scanTaskWorldWorkspace(workspace.canonical_path).files
    } catch (cause) {
      scan = cause instanceof TaskWorldWorkspaceReadError ? cause.code : "workspace_read_failed"
    }
  }
  // The scanned directory must still be the reserved inode after the read.
  const after = currentDirectoryIdentity(workspace.canonical_path)
  try {
    await store.persistTaskWorldPiObservation(
      attemptId,
      sealTaskWorldPiAttemptObservation(snapshot, {
        identity: after,
        scan:
          after?.dev === before?.dev && after?.ino === before?.ino ? scan : "workspace_read_failed",
      }),
    )
  } catch (cause) {
    return pending(cause)
  }
  return { kind: "published" }
}

async function taskWorldPiPrecreateCheck(
  roots: TaskWorldPiRoots,
  request: TaskWorldPiDockerRequestV5,
  options: TaskWorldPiExecutionOptions,
  timeoutMs: number,
): Promise<TaskWorldPiPrecreateCheck> {
  const schema = "goppi.task_world_pi_precreate_checked.v1" as const
  const sourceError = await taskWorldPiSourceError(roots, request)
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
 * Runs the caller's mandatory policy/claim recheck within the CLI budget. Only `true` confirms;
 * the callback's signal is aborted once its answer is no longer awaited.
 */
export async function confirmTaskWorldPiBinding(
  options: Pick<TaskWorldPiExecutionOptions, "confirmBinding" | "signal">,
  timeoutMs: number,
): Promise<TaskWorldPiBindingCheck> {
  const confirm = options.confirmBinding
  if (typeof confirm !== "function") return "not_supplied"
  const outer = options.signal
  if (outer?.aborted) return "caller_aborted"
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    return await new Promise<TaskWorldPiBindingCheck>((resolveBinding) => {
      timer = setTimeout(() => resolveBinding("caller_timeout"), timeoutMs)
      onAbort = () => resolveBinding("caller_aborted")
      outer?.addEventListener("abort", onAbort, { once: true })
      Promise.resolve()
        .then(() => confirm(controller.signal))
        .then(
          (confirmed) =>
            resolveBinding(confirmed === true ? "caller_confirmed" : "caller_rejected"),
          () => resolveBinding("caller_error"),
        )
    })
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (onAbort !== undefined) outer?.removeEventListener("abort", onAbort)
    controller.abort()
  }
}

/** Reuses the v3 workspace source check and adds the two-file controls directory. */
async function taskWorldPiSourceError(
  roots: TaskWorldPiRoots,
  request: TaskWorldPiDockerRequestV5,
): Promise<"WORKSPACE_SOURCE_INVALID" | "CONTROLS_SOURCE_INVALID" | null> {
  if (
    !validTaskWorldWorkspaceSource(
      roots,
      {
        attempt_id: request.attempt_id,
        user: request.candidate.user,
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

function currentDirectoryIdentity(path: string): Readonly<{ dev: string; ino: string }> | null {
  try {
    const stats = lstatSync(path, { bigint: true })
    return stats.isDirectory() && !stats.isSymbolicLink()
      ? { dev: stats.dev.toString(), ino: stats.ino.toString() }
      : null
  } catch {
    return null
  }
}

async function inspectTaskWorldPi(
  store: DockerAttemptStore,
  attemptId: string,
): Promise<
  Readonly<{
    snapshot: DockerAttemptSnapshot
    reservation: DockerReservationV5
    pod: TaskWorldPiPodJournal
  }>
> {
  const snapshot = await store.inspect(attemptId)
  if (snapshot?.reservation.schema !== "goppi.docker_attempt_reservation.v5" || !snapshot.pod)
    throw new TypeError("DOCKER_TASK_WORLD_PI_JOURNAL_MISSING")
  return { snapshot, reservation: snapshot.reservation, pod: snapshot.pod }
}

function roleLabelArgs(reservation: DockerReservationV5, role: TaskWorldPiRole): string[] {
  return ownedLabelArgs(
    reservation.attempt_id,
    reservation.request_digest,
    reservation.owner.instance_id,
    reservation.project_scope_id,
    role,
  )
}

/**
 * `exact`: the reserved name, image, role and labels. `labels_only`: every attempt label, the
 * owner instance and the role match but the name or image does not (for example a rename);
 * cleanup still proceeds and records it. Anything else is `foreign` and is never touched.
 */
function taskWorldPiOwnership(
  reservation: DockerReservationV5,
  role: TaskWorldPiContainerRole,
  state: DockerContainerState,
  expectedContainerId?: string,
): "exact" | "labels_only" | "foreign" {
  if (expectedContainerId !== undefined && state.id !== expectedContainerId) return "foreign"
  if (!ownedLabels(reservation, state.labels) || state.labels[LABEL_ROLE] !== role) return "foreign"
  return matchesAttemptContainer(reservation, state, {
    name:
      role === "candidate"
        ? reservation.container_name
        : role === "gateway"
          ? reservation.gateway.container_name
          : reservation.collector_name,
    imageId: role === "candidate" ? reservation.image_id : reservation.gateway.image_id,
    role,
  })
    ? "exact"
    : "labels_only"
}

/**
 * Creates by fixed name; a failed CLI call is reconciled by inspecting that name.
 * Unlike v1-v4 `reconcileCreateFailure`, which concludes the attempt, an exact match is adopted.
 */
async function createOwnedContainer(
  dockerExecutable: string,
  reservation: DockerReservationV5,
  role: TaskWorldPiContainerRole,
  argv: readonly string[],
  timeoutMs: number,
  environment: Readonly<Record<string, string>> = {},
): Promise<
  | Readonly<{ kind: "created"; id: string }>
  | Readonly<{ kind: "foreign" | "missing" | "unavailable"; refusal: DockerCreateRefusal }>
> {
  const created = await runDockerCli({
    executable: dockerExecutable,
    argv,
    timeoutMs,
    outputLimitBytes: PREFLIGHT_OUTPUT_LIMIT,
    environment,
  })
  const id =
    created.kind === "completed" && created.exitCode === 0
      ? (created.stdout.exactText()?.trim() ?? "")
      : ""
  if (/^[a-f0-9]{12,64}$/.test(id)) return { kind: "created", id }
  const refusal = classifyDockerCreateRefusal(created)
  const name = argv[argv.indexOf("--name") + 1] ?? ""
  const discovered = await inspectContainer(dockerExecutable, name, timeoutMs)
  if (discovered.kind !== "available") return { kind: discovered.kind, refusal }
  return taskWorldPiOwnership(reservation, role, discovered.state) === "exact"
    ? { kind: "created", id: discovered.state.id }
    : { kind: "foreign", refusal }
}

/** Configuration checks require exact ownership of a container this owner just created. */
async function inspectOwnedContainerConfig(
  dockerExecutable: string,
  reservation: DockerReservationV5,
  role: TaskWorldPiContainerRole,
  containerId: string,
  timeoutMs: number,
): Promise<
  Readonly<{ kind: "inspected"; value: unknown }> | Readonly<{ kind: "not_owned" | "unavailable" }>
> {
  const owned = await inspectContainer(dockerExecutable, containerId, timeoutMs)
  if (owned.kind !== "available") return { kind: "unavailable" }
  if (taskWorldPiOwnership(reservation, role, owned.state, containerId) !== "exact")
    return { kind: "not_owned" }
  const inspected = await runDockerCli({
    executable: dockerExecutable,
    argv: ["container", "inspect", containerId],
    timeoutMs,
    outputLimitBytes: PREFLIGHT_OUTPUT_LIMIT,
  })
  if (inspected.kind !== "completed" || inspected.exitCode !== 0) return { kind: "unavailable" }
  try {
    return { kind: "inspected", value: inspected.stdout.json() }
  } catch {
    return { kind: "not_owned" }
  }
}

function inspectionRefusal(kind: "not_owned" | "unavailable"): DockerErrorCode {
  return kind === "not_owned" ? "RESOURCE_OWNERSHIP_MISMATCH" : "DOCKER_UNAVAILABLE"
}

/** Unlike v1-v4 `cleanupContainer`, reports the role ownership it removed and journals nothing. */
async function removeTaskWorldPiContainer(
  dockerExecutable: string,
  reservation: DockerReservationV5,
  role: TaskWorldPiContainerRole,
  idOrName: string,
  timeoutMs: number,
): Promise<"removed" | "removed_labels_only" | "missing" | "foreign" | "pending"> {
  const removed = await removeTaskWorldPiContainerWithDisposition(
    dockerExecutable,
    reservation,
    role,
    idOrName,
    timeoutMs,
  )
  if (removed.kind === "removed_now")
    return removed.ownership === "exact" ? "removed" : "removed_labels_only"
  if (removed.kind === "already_missing") return "missing"
  return removed.kind
}

async function removeTaskWorldPiContainerWithDisposition(
  dockerExecutable: string,
  reservation: DockerReservationV5,
  role: TaskWorldPiContainerRole,
  idOrName: string,
  timeoutMs: number,
): Promise<
  | Readonly<{ kind: "removed_now"; ownership: "exact" | "labels_only" }>
  | Readonly<{ kind: "already_missing"; ownership: "absent" }>
  | Readonly<{ kind: "foreign" | "pending" }>
> {
  const inspected = await inspectContainer(dockerExecutable, idOrName, timeoutMs)
  if (inspected.kind === "unavailable") return { kind: "pending" }
  if (inspected.kind === "missing") return { kind: "already_missing", ownership: "absent" }
  const ownership = taskWorldPiOwnership(reservation, role, inspected.state)
  if (ownership === "foreign") return { kind: "foreign" }
  const removed = await removeContainerWithDisposition(
    dockerExecutable,
    inspected.state.id,
    timeoutMs,
  )
  if (removed === "already_missing") return { kind: "already_missing", ownership: "absent" }
  if (removed !== "removed_now") return { kind: "pending" }
  return { kind: "removed_now", ownership }
}

async function stopOwnedTaskWorldPiContainers(
  input: TaskWorldPiEmergencyStopInput,
): Promise<Readonly<{ pending: boolean; observedRunning: boolean }>> {
  const outcomes: TaskWorldPiStopObservation[] = []
  for (const container of input.containers)
    outcomes.push(await stopOneTaskWorldPiRole(input, container))
  return {
    pending: outcomes.some((result) => result.outcome === "unknown"),
    observedRunning: outcomes.some((result) => result.observedRunning),
  }
}

type TaskWorldPiStopOutcome = "confirmed_stopped_or_absent" | "foreign" | "unknown"
type TaskWorldPiStopObservation = Readonly<{
  outcome: TaskWorldPiStopOutcome
  observedRunning: boolean
}>

async function stopOneTaskWorldPiRole(
  input: TaskWorldPiEmergencyStopInput,
  container: TaskWorldPiEmergencyStopAuthority["containers"][number],
): Promise<TaskWorldPiStopObservation> {
  const attempted = new Set<string>()
  const unresolved = new Set<string>()
  if (container.unrecordedPossible && container.ids.every((id) => id === null))
    unresolved.add("unrecorded_without_locator")
  let foreign = false
  let observedRunning = false
  let discoveredId: string | null = null
  let discoveryUsed = false
  const name =
    container.role === "candidate"
      ? input.reservation.container_name
      : input.reservation.gateway.container_name
  const confirm = (state: DockerContainerState): void => {
    unresolved.delete(state.id)
    if (state.name === name) {
      unresolved.delete(name)
    }
  }
  const references = [...new Set([...container.ids, name])].filter(
    (reference): reference is string => reference !== null,
  )
  let nextReference = 0
  while (
    nextReference < references.length ||
    (!discoveryUsed && unresolved.has("unrecorded_without_locator"))
  ) {
    if (nextReference === references.length) {
      discoveryUsed = true
      const found = await discoverOwnedPiContainer({
        executable: input.dockerExecutable,
        reservation: input.reservation,
        role: container.role,
        timeoutMs: input.timeoutMs,
      })
      if (found.kind === "singleton") {
        discoveredId = found.id
        references.push(found.id)
      }
      continue
    }
    const reference = references[nextReference++]
    if (reference === undefined) break
    const discovered = reference === discoveredId
    const expectedImageId =
      container.role === "candidate"
        ? input.reservation.image_id
        : input.reservation.gateway.image_id
    const inspected = await inspectContainer(input.dockerExecutable, reference, input.timeoutMs)
    if (inspected.kind === "unavailable") {
      unresolved.add(reference)
      continue
    }
    if (inspected.kind === "missing") continue
    const ownership = taskWorldPiOwnership(
      input.reservation,
      container.role,
      inspected.state,
      discovered || container.ids.includes(reference) ? reference : undefined,
    )
    if (ownership === "foreign" || (discovered && inspected.state.imageId !== expectedImageId)) {
      foreign = true
      unresolved.delete(inspected.state.id)
      if (inspected.state.name === name) {
        unresolved.delete(name)
      }
      continue
    }
    unresolved.delete("unrecorded_without_locator")
    observedRunning ||= inspected.state.running
    const final =
      reference === inspected.state.id
        ? inspected
        : await inspectContainer(input.dockerExecutable, inspected.state.id, input.timeoutMs)
    if (final.kind === "missing") {
      confirm(inspected.state)
      continue
    }
    if (
      final.kind === "unavailable" ||
      final.state.id !== inspected.state.id ||
      (discovered && final.state.imageId !== expectedImageId) ||
      taskWorldPiOwnership(input.reservation, container.role, final.state) === "foreign"
    ) {
      unresolved.add(inspected.state.id)
      continue
    }
    if (!final.state.running) {
      confirm(final.state)
      continue
    }
    observedRunning = true
    if (attempted.has(final.state.id)) {
      unresolved.add(final.state.id)
      continue
    }
    attempted.add(final.state.id)
    await killOwnedContainer(input.dockerExecutable, final.state.id, input.timeoutMs)
    const ended = await inspectContainer(input.dockerExecutable, final.state.id, input.timeoutMs)
    if (ended.kind === "missing") {
      confirm(final.state)
    } else if (
      ended.kind === "available" &&
      ended.state.id === final.state.id &&
      !ended.state.running &&
      (!discovered || ended.state.imageId === expectedImageId) &&
      taskWorldPiOwnership(input.reservation, container.role, ended.state) !== "foreign"
    ) {
      confirm(ended.state)
    } else {
      unresolved.add(final.state.id)
    }
  }
  return {
    outcome: unresolved.size > 0 ? "unknown" : foreign ? "foreign" : "confirmed_stopped_or_absent",
    observedRunning,
  }
}

/** `docker volume create` silently reuses an existing name, so ownership is read back. */
async function createTaskWorldPiVolume(
  dockerExecutable: string,
  reservation: DockerReservationV5,
  timeoutMs: number,
): Promise<"owned" | "foreign" | "missing" | "unavailable"> {
  await runDockerCli({
    executable: dockerExecutable,
    argv: ["volume", "create", ...roleLabelArgs(reservation, "socket"), reservation.volume_name],
    timeoutMs,
    outputLimitBytes: PREFLIGHT_OUTPUT_LIMIT,
  })
  return inspectTaskWorldPiVolume(dockerExecutable, reservation, timeoutMs)
}

async function inspectTaskWorldPiVolume(
  dockerExecutable: string,
  reservation: DockerReservationV5,
  timeoutMs: number,
): Promise<"owned" | "foreign" | "missing" | "unavailable"> {
  const result = await runDockerCli({
    executable: dockerExecutable,
    argv: ["volume", "inspect", reservation.volume_name],
    timeoutMs,
    outputLimitBytes: PREFLIGHT_OUTPUT_LIMIT,
  })
  if (dockerTargetAbsent(result, "volume")) return "missing"
  if (result.kind !== "completed" || result.exitCode !== 0) return "unavailable"
  try {
    const values = result.stdout.json()
    const value = Array.isArray(values) && values.length === 1 ? values[0] : undefined
    const labels = isRecord(value) ? value["Labels"] : undefined
    const expected = {
      [LABEL_MANAGED]: "true",
      [LABEL_ATTEMPT]: reservation.attempt_id,
      [LABEL_REQUEST]: reservation.request_digest,
      [LABEL_OWNER]: reservation.owner.instance_id,
      [LABEL_PROJECT]: reservation.project_scope_id,
      [LABEL_ROLE]: "socket",
    }
    return isRecord(value) &&
      value["Name"] === reservation.volume_name &&
      value["Driver"] === "local" &&
      canonicalJson(labels) === canonicalJson(expected)
      ? "owned"
      : "foreign"
  } catch {
    return "foreign"
  }
}

async function waitForTaskWorldPiGateway(
  dockerExecutable: string,
  gatewayId: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline && signal?.aborted !== true) {
    const logs = await runDockerCli({
      executable: dockerExecutable,
      argv: ["logs", gatewayId],
      timeoutMs: Math.max(1, deadline - Date.now()),
      outputLimitBytes: 64 * 1024,
    })
    if (
      logs.kind === "completed" &&
      logs.exitCode === 0 &&
      logs.stdout.exactText()?.split("\n").includes(TASK_WORLD_PI_GATEWAY_READY)
    )
      return true
    const state = await inspectContainer(dockerExecutable, gatewayId, timeoutMs)
    if (state.kind !== "available" || !state.state.running) return false
    await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 100))
  }
  return false
}

/** A v5 pod's own retryable conclusion answer, which no v1-v4 run gives. */
function unconcluded(
  code: "STOP_UNCONFIRMED" | "CONCLUSION_PENDING",
  detail: string,
): TaskWorldPiUnavailableResult {
  return { kind: "unavailable", code, retryable: true, detail }
}

/** Names the cause of a retryable Docker failure, which an unconcluded attempt keeps as detail. */
function retryableCause(failure: DockerUnavailable, detail: string): DockerUnavailable {
  return failure.retryable ? unavailable(failure.code, true, detail) : failure
}
