import { createHash } from "node:crypto"
import { lstatSync, realpathSync } from "node:fs"
import { lstat } from "node:fs/promises"
import { dirname, isAbsolute, join, resolve, sep } from "node:path"

import { canonicalJson } from "../content-addressing/canonical-json.js"
import { parseUtf8Json } from "../content-addressing/exact-utf8.js"
import { storageFailureMayClear } from "../project/errors.js"
import { openNonBlockingNoFollow, readFileAtMost } from "../project/file-descriptors.js"
import { type CapturedOutput, NO_OUTPUT } from "./captured-stream.js"
import {
  captureDockerDaemonSession,
  confirmDockerDaemonSession,
  type DockerCliResult,
  dockerDaemonSessionBindingValid,
  resolveDockerExecutable,
  resumeDockerDaemonSession,
  runDockerCli,
  withDockerDaemonSession,
} from "./docker-cli.js"
import {
  containerStarted,
  createReceipt,
  DOCKER_CREATE_WITHOUT_PULL,
  type DockerContainerState,
  type DockerImageIdentity,
  type DockerStartWithheld,
  type DockerUnavailable,
  endAttemptContainer,
  inspectContainer,
  isRecord,
  killOwnedContainer,
  matchesAttemptContainer,
  ownedLabelArgs,
  PREFLIGHT_OUTPUT_LIMIT,
  processOutcome,
  recorded,
  releaseRecovery,
  releaseUncommitted,
  removeContainer,
  removeContainerWithDisposition,
  runAttachedStart,
  storageFailureDetail,
  unavailable,
} from "./docker-container-ops.js"
import {
  DOCKER_CREATE_UNRESOLVED_DETAIL,
  type DockerCleanupState,
  type DockerContainerCreate,
  type DockerErrorCode,
  type DockerExecutionOptions,
  type DockerProcessObservation,
  type DockerProcessReceipt,
  type DockerProcessRequest,
  type DockerRecoveryResult,
  type DockerTerminalReason,
  isSafeDockerAttemptId,
  type TaskWorldCalibrationObservation,
  type TaskWorldDockerExecutor,
  type TaskWorldDockerRequestV3,
  type TaskWorldDockerRequestV4,
  taskWorldBaseInventoryDigest,
  validateDockerProcessRequest,
  validateTaskWorldDockerRequestV3,
  validateTaskWorldDockerRequestV4,
} from "./docker-contracts.js"
import type {
  TaskWorldPiLiveDockerExecutor,
  TaskWorldPiLiveTestPrograms,
} from "./docker-pi-live-contracts.js"
import {
  executeTaskWorldPiLivePod,
  recoverTaskWorldPiLivePod,
  type TaskWorldPiLivePodContext,
} from "./docker-pi-live-pod-owner.js"
import { executeTaskWorldPiPod, recoverTaskWorldPiPod } from "./docker-pi-pod-owner.js"
import { validateDockerHarnessSnapshot } from "./docker-snapshot.js"
import {
  calibrationInputStatus,
  createDockerAttemptStore,
  DOCKER_UNSTARTED_CODE,
  type DockerAttemptSnapshot,
  type DockerAttemptStore,
  type DockerAttemptStoreTestOptions,
  type DockerContainerCheckpoint,
  type DockerReservation,
  type DockerReservationEnvelope,
  type DockerRunObservedState,
  type DockerUnstartedCause,
  dockerAttemptSettled,
  dockerContainerName,
  dockerJournalAllowsPreMountUnknown,
  dockerJournalReadsReceiptBeforeRecovery,
  dockerJournalRequiresRunObservation,
  dockerJournalUsesBoundRecovery,
  dockerRecoveryAuthority,
  dockerSnapshotHasFinalPreMountUnknown,
  inputCheckExpected,
  openDockerAttemptReader,
  PROCESS_HOST,
  sealTaskWorldCalibrationInputCheck,
  sealTaskWorldCalibrationMountCheckpoint,
  sealTaskWorldMountCheckpoint,
  type TaskWorldCalibrationMountCheckpoint,
  type TaskWorldMountCheckpoint,
} from "./docker-store.js"
import {
  admitDockerUserNamespace,
  dockerContainerUserText,
  requestDockerUserNamespace,
} from "./docker-user-namespace.js"
import {
  sameCalibrationTestFile,
  validTaskWorldWorkspaceSource,
} from "./docker-workspace-source.js"
import { scanTaskWorldWorkspace } from "./task-world-workspace-reader.js"

type AnyDockerRequest = DockerProcessRequest | TaskWorldDockerRequestV3 | TaskWorldDockerRequestV4
type DockerContainerInspection = Awaited<ReturnType<typeof inspectContainer>>
type V12CreateRecovery =
  | Readonly<{
      kind: "ready"
      containerId: string
      containerCreate?: DockerContainerCreate
      preStartElapsedMs?: number
    }>
  | Readonly<{
      kind: "failed"
      created: DockerCliResult
      discovered: Exclude<DockerContainerInspection, { kind: "unavailable" }>
      containerCreate?: DockerContainerCreate
    }>
  | Readonly<{ kind: "unavailable"; result: DockerUnavailable }>

const LATE_CREATE_REGISTRATION_INSPECTIONS = 2

function unresolvedCreateResult(): DockerUnavailable {
  return unavailable("DOCKER_UNAVAILABLE", true, DOCKER_CREATE_UNRESOLVED_DETAIL)
}

function hasAmbiguousDockerCreateHistory(snapshot: DockerAttemptSnapshot): boolean {
  return snapshot.containerCreateOutcome?.calls === 2 || snapshot.containerCreateIntents.length > 1
}

export function createLocalDockerExecutor(input: {
  readonly projectRoot: string
  readonly dockerExecutable: string
  readonly workspaceRoot?: string
  /** @internal Test-only attempt-store fault/interleaving boundaries. */
  readonly dockerAttemptStoreTestOptions?: DockerAttemptStoreTestOptions
  /**
   * @internal The live pod owner's test profile for application tests; production wiring never
   * sets it.
   */
  readonly liveTestPrograms?: TaskWorldPiLiveTestPrograms
}): TaskWorldDockerExecutor & TaskWorldPiLiveDockerExecutor {
  const executable = resolveDockerExecutable(input.dockerExecutable)
  let storePromise: Promise<DockerAttemptStore> | undefined
  const getStore = (): Promise<DockerAttemptStore> => {
    if (storePromise !== undefined) return storePromise
    const opening = createDockerAttemptStore(
      input.projectRoot,
      input.dockerAttemptStoreTestOptions,
    ).catch((cause: unknown) => {
      if (storePromise === opening) storePromise = undefined
      throw cause
    })
    storePromise = opening
    return opening
  }
  const retainedAttempt = async (
    attemptId: string,
  ): Promise<
    | Readonly<{ kind: "absent" }>
    | Readonly<{ kind: "existing"; snapshot: DockerAttemptSnapshot }>
    | Readonly<{ kind: "failed" }>
  > => {
    try {
      const snapshot = await (await openDockerAttemptReader(input.projectRoot)).inspect(attemptId)
      return snapshot === null ? { kind: "absent" } : { kind: "existing", snapshot }
    } catch {
      return { kind: "failed" }
    }
  }
  // v5 pods share this store and executable; their flow is owned by `docker-pi-pod-owner`.
  const piPod = { getStore, executable, roots: input }
  const livePod: TaskWorldPiLivePodContext =
    input.liveTestPrograms === undefined
      ? piPod
      : { ...piPod, testPrograms: input.liveTestPrograms }
  return Object.freeze({
    execute: async (request, options) => {
      const validated = validateDockerProcessRequest(request)
      if (!validated.ok) return unavailable(validated.code, false)
      if (
        validated.request.schema === "goppi.docker_process_request.v1" &&
        options?.privateEnvironment !== undefined
      )
        return unavailable("INVALID_REQUEST", false)

      const retained = await retainedAttempt(validated.request.attempt_id)
      if (retained.kind === "failed") return unavailable("STORAGE_FAILED", true)
      if (retained.kind === "existing") {
        if (retained.snapshot.reservation.request_digest !== validated.requestDigest)
          return unavailable("ATTEMPT_CONFLICT", false)
        if (retained.snapshot.receipt !== null)
          return recorded(retained.snapshot.receipt, retained.snapshot.cleanup)
        return unavailable("ATTEMPT_IN_PROGRESS", true)
      }

      if (options?.signal?.aborted) return unavailable("ABORTED", false)
      if (executable === null) return unavailable("DOCKER_UNAVAILABLE", true)
      const privateEnvironment = await resolvePrivateEnvironment(validated.request, options)
      if (privateEnvironment === null) return unavailable("INVALID_REQUEST", false)

      let store: DockerAttemptStore
      try {
        store = await getStore()
      } catch {
        return unavailable("STORAGE_FAILED", true)
      }
      let existing: DockerAttemptSnapshot | null
      try {
        existing = await store.inspect(validated.request.attempt_id)
      } catch {
        return unavailable("STORAGE_FAILED", true)
      }
      if (existing !== null) {
        if (existing.reservation.request_digest !== validated.requestDigest)
          return unavailable("ATTEMPT_CONFLICT", false)
        if (existing.receipt !== null) return recorded(existing.receipt, existing.cleanup)
        return unavailable("ATTEMPT_IN_PROGRESS", true)
      }
      return executeReserved(
        store,
        executable,
        validated.request,
        validated.requestDigest,
        input.projectRoot,
        privateEnvironment,
        options,
      )
    },
    recover: async (attemptId) => {
      if (!isSafeDockerAttemptId(attemptId)) return unavailable("INVALID_REQUEST", false)
      let store: DockerAttemptStore
      try {
        store = await getStore()
      } catch {
        return unavailable("STORAGE_FAILED", true)
      }
      try {
        const existing = await store.inspect(attemptId)
        if (
          existing?.reservation.schema === "goppi.docker_attempt_reservation.v3" ||
          existing?.reservation.schema === "goppi.docker_attempt_reservation.v4" ||
          existing?.reservation.schema === "goppi.docker_attempt_reservation.v5"
        )
          return unavailable("INVALID_REQUEST", false)
      } catch {
        return unavailable("STORAGE_FAILED", true)
      }
      return recoverWithDaemonBinding(store, executable, attemptId)
    },
    executeTaskWorld: async (request, options) => {
      const validated = validateTaskWorldDockerRequestV3(request)
      if (!validated.ok) return unavailable(validated.code, false)
      const workspaceRoot = input.workspaceRoot
      if (workspaceRoot === undefined) return unavailable("WORKSPACE_SOURCE_INVALID", false)
      const retained = await retainedAttempt(validated.request.attempt_id)
      if (retained.kind === "failed") return unavailable("STORAGE_FAILED", true)
      if (retained.kind === "existing") {
        if (
          retained.snapshot.reservation.request_digest !== validated.requestDigest ||
          retained.snapshot.reservation.schema !== "goppi.docker_attempt_reservation.v3"
        )
          return unavailable("ATTEMPT_CONFLICT", false)
        if (retained.snapshot.receipt !== null) {
          if (
            !validTaskWorldWorkspaceSource(
              { projectRoot: input.projectRoot, workspaceRoot },
              validated.request,
              false,
            )
          )
            return unavailable("WORKSPACE_SOURCE_INVALID", false)
          return recorded(retained.snapshot.receipt, retained.snapshot.cleanup)
        }
        return unavailable("ATTEMPT_IN_PROGRESS", true)
      }
      if (options?.signal?.aborted) return unavailable("ABORTED", false)
      let store: DockerAttemptStore
      try {
        store = await getStore()
      } catch {
        return unavailable("STORAGE_FAILED", true)
      }
      let existing: DockerAttemptSnapshot | null
      try {
        existing = await store.inspect(validated.request.attempt_id)
      } catch {
        return unavailable("STORAGE_FAILED", true)
      }
      if (existing !== null) {
        if (existing.reservation.request_digest !== validated.requestDigest)
          return unavailable("ATTEMPT_CONFLICT", false)
        if (existing.reservation.schema !== "goppi.docker_attempt_reservation.v3")
          return unavailable("ATTEMPT_CONFLICT", false)
        if (existing.receipt !== null) {
          if (
            !validTaskWorldWorkspaceSource(
              { projectRoot: input.projectRoot, workspaceRoot },
              validated.request,
              false,
            )
          )
            return unavailable("WORKSPACE_SOURCE_INVALID", false)
          return recorded(existing.receipt, existing.cleanup)
        }
        return unavailable("ATTEMPT_IN_PROGRESS", true)
      }
      if (
        !validTaskWorldWorkspaceSource(
          { projectRoot: input.projectRoot, workspaceRoot },
          validated.request,
          true,
        )
      )
        return unavailable("WORKSPACE_SOURCE_INVALID", false)
      if (executable === null) return unavailable("DOCKER_UNAVAILABLE", true)
      return executeReserved(
        store,
        executable,
        validated.request,
        validated.requestDigest,
        input.projectRoot,
        {},
        options,
        workspaceRoot,
      )
    },
    recoverTaskWorld: async (attemptId) => {
      if (!isSafeDockerAttemptId(attemptId)) return unavailable("INVALID_REQUEST", false)
      let store: DockerAttemptStore
      let existing: DockerAttemptSnapshot | null
      try {
        store = await getStore()
        existing = await store.inspect(attemptId)
      } catch {
        return unavailable("STORAGE_FAILED", true)
      }
      if (existing?.reservation.schema !== "goppi.docker_attempt_reservation.v3")
        return unavailable("INVALID_REQUEST", false)
      const recovered = await recoverWithDaemonBinding(store, executable, attemptId)
      if (
        recovered.kind !== "unavailable" &&
        recovered.cleanup === "removed" &&
        (input.workspaceRoot === undefined ||
          !validTaskWorldWorkspaceSource(
            { projectRoot: input.projectRoot, workspaceRoot: input.workspaceRoot },
            existing.reservation.request,
            false,
          ))
      )
        return unavailable("WORKSPACE_SOURCE_INVALID", false)
      return recovered
    },
    executeTaskWorldCalibration: async (request, options) => {
      const validated = validateTaskWorldDockerRequestV4(request)
      if (!validated.ok) return unavailable(validated.code, false)
      const workspaceRoot = input.workspaceRoot
      if (workspaceRoot === undefined) return unavailable("WORKSPACE_SOURCE_INVALID", false)
      const retained = await retainedAttempt(validated.request.attempt_id)
      if (retained.kind === "failed") return unavailable("STORAGE_FAILED", true)
      if (retained.kind === "existing") {
        if (
          retained.snapshot.reservation.request_digest !== validated.requestDigest ||
          retained.snapshot.reservation.schema !== "goppi.docker_attempt_reservation.v4"
        )
          return unavailable("ATTEMPT_CONFLICT", false)
        if (retained.snapshot.receipt !== null) {
          if (
            retained.snapshot.calibrationInputCheck === null &&
            inputCheckExpected(retained.snapshot.receipt)
          ) {
            let store: DockerAttemptStore
            try {
              store = await getStore()
              const current = await store.inspect(validated.request.attempt_id)
              if (
                current?.reservation.schema !== "goppi.docker_attempt_reservation.v4" ||
                current.reservation.request_digest !== validated.requestDigest ||
                current.receipt === null
              )
                return unavailable("ATTEMPT_CONFLICT", false)
              return resumeCalibrationInputCheck(store, current, validated.request, {
                projectRoot: input.projectRoot,
                workspaceRoot,
              })
            } catch {
              return unavailable("STORAGE_FAILED", true)
            }
          }
          return calibrationRecorded(retained.snapshot)
        }
        return unavailable("ATTEMPT_IN_PROGRESS", true)
      }
      if (options?.signal?.aborted) return unavailable("ABORTED", false)
      let store: DockerAttemptStore
      try {
        store = await getStore()
        const existing = await store.inspect(validated.request.attempt_id)
        if (existing !== null) {
          if (
            existing.reservation.request_digest !== validated.requestDigest ||
            existing.reservation.schema !== "goppi.docker_attempt_reservation.v4"
          )
            return unavailable("ATTEMPT_CONFLICT", false)
          if (existing.receipt !== null) {
            if (existing.calibrationInputCheck === null && inputCheckExpected(existing.receipt))
              return resumeCalibrationInputCheck(store, existing, validated.request, {
                projectRoot: input.projectRoot,
                workspaceRoot,
              })
            return calibrationRecorded(existing)
          }
          return unavailable("ATTEMPT_IN_PROGRESS", true)
        }
      } catch {
        return unavailable("STORAGE_FAILED", true)
      }
      const sourceError = await validateTaskWorldCalibrationSources(
        { projectRoot: input.projectRoot, workspaceRoot },
        validated.request,
      )
      if (sourceError !== null) return unavailable(sourceError, false)
      if (executable === null) return unavailable("DOCKER_UNAVAILABLE", true)
      const result = await executeReserved(
        store,
        executable,
        validated.request,
        validated.requestDigest,
        input.projectRoot,
        {},
        options,
        workspaceRoot,
      )
      if (result.kind === "recorded") {
        const journal = await store.inspect(validated.request.attempt_id).catch(() => null)
        return journal === null ? unavailable("STORAGE_FAILED", true) : calibrationRecorded(journal)
      }
      if (result.kind !== "observed") return result
      // A v4 test's output is read only through the store's vouched reader.
      const { output: _output, ...observed } = result
      const journal = await store.inspect(validated.request.attempt_id).catch(() => null)
      if (journal?.receipt === null || journal === null) return unavailable("STORAGE_FAILED", true)
      if (journal.mountCheck?.schema === "goppi.task_world_calibration_mount_checked.v1")
        try {
          await recordCalibrationInputCheck(
            store,
            validated.request,
            { projectRoot: input.projectRoot, workspaceRoot },
            journal.receipt,
            journal.mountCheck.content_digest,
          )
        } catch (cause) {
          return unavailable("STORAGE_FAILED", storageFailureMayClear(cause))
        }
      // The first owner answers from the journal, as a resumed run does.
      const concluded = await store.inspect(validated.request.attempt_id).catch(() => null)
      if (concluded?.receipt === null || concluded === null)
        return unavailable("STORAGE_FAILED", true)
      return (
        calibrationRefusal(concluded, concluded.receipt) ?? {
          ...observed,
          input_check:
            concluded.calibrationInputCheck?.status === "matches_request"
              ? "matches_request"
              : "unavailable",
        }
      )
    },
    recoverTaskWorldCalibration: async (attemptId) => {
      if (!isSafeDockerAttemptId(attemptId)) return unavailable("INVALID_REQUEST", false)
      let store: DockerAttemptStore
      try {
        store = await getStore()
        const existing = await store.readReservationEnvelope(attemptId)
        if (existing?.reservation.schema !== "goppi.docker_attempt_reservation.v4")
          return unavailable("INVALID_REQUEST", false)
      } catch {
        return unavailable("STORAGE_FAILED", true)
      }
      const recovered = await recoverWithDaemonBinding(store, executable, attemptId)
      if (recovered.kind === "unavailable") return recovered
      const journal = await store.inspect(attemptId).catch(() => null)
      if (journal === null) return unavailable("STORAGE_FAILED", true)
      return calibrationRecorded(journal)
    },
    executeTaskWorldPi: (request, options) => executeTaskWorldPiPod(piPod, request, options),
    recoverTaskWorldPi: (attemptId) => recoverTaskWorldPiPod(piPod, attemptId),
    // v6 live pods share the same store and executable; `docker-pi-live-pod-owner` owns them.
    executeTaskWorldPiLive: (request, options) =>
      executeTaskWorldPiLivePod(livePod, request, options),
    recoverTaskWorldPiLive: (attemptId) => recoverTaskWorldPiLivePod(livePod, attemptId),
  })
}

async function executeReserved(
  store: DockerAttemptStore,
  dockerExecutable: string,
  request: AnyDockerRequest,
  requestDigest: string,
  projectRoot: string,
  privateEnvironment: Readonly<Record<string, string>>,
  options: DockerExecutionOptions | undefined,
  workspaceRoot?: string,
): Promise<DockerProcessObservation> {
  const captured = await captureDockerDaemonSession({
    executable: dockerExecutable,
    timeoutMs: request.limits.docker_cli_timeout_ms,
    ...(options?.signal === undefined ? {} : { signal: options.signal }),
  })
  if (captured.kind === "unavailable")
    return unavailable(captured.code, captured.code !== "ABORTED")
  return withDockerDaemonSession(captured.session, () =>
    executeReservedInSession(
      store,
      dockerExecutable,
      request,
      requestDigest,
      projectRoot,
      privateEnvironment,
      options,
      captured.session.binding,
      workspaceRoot,
    ),
  )
}

async function executeReservedInSession(
  store: DockerAttemptStore,
  dockerExecutable: string,
  request: AnyDockerRequest,
  requestDigest: string,
  projectRoot: string,
  privateEnvironment: Readonly<Record<string, string>>,
  options: DockerExecutionOptions | undefined,
  daemonBinding: import("./docker-store.js").DockerDaemonBinding,
  workspaceRoot?: string,
): Promise<DockerProcessObservation> {
  const image = await inspectImage(
    dockerExecutable,
    request.image_repo_digest,
    request.limits.docker_cli_timeout_ms,
    options?.signal,
  )
  if (image.kind === "unavailable") return image
  const reinspection = await inspectImage(
    dockerExecutable,
    request.image_repo_digest,
    request.limits.docker_cli_timeout_ms,
    options?.signal,
  )
  if (reinspection.kind === "unavailable") return reinspection
  if (reinspection.identity.imageId !== image.identity.imageId)
    return unavailable("IMAGE_IDENTITY_MISMATCH", false)
  if (options?.signal?.aborted) return unavailable("ABORTED", false)
  let snapshotSource: string | undefined
  if (request.schema === "goppi.docker_process_request.v2") {
    try {
      snapshotSource = (await validateDockerHarnessSnapshot(projectRoot, request.harness_snapshot))
        .sourcePath
    } catch {
      return unavailable("INVALID_REQUEST", false)
    }
  }
  if (request.schema === "goppi.docker_process_request.v3") {
    if (
      workspaceRoot === undefined ||
      !validTaskWorldWorkspaceSource({ projectRoot, workspaceRoot }, request, true)
    )
      return unavailable("WORKSPACE_SOURCE_INVALID", false)
    // Container root (a rootless-form request) is admitted only on a rootless daemon.
    const admission = await admitDockerUserNamespace({
      executable: dockerExecutable,
      request,
      user: request.user,
      timeoutMs: request.limits.docker_cli_timeout_ms,
      ...(options?.signal === undefined ? {} : { signal: options.signal }),
    })
    if (admission === "aborted") return unavailable("ABORTED", false)
    if (admission === "unavailable") return unavailable("DOCKER_UNAVAILABLE", true)
    if (admission === "mismatch") return unavailable("MOUNT_POLICY_MISMATCH", false)
    snapshotSource = request.workspace.canonical_path
  }
  if (request.schema === "goppi.docker_process_request.v4") {
    if (workspaceRoot === undefined) return unavailable("WORKSPACE_SOURCE_INVALID", false)
    const sourceError = await validateTaskWorldCalibrationSources(
      { projectRoot, workspaceRoot },
      request,
    )
    if (sourceError !== null) return unavailable(sourceError, false)
    snapshotSource = request.workspace.canonical_path
  }
  const name = dockerContainerName(store.projectScopeId, request.attempt_id)
  let reservation:
    | Readonly<{ kind: "reserved"; reservation: DockerReservation }>
    | Readonly<{ kind: "existing"; snapshot: DockerAttemptSnapshot }>
  try {
    if (!(await confirmDockerDaemonSession(request.limits.docker_cli_timeout_ms)))
      return unavailable("DOCKER_UNAVAILABLE", true)
    const publishGuard = (): Promise<boolean> =>
      confirmDockerDaemonSession(request.limits.docker_cli_timeout_ms)
    const reservationInput = {
      attempt_id: request.attempt_id,
      request_digest: requestDigest,
      image_repo_digest: request.image_repo_digest,
      image_id: image.identity.imageId,
      platform: image.identity.platform,
      architecture: image.identity.architecture,
      container_name: name,
      project_scope_id: store.projectScopeId,
    }
    reservation =
      request.schema === "goppi.docker_process_request.v3"
        ? await store.reserveTaskWorld(
            { ...reservationInput, request },
            daemonBinding,
            publishGuard,
          )
        : request.schema === "goppi.docker_process_request.v4"
          ? await store.reserveTaskWorldCalibration(
              { ...reservationInput, request },
              daemonBinding,
              publishGuard,
            )
          : await store.reserve(reservationInput, daemonBinding, publishGuard)
  } catch {
    if (!dockerDaemonSessionBindingValid()) return unavailable("DOCKER_UNAVAILABLE", true)
    return unavailable("STORAGE_FAILED", true)
  }
  if (reservation.kind === "existing") {
    if (reservation.snapshot.reservation.request_digest !== requestDigest)
      return unavailable("ATTEMPT_CONFLICT", false)
    if (reservation.snapshot.receipt !== null)
      return recorded(reservation.snapshot.receipt, reservation.snapshot.cleanup)
    return unavailable("ATTEMPT_IN_PROGRESS", true)
  }

  const observedAttempt =
    request.schema === "goppi.docker_process_request.v4" &&
    request.operation === "task_world_attempt_acceptance"
  let firstMutationConfirmed = false

  let container: DockerContainerCheckpoint | null = null
  try {
    if (observedAttempt) {
      firstMutationConfirmed = await store.confirmFirstMutation(
        request.attempt_id,
        reservation.reservation,
        daemonBinding,
      )
      if (!firstMutationConfirmed) return unavailable("ATTEMPT_IN_PROGRESS", true)
    }
    if (
      request.schema === "goppi.docker_process_request.v3" &&
      (workspaceRoot === undefined ||
        !validTaskWorldWorkspaceSource({ projectRoot, workspaceRoot }, request, true))
    ) {
      const sealed = await persistTaskWorldPrestartReceipt(
        store,
        request,
        requestDigest,
        image.identity,
        null,
      )
      const cleanup = await persistNoContainerCleanup(store, request.attempt_id)
      if (!sealed || cleanup !== "removed") return unavailable("STORAGE_FAILED", true)
      return unavailable("WORKSPACE_SOURCE_INVALID", false)
    }
    if (request.schema === "goppi.docker_process_request.v4") {
      const sourceError =
        workspaceRoot === undefined
          ? "WORKSPACE_SOURCE_INVALID"
          : await validateTaskWorldCalibrationSources({ projectRoot, workspaceRoot }, request)
      if (sourceError !== null) {
        if (observedAttempt) {
          const absent = await inspectContainer(
            dockerExecutable,
            reservation.reservation.container_name,
            request.limits.docker_cli_timeout_ms,
          )
          if (absent.kind !== "missing" || !dockerDaemonSessionBindingValid())
            return absent.kind === "unavailable" ? absent : unavailable("DOCKER_UNAVAILABLE", true)
          if (
            !(await persistTaskWorldObservedPrestartClosure(
              store,
              request,
              requestDigest,
              image.identity,
              null,
              [],
              true,
              "start_not_issued_and_absent",
            ))
          )
            return unavailable("STORAGE_FAILED", true)
          return unavailable(sourceError, false)
        }
        const sealed = await persistTaskWorldPrestartReceipt(
          store,
          request,
          requestDigest,
          image.identity,
          null,
        )
        const cleanup = await persistNoContainerCleanup(store, request.attempt_id)
        if (!sealed || cleanup !== "removed") return unavailable("STORAGE_FAILED", true)
        return unavailable(sourceError, false)
      }
    }
    if (
      !firstMutationConfirmed &&
      !(await store.confirmFirstMutation(
        request.attempt_id,
        reservation.reservation,
        daemonBinding,
      ))
    )
      return unavailable("ATTEMPT_IN_PROGRESS", true)
    let containerId: string
    let containerCreate: DockerContainerCreate | undefined
    let preStartElapsedMs: number | undefined
    if (
      request.schema === "goppi.docker_process_request.v1" ||
      request.schema === "goppi.docker_process_request.v2"
    ) {
      const recovered = await createV12ContainerWithRecovery({
        store,
        dockerExecutable,
        request,
        requestDigest,
        reservation: reservation.reservation,
        ownerInstance: store.owner.instance_id,
        projectScopeId: store.projectScopeId,
        name,
        snapshotSource,
        privateEnvironment,
        signal: options?.signal,
      })
      if (recovered.kind === "unavailable") return recovered.result
      if (recovered.kind === "failed")
        return reconcileCreateFailure(
          store,
          dockerExecutable,
          reservation.reservation,
          request,
          requestDigest,
          image.identity,
          recovered.created,
          recovered.discovered,
          recovered.containerCreate,
        )
      containerId = recovered.containerId
      containerCreate = recovered.containerCreate
      preStartElapsedMs = recovered.preStartElapsedMs
    } else {
      const created = await createContainer(
        dockerExecutable,
        request,
        requestDigest,
        store.owner.instance_id,
        store.projectScopeId,
        name,
        snapshotSource,
        privateEnvironment,
      )
      if (!dockerDaemonSessionBindingValid()) return unavailable("DOCKER_UNAVAILABLE", true)
      if (created.kind !== "completed" || created.exitCode !== 0)
        return reconcileCreateFailure(
          store,
          dockerExecutable,
          reservation.reservation,
          request,
          requestDigest,
          image.identity,
          created,
        )
      containerId = created.stdout.exactText()?.trim() ?? ""
      if (!/^[a-f0-9]{12,64}$/.test(containerId))
        return reconcileCreateFailure(
          store,
          dockerExecutable,
          reservation.reservation,
          request,
          requestDigest,
          image.identity,
          created,
        )
    }
    container = Object.freeze({
      schema: "goppi.docker_container_created.v1",
      container_id: containerId,
      container_name: name,
      image_id: image.identity.imageId,
    })
    if (containerCreate !== undefined)
      await store.persistContainerCreateOutcome(request.attempt_id, {
        container_id: containerId,
        ...containerCreate,
      })
    await store.persistContainer(request.attempt_id, container)
    // The one look at the created container. Docker must report it as the attempt's and not yet
    // started (`createdForAttempt`); the start watcher replays from its creation time.
    const look = await inspectContainer(
      dockerExecutable,
      containerId,
      request.limits.docker_cli_timeout_ms,
    )
    if (!dockerDaemonSessionBindingValid()) return unavailable("DOCKER_UNAVAILABLE", true)
    const untouched =
      look.kind === "available" && createdForAttempt(reservation, look.state, containerId)
    // A look that gave no container state, which a v3/v4 mount check answers as it always has.
    const lookFailure =
      look.kind === "unavailable"
        ? look
        : look.kind === "missing"
          ? unavailable("DOCKER_UNAVAILABLE", true)
          : null
    if (request.schema === "goppi.docker_process_request.v3") {
      const mountCheck =
        lookFailure ??
        (untouched ? await inspectTaskWorldContainer(dockerExecutable, containerId, request) : null)
      const sourceValid =
        workspaceRoot !== undefined &&
        validTaskWorldWorkspaceSource({ projectRoot, workspaceRoot }, request, true)
      if (mountCheck === null || "kind" in mountCheck || !sourceValid) {
        await cleanupContainer(
          store,
          dockerExecutable,
          request.attempt_id,
          containerId,
          request.limits.docker_cli_timeout_ms,
        )
        if (
          !(await persistTaskWorldPrestartReceipt(
            store,
            request,
            requestDigest,
            image.identity,
            containerId,
          ))
        )
          return unavailable("STORAGE_FAILED", true)
        if (mountCheck !== null && "kind" in mountCheck) return mountCheck
        return unavailable(
          sourceValid ? "MOUNT_POLICY_MISMATCH" : "WORKSPACE_SOURCE_INVALID",
          false,
        )
      }
      await store.persistMountCheck(request.attempt_id, mountCheck)
    }
    if (request.schema === "goppi.docker_process_request.v4") {
      const mountCheck =
        lookFailure ??
        (untouched
          ? await inspectTaskWorldCalibrationContainer(dockerExecutable, containerId, request)
          : null)
      const sourceError =
        workspaceRoot === undefined
          ? "WORKSPACE_SOURCE_INVALID"
          : await validateTaskWorldCalibrationSources({ projectRoot, workspaceRoot }, request)
      if (mountCheck === null || "kind" in mountCheck || sourceError !== null) {
        if (mountCheck !== null && !("kind" in mountCheck))
          await store.persistMountCheck(request.attempt_id, mountCheck)
        const retainedStates: DockerContainerState[] = []
        // A successful create followed by an absent first look may have started and vanished
        // outside this process. Only an observed never-started state plus confirmed removal closes it.
        let completeUnstartedEvidence = false
        if (look.kind === "available") {
          if (!matchesReservationContainer(reservation, look.state, containerId))
            return unavailable("CONTAINER_IDENTITY_MISMATCH", false)
          retainedStates.push(look.state)
          const end = await endAttemptContainer({
            executable: dockerExecutable,
            id: containerId,
            timeoutMs: request.limits.docker_cli_timeout_ms,
            startRequested: false,
            observed: look,
          })
          if (end.kind === "unconfirmed")
            return unavailable("DOCKER_UNAVAILABLE", true, "WORKLOAD_END_UNCONFIRMED")
          if (end.state !== null) retainedStates.push(end.state)
          completeUnstartedEvidence =
            end.state !== null && !containerStarted(look.state) && !containerStarted(end.state)
          if (end.disposition === "observed_stopped") {
            const removed = await removeContainerWithDisposition(
              dockerExecutable,
              containerId,
              request.limits.docker_cli_timeout_ms,
            )
            if (removed === "unavailable") return unavailable("DOCKER_UNAVAILABLE", true)
          }
        } else if (look.kind !== "missing") return look
        if (
          !(await persistTaskWorldObservedPrestartClosure(
            store,
            request,
            requestDigest,
            image.identity,
            containerId,
            retainedStates,
            completeUnstartedEvidence,
            "start_not_issued_and_absent",
          ))
        )
          return unavailable("STORAGE_FAILED", true)
        if (mountCheck !== null && "kind" in mountCheck) return mountCheck
        return unavailable(sourceError ?? "MOUNT_POLICY_MISMATCH", false)
      }
      await store.persistMountCheck(request.attempt_id, mountCheck)
    }
    // v1/v2 refuse an integrity failure at the look, as v3/v4 do at their mount check: a container
    // Docker reports malformed, as another's, or as already started is never started, and is no
    // start failure. One that is the attempt's but runs is killed to end its spending; it stays for
    // recovery, which retains Docker's start evidence as `outcome_unknown_after_start`.
    if (look.kind === "unavailable" && look.code === "CONTAINER_IDENTITY_MISMATCH") return look
    if (look.kind === "available" && !untouched) {
      if (look.state.running && matchesReservationContainer(reservation, look.state, containerId))
        await killOwnedContainer(
          dockerExecutable,
          containerId,
          request.limits.docker_cli_timeout_ms,
        )
      return unavailable("CONTAINER_IDENTITY_MISMATCH", false)
    }
    const taskWorld =
      request.schema === "goppi.docker_process_request.v3" ||
      request.schema === "goppi.docker_process_request.v4"
    let startIntended = false
    const terminal = await runAttachedStart({
      executable: dockerExecutable,
      containerId,
      createdAt: look.kind === "available" ? look.state.createdAt : null,
      dockerCallsBeforeStart: 1 + (taskWorld ? MOUNT_CHECK_DOCKER_CALLS : 0),
      ...(preStartElapsedMs === undefined ? {} : { preStartElapsedMs }),
      beforeStart: async () => {
        await store.persistStartIntent(request.attempt_id)
        startIntended = true
      },
      stdin: request.stdin.content,
      outputLimitBytes: request.limits.output_bytes,
      workloadTimeoutMs: request.limits.workload_timeout_ms,
      cliTimeoutMs: request.limits.docker_cli_timeout_ms,
      ...(options?.signal === undefined ? {} : { signal: options.signal }),
      ...(options?.onStdoutChunk === undefined ? {} : { onStdoutChunk: options.onStdoutChunk }),
      ...(observedAttempt
        ? {
            onStartObserved: async () => {
              if (!(await confirmDockerDaemonSession(request.limits.docker_cli_timeout_ms)))
                return "daemon_unconfirmed" as const
              try {
                await store.persistRunObserved(request.attempt_id, {
                  state: "started",
                  basis: "docker_start_event",
                })
                return "observed" as const
              } catch {
                return "storage_failed" as const
              }
            },
          }
        : {}),
    })
    if (terminal.startObservationFailure !== null)
      return terminal.startObservationFailure === "storage_failed"
        ? unavailable("STORAGE_FAILED", true)
        : unavailable("DOCKER_UNAVAILABLE", true)
    if (!(await confirmDockerDaemonSession(request.limits.docker_cli_timeout_ms)))
      return unavailable("DOCKER_UNAVAILABLE", true)
    if (observedAttempt && !terminal.startEventObserved) {
      if (terminal.kind === "unconfirmed")
        return unavailable("DOCKER_UNAVAILABLE", true, "WORKLOAD_END_UNCONFIRMED")
      const state = terminal.state
      const observation =
        state !== null && containerStarted(state)
          ? ({ state: "started", basis: "container_state_started" } as const)
          : terminal.reason === "start_failed" &&
              state !== null &&
              state.startError &&
              !containerStarted(state) &&
              (terminal.disposition === "removed_now" || terminal.disposition === "already_missing")
            ? ({ state: "closed_without_start", basis: "start_failed_and_absent" } as const)
            : ({ state: "unknown", basis: "start_status_unresolved" } as const)
      await store.persistRunObserved(request.attempt_id, observation)
    }
    // `25` holds the streams of a run whose start intent `20` was journaled.
    if (request.schema === "goppi.docker_process_request.v4" && startIntended) {
      await store.persistCalibrationOutput(request.attempt_id, terminal.cli)
      if (!(await confirmDockerDaemonSession(request.limits.docker_cli_timeout_ms)))
        return unavailable("DOCKER_UNAVAILABLE", true)
    }
    // Without an observed end the attempt stays unconcluded, for recovery.
    if (terminal.kind === "unconfirmed")
      return unavailable("DOCKER_UNAVAILABLE", true, "WORKLOAD_END_UNCONFIRMED")
    // A v1/v2 start failure, a container Docker never reported started, journals why before its
    // terminal record; a start that may have run (`transport_failed`) has no such cause. That record
    // only explains the attempt: when it cannot be written, the observed end is still journaled, and
    // the failure is marked apart from it when that write succeeds.
    if (
      (request.schema === "goppi.docker_process_request.v1" ||
        request.schema === "goppi.docker_process_request.v2") &&
      terminal.reason === "start_failed" &&
      (terminal.state === null || !containerStarted(terminal.state))
    ) {
      const cause = unstartedCause(look, terminal.startWithheld, terminal.cli)
      await store.persistUnstartedCause(request.attempt_id, cause).catch((failure: unknown) =>
        store
          .persistUnstartedCauseUnrecorded(request.attempt_id, {
            schema: "goppi.docker_unstarted_cause_unrecorded.v1",
            step: cause.step,
            reason: cause.reason,
            code: storageFailureDetail(failure),
          })
          .catch(() => undefined),
      )
    }
    const receipt = createReceipt({
      request,
      requestDigest,
      image: image.identity,
      containerId,
      reason: terminal.reason,
      state: terminal.state,
      output: terminal.output,
    })
    await store.persistTerminalObserved(request.attempt_id, receipt)
    await store.persistReceipt(request.attempt_id, receipt)
    const cleanup = await cleanupContainer(
      store,
      dockerExecutable,
      request.attempt_id,
      containerId,
      request.limits.docker_cli_timeout_ms,
    )
    return {
      kind: "observed",
      process: terminal.process,
      output: terminal.output ?? NO_OUTPUT,
      receipt,
      cleanup,
    }
  } catch {
    // A journal write failed, so nothing is concluded here: spending stops with the kill the end
    // rule uses, and the container stays as evidence for recovery to conclude by that rule.
    if (container !== null)
      await killOwnedContainer(
        dockerExecutable,
        container.container_id,
        request.limits.docker_cli_timeout_ms,
      )
    return unavailable("STORAGE_FAILED", true)
  }
}

/**
 * The step that left a v1/v2 container unstarted: the look after the create, which gives the
 * watcher its creation time; the watcher, whose replayed create event gates the start; or, once a
 * start was sent, the attached start Docker never reported. It keeps codes, never Docker's text.
 */
function unstartedCause(
  look: DockerContainerInspection,
  withheld: DockerStartWithheld | null,
  attach: DockerCliResult,
): DockerUnstartedCause {
  const cause = (
    step: DockerUnstartedCause["step"],
    reason: DockerUnstartedCause["reason"],
    account: Partial<Pick<DockerUnstartedCause, "event" | "cli_end" | "exit_code" | "code">> = {},
  ): DockerUnstartedCause => ({
    schema: "goppi.docker_unstarted_cause.v1",
    step,
    reason,
    event: null,
    cli_end: null,
    exit_code: null,
    code: null,
    ...account,
  })
  if (withheld === null) return cause("attached_start", "start_not_reported", cliEnd(attach))
  if (withheld.reason === "creation_time_unknown")
    return look.kind === "missing"
      ? cause("look", "container_missing")
      : look.kind === "unavailable"
        ? cause("look", "inspect_unavailable", { code: look.code })
        : cause("look", "creation_time_unknown")
  return cause("event_watch", withheld.reason, {
    ...(withheld.event === undefined ? {} : { event: withheld.event }),
    ...(withheld.watcher === undefined ? {} : cliEnd(withheld.watcher)),
  })
}

/** How a Docker CLI call ended: its kind, a completed call's exit code, a spawn error's code. */
function cliEnd(
  result: DockerCliResult,
): Pick<DockerUnstartedCause, "cli_end" | "exit_code" | "code"> {
  return {
    cli_end: result.kind,
    exit_code: result.kind === "completed" ? result.exitCode : null,
    code:
      result.kind !== "spawn_error"
        ? null
        : DOCKER_UNSTARTED_CODE.test(result.code)
          ? result.code
          : "DOCKER_CLI_SPAWN_FAILED",
  }
}

async function persistTaskWorldPrestartReceipt(
  store: DockerAttemptStore,
  request: TaskWorldDockerRequestV3 | TaskWorldDockerRequestV4,
  requestDigest: string,
  image: DockerImageIdentity,
  containerId: string | null,
): Promise<boolean> {
  const receipt = createReceipt({
    request,
    requestDigest,
    image,
    containerId,
    reason: "interrupted_before_start",
    state: null,
    output: null,
  })
  try {
    await store.persistTerminalObserved(request.attempt_id, receipt)
    await store.persistReceipt(request.attempt_id, receipt)
    return true
  } catch {
    return false
  }
}

async function persistTaskWorldObservedPrestartClosure(
  store: DockerAttemptStore,
  request: TaskWorldDockerRequestV4,
  requestDigest: string,
  image: DockerImageIdentity,
  containerId: string | null,
  retainedStates: readonly DockerContainerState[],
  completeUnstartedEvidence: boolean,
  closedBasis: "start_not_issued_and_absent" | "start_failed_and_absent",
): Promise<boolean> {
  const observation = classifyTaskWorldPrestartObservation(
    retainedStates,
    completeUnstartedEvidence,
    closedBasis,
  )
  const lastState = retainedStates.at(-1) ?? null
  const startedAt = retainedStates.findLast((state) => state.startedAt !== null)?.startedAt ?? null
  const state =
    lastState !== null && lastState.startedAt === null && startedAt !== null
      ? { ...lastState, startedAt }
      : lastState
  const closed = observation.state === "closed_without_start"
  const reason: DockerTerminalReason = closed
    ? "interrupted_before_start"
    : "outcome_unknown_after_start"
  const receipt = createReceipt({
    request,
    requestDigest,
    image,
    containerId,
    reason,
    state,
    output: null,
  })
  try {
    if (request.operation === "task_world_attempt_acceptance")
      await store.persistRunObserved(request.attempt_id, observation)
    await store.persistTerminalObserved(request.attempt_id, receipt)
    await store.persistReceipt(request.attempt_id, receipt)
    await store.persistCleanup(request.attempt_id, containerId)
    return true
  } catch {
    return false
  }
}

/** @internal One conservative prestart classification shared by live closure tests and the owner. */
export function classifyTaskWorldPrestartObservation(
  retainedStates: readonly DockerContainerState[],
  completeUnstartedEvidence: boolean,
  closedBasis: "start_not_issued_and_absent" | "start_failed_and_absent",
): DockerRunObservedState {
  if (retainedStates.some(containerStarted))
    return { state: "started", basis: "container_state_started" }
  return completeUnstartedEvidence
    ? { state: "closed_without_start", basis: closedBasis }
    : { state: "unknown", basis: "start_status_unresolved" }
}

async function recoverAttempt(
  store: DockerAttemptStore,
  dockerExecutable: string | null,
  attemptId: string,
  prepared?: Readonly<{ snapshot: DockerAttemptSnapshot; recoveryReserved: true }>,
): Promise<DockerRecoveryResult> {
  let snapshot: DockerAttemptSnapshot | null = prepared?.snapshot ?? null
  let recoveryLockAcquired = prepared !== undefined
  if (prepared === undefined)
    try {
      snapshot = await store.inspect(attemptId)
    } catch {
      return unavailable("STORAGE_FAILED", true)
    }
  if (snapshot === null) return unavailable("INVALID_REQUEST", false)
  if (hasAmbiguousDockerCreateHistory(snapshot)) {
    if (prepared !== undefined) await releaseRecovery(store, attemptId)
    return snapshot.receipt === null
      ? unresolvedCreateResult()
      : recorded(snapshot.receipt, snapshot.cleanup)
  }
  if (recoveryLockAcquired) {
    const authority = dockerRecoveryAuthority(
      snapshot.reservation.owner,
      snapshot.receipt === null,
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
  }
  if (snapshot.receipt !== null) {
    // Only the recorded host changes an unsettled receipt's journal; elsewhere it is only read.
    if (
      !dockerAttemptSettled(snapshot) &&
      dockerRecoveryAuthority(
        snapshot.reservation.owner,
        false,
        PROCESS_HOST,
        snapshot.ownerPidNamespaceIdentity,
        snapshot.ownerScopeVerified === true,
      ).kind !== "authorized"
    )
      return recorded(snapshot.receipt, snapshot.cleanup)
    const cleanup = await reconcilePendingCleanup(store, dockerExecutable, snapshot)
    if (cleanup.kind === "unavailable") {
      if (prepared !== undefined) await releaseRecovery(store, attemptId)
      return cleanup
    }
    if (prepared !== undefined) await releaseRecovery(store, attemptId)
    return {
      kind: "recorded",
      receipt: snapshot.receipt,
      output_available: false,
      cleanup: cleanup.cleanup,
    }
  }
  if (prepared === undefined) {
    const authority = dockerRecoveryAuthority(
      snapshot.reservation.owner,
      true,
      PROCESS_HOST,
      snapshot.ownerPidNamespaceIdentity,
      snapshot.ownerScopeVerified === true,
    )
    if (authority.kind !== "authorized")
      return authority.reason === "other_host"
        ? unavailable("FOREIGN_OWNER", false)
        : unavailable("OWNER_ALIVE", true)
    try {
      if ((await store.reserveRecovery(attemptId)) === "existing")
        return unavailable("RECOVERY_IN_PROGRESS", true)
      recoveryLockAcquired = true
    } catch {
      return unavailable("STORAGE_FAILED", true)
    }

    try {
      const refreshed = await store.inspect(attemptId)
      if (refreshed === null) {
        await releaseRecovery(store, attemptId)
        return unavailable("STORAGE_FAILED", true)
      }
      snapshot = refreshed
    } catch {
      await releaseRecovery(store, attemptId)
      return unavailable("STORAGE_FAILED", true)
    }
    const refreshedAuthority = dockerRecoveryAuthority(
      snapshot.reservation.owner,
      snapshot.receipt === null,
      PROCESS_HOST,
      snapshot.ownerPidNamespaceIdentity,
      snapshot.ownerScopeVerified === true,
    )
    if (refreshedAuthority.kind !== "authorized")
      return snapshot.receipt !== null
        ? recorded(snapshot.receipt, snapshot.cleanup)
        : refreshedAuthority.reason === "other_host"
          ? unavailable("FOREIGN_OWNER", false)
          : unavailable("OWNER_ALIVE", true)
  }
  if (snapshot.receipt !== null) {
    if (hasAmbiguousDockerCreateHistory(snapshot)) {
      await releaseRecovery(store, attemptId)
      return recorded(snapshot.receipt, snapshot.cleanup)
    }
    const cleanup = await reconcilePendingCleanup(store, dockerExecutable, snapshot)
    await releaseRecovery(store, attemptId)
    if (cleanup.kind === "unavailable") return cleanup
    return {
      kind: "recorded",
      receipt: snapshot.receipt,
      output_available: false,
      cleanup: cleanup.cleanup,
    }
  }
  if (hasAmbiguousDockerCreateHistory(snapshot)) {
    await releaseRecovery(store, attemptId)
    return unresolvedCreateResult()
  }

  if (snapshot.terminalObserved !== null) {
    try {
      await store.persistReceipt(attemptId, snapshot.terminalObserved)
      const cleanupResult = await reconcilePendingCleanup(store, dockerExecutable, snapshot)
      if (cleanupResult.kind === "unavailable") {
        await releaseRecovery(store, attemptId)
        return cleanupResult
      }
      await releaseRecovery(store, attemptId)
      return {
        kind: "recovered",
        receipt: snapshot.terminalObserved,
        output_available: false,
        cleanup: cleanupResult.cleanup,
      }
    } catch {
      await releaseRecovery(store, attemptId)
      return unavailable("STORAGE_FAILED", true)
    }
  }
  if (dockerExecutable === null) {
    return releaseUncommitted(
      store,
      attemptId,
      snapshot.containerCreateIntents.length > 0 && snapshot.container === null
        ? unresolvedCreateResult()
        : unavailable("DOCKER_UNAVAILABLE", true),
    )
  }

  let state: DockerContainerState | null = null
  let retainedStarted = false
  let retainedStartedAt: string | null = null
  let exactAbsent = false
  let recoveredContainerCreate: DockerContainerCreate | undefined
  let endDisposition: "observed_stopped" | "removed_now" | "already_missing" | null = null
  let recoveredContainer = snapshot.container
  if (recoveredContainer === null) {
    let discovered = await inspectContainer(
      dockerExecutable,
      snapshot.reservation.container_name,
      30_000,
    )
    if (!dockerDaemonSessionBindingValid())
      return releaseUncommitted(
        store,
        attemptId,
        snapshot.containerCreateIntents.length > 0
          ? unresolvedCreateResult()
          : unavailable("DOCKER_UNAVAILABLE", true),
      )
    const retryPauseMs = Math.max(1, Math.min(1_000, Math.floor(30_000 / 5)))
    for (
      let poll = 0;
      discovered.kind === "missing" &&
      snapshot.containerCreateIntents.length > 0 &&
      poll < LATE_CREATE_REGISTRATION_INSPECTIONS;
      poll += 1
    ) {
      await waitForCreateRetry(retryPauseMs, undefined)
      discovered = await inspectContainer(
        dockerExecutable,
        snapshot.reservation.container_name,
        30_000,
      )
      if (!dockerDaemonSessionBindingValid())
        return releaseUncommitted(store, attemptId, unresolvedCreateResult())
    }
    if (discovered.kind === "unavailable") {
      return releaseUncommitted(
        store,
        attemptId,
        snapshot.containerCreateIntents.length > 0 ? unresolvedCreateResult() : discovered,
      )
    }
    if (discovered.kind === "missing" && snapshot.containerCreateIntents.length > 0)
      return releaseUncommitted(store, attemptId, unresolvedCreateResult())
    exactAbsent = discovered.kind === "missing"
    if (discovered.kind === "available") {
      state = discovered.state
      retainedStarted ||= containerStarted(state)
      retainedStartedAt = state.startedAt
      if (!matchesReservationContainer(snapshot, state)) {
        return releaseUncommitted(
          store,
          attemptId,
          unavailable("CONTAINER_IDENTITY_MISMATCH", false),
        )
      }
      recoveredContainer = Object.freeze({
        schema: "goppi.docker_container_created.v1",
        container_id: state.id,
        container_name: state.name,
        image_id: state.imageId,
      })
      try {
        if (snapshot.containerCreateOutcome !== null) {
          if (snapshot.containerCreateOutcome.container_id !== state.id)
            return releaseUncommitted(
              store,
              attemptId,
              unavailable("CONTAINER_IDENTITY_MISMATCH", false),
            )
          recoveredContainerCreate = {
            calls: snapshot.containerCreateOutcome.calls === 1 ? 1 : null,
            adopted: snapshot.containerCreateOutcome.adopted,
          }
        } else if (snapshot.containerCreateIntents.length === 1) {
          recoveredContainerCreate = { calls: null, adopted: true }
          await store.persistContainerCreateOutcome(attemptId, {
            container_id: state.id,
            ...recoveredContainerCreate,
          })
        }
        await store.persistContainer(attemptId, recoveredContainer)
      } catch {
        return releaseUncommitted(store, attemptId, unavailable("STORAGE_FAILED", true))
      }
    }
  } else {
    const inspected = await inspectContainer(
      dockerExecutable,
      recoveredContainer.container_id,
      30_000,
    )
    if (inspected.kind === "unavailable") {
      return releaseUncommitted(store, attemptId, inspected)
    }
    state = inspected.kind === "available" ? inspected.state : null
    exactAbsent = inspected.kind === "missing"
    retainedStarted ||= state !== null && containerStarted(state)
    retainedStartedAt = state?.startedAt ?? null
    if (
      state !== null &&
      !matchesReservationContainer(snapshot, state, recoveredContainer.container_id)
    ) {
      return releaseUncommitted(store, attemptId, unavailable("CONTAINER_IDENTITY_MISMATCH", false))
    }
    if (
      state !== null &&
      snapshot.reservation.schema === "goppi.docker_attempt_reservation.v1" &&
      snapshot.containerCreateOutcome === null &&
      snapshot.containerCreateIntents.length === 1
    ) {
      try {
        recoveredContainerCreate = { calls: null, adopted: true }
        await store.persistContainerCreateOutcome(attemptId, {
          container_id: recoveredContainer.container_id,
          ...recoveredContainerCreate,
        })
      } catch {
        return releaseUncommitted(store, attemptId, unavailable("STORAGE_FAILED", true))
      }
    }
  }
  // The receipt follows only an observed end of the attempt's container.
  if (state !== null) {
    const end = await endAttemptContainer({
      executable: dockerExecutable,
      id: state.id,
      timeoutMs: 30_000,
      startRequested: snapshot.startIntended,
      observed: { kind: "available", state },
    })
    if (end.kind === "unconfirmed")
      return releaseUncommitted(
        store,
        attemptId,
        unavailable("DOCKER_UNAVAILABLE", true, "WORKLOAD_END_UNCONFIRMED"),
      )
    state = end.state
    retainedStarted ||= state !== null && containerStarted(state)
    retainedStartedAt = state?.startedAt ?? retainedStartedAt
    endDisposition = end.disposition
  }
  const preMountV4 =
    snapshot.reservation.schema === "goppi.docker_attempt_reservation.v4" &&
    snapshot.mountCheck === null
  if (preMountV4 && recoveredContainer !== null && endDisposition === "observed_stopped") {
    const removed = await removeContainerWithDisposition(
      dockerExecutable,
      recoveredContainer.container_id,
      30_000,
    )
    if (removed === "unavailable")
      return releaseUncommitted(store, attemptId, unavailable("DOCKER_UNAVAILABLE", true))
    endDisposition = removed
  }
  const completeUnstartedEvidence =
    !snapshot.startIntended &&
    !retainedStarted &&
    ((recoveredContainer === null && exactAbsent) ||
      (state !== null &&
        !containerStarted(state) &&
        (endDisposition === "removed_now" || endDisposition === "already_missing")))
  if (
    preMountV4 &&
    !completeUnstartedEvidence &&
    !dockerJournalAllowsPreMountUnknown(snapshot.journalProfile)
  ) {
    return releaseUncommitted(
      store,
      attemptId,
      unavailable("MOUNT_POLICY_MISMATCH", false, "PRE_MOUNT_START_PROFILE_UNSUPPORTED"),
    )
  }
  let runObservedState = snapshot.runObserved?.state ?? null
  try {
    if (dockerJournalRequiresRunObservation(snapshot.journalProfile) && runObservedState === null) {
      const observation = retainedStarted
        ? ({ state: "started", basis: "container_state_started" } as const)
        : completeUnstartedEvidence
          ? ({ state: "closed_without_start", basis: "start_not_issued_and_absent" } as const)
          : ({ state: "unknown", basis: "start_status_unresolved" } as const)
      await store.persistRunObserved(attemptId, observation)
      runObservedState = observation.state
    }
  } catch {
    return releaseUncommitted(store, attemptId, unavailable("STORAGE_FAILED", true))
  }
  const reason: DockerTerminalReason = preMountV4
    ? completeUnstartedEvidence
      ? "interrupted_before_start"
      : "outcome_unknown_after_start"
    : runObservedState === "closed_without_start"
      ? "interrupted_before_start"
      : retainedStarted || snapshot.startIntended || runObservedState !== null
        ? "outcome_unknown_after_start"
        : "interrupted_before_start"
  const receipt = createReceipt({
    request: {
      attempt_id: snapshot.reservation.attempt_id,
      image_repo_digest: snapshot.reservation.image_repo_digest,
    },
    requestDigest: snapshot.reservation.request_digest,
    image: {
      imageId: snapshot.reservation.image_id,
      platform: snapshot.reservation.platform,
      architecture: snapshot.reservation.architecture,
    },
    containerId: recoveredContainer?.container_id ?? null,
    reason,
    state:
      state !== null && state.startedAt === null && retainedStartedAt !== null
        ? { ...state, startedAt: retainedStartedAt }
        : state,
    output: null,
  })
  try {
    if (
      dockerExecutable !== null &&
      snapshot.daemonBinding !== null &&
      !(await confirmDockerDaemonSession(30_000))
    )
      return releaseUncommitted(
        store,
        attemptId,
        snapshot.containerCreateIntents.length > 0
          ? unresolvedCreateResult()
          : unavailable("DOCKER_UNAVAILABLE", true),
      )
    await store.persistTerminalObserved(attemptId, receipt)
    await store.persistReceipt(attemptId, receipt)
    const cleanup =
      recoveredContainer === null
        ? await persistNoContainerCleanup(store, attemptId)
        : await cleanupContainer(
            store,
            dockerExecutable,
            attemptId,
            recoveredContainer.container_id,
            30_000,
          )
    await releaseRecovery(store, attemptId)
    return { kind: "recovered", receipt, output_available: false, cleanup }
  } catch {
    await releaseRecovery(store, attemptId)
    return unavailable("STORAGE_FAILED", true)
  }
}

async function recoverWithDaemonBinding(
  store: DockerAttemptStore,
  dockerExecutable: string | null,
  attemptId: string,
): Promise<DockerRecoveryResult> {
  let envelope: DockerReservationEnvelope | null
  try {
    envelope = await store.readReservationEnvelope(attemptId)
  } catch {
    return unavailable("STORAGE_FAILED", true)
  }
  if (envelope === null) return unavailable("INVALID_REQUEST", false)
  if (dockerJournalReadsReceiptBeforeRecovery(envelope.journalProfile)) {
    let receiptPresent: boolean
    try {
      receiptPresent = await store.receiptArtifactPresent(attemptId)
    } catch {
      return unavailable("STORAGE_FAILED", true)
    }
    if (receiptPresent) {
      let published: DockerAttemptSnapshot | null
      try {
        published = await store.inspect(attemptId)
      } catch {
        return unavailable("STORAGE_FAILED", true)
      }
      if (published === null || published.receipt === null)
        return unavailable("STORAGE_FAILED", true)
      const publishedReceipt = published.receipt
      const original = recorded(publishedReceipt, published.cleanup)
      if (published.cleanup === "pending") {
        if (
          dockerRecoveryAuthority(
            published.reservation.owner,
            false,
            PROCESS_HOST,
            published.ownerPidNamespaceIdentity,
            published.ownerScopeVerified === true,
          ).kind !== "authorized"
        )
          return original
        if (dockerExecutable === null || published.daemonBinding === null) return original
        const session = resumeDockerDaemonSession(dockerExecutable, published.daemonBinding)
        return withDockerDaemonSession(session, async () => {
          if (!(await confirmDockerDaemonSession(30_000)))
            return unavailable("DOCKER_UNAVAILABLE", true)
          try {
            if ((await store.reserveRecovery(attemptId)) === "existing") return original
          } catch {
            return original
          }
          let current: DockerAttemptSnapshot | null
          try {
            current = await store.inspect(attemptId)
          } catch {
            return original
          }
          if (
            current?.receipt === null ||
            current === null ||
            current.cleanup !== "pending" ||
            current.journalProfile !== published.journalProfile ||
            current.reservationEnvelopeDigest !== published.reservationEnvelopeDigest ||
            canonicalJson(current.reservation) !== canonicalJson(published.reservation) ||
            canonicalJson(current.daemonBinding) !== canonicalJson(published.daemonBinding) ||
            current.receipt.content_digest !== publishedReceipt.content_digest ||
            dockerRecoveryAuthority(
              current.reservation.owner,
              false,
              PROCESS_HOST,
              current.ownerPidNamespaceIdentity,
              current.ownerScopeVerified === true,
            ).kind !== "authorized" ||
            !(await confirmDockerDaemonSession(30_000))
          )
            return original
          return recoverAttempt(store, dockerExecutable, attemptId, {
            snapshot: current,
            recoveryReserved: true,
          })
        })
      }
      return original
    }
  }
  if (dockerJournalUsesBoundRecovery(envelope.journalProfile)) {
    const authority = dockerRecoveryAuthority(
      envelope.reservation.owner,
      true,
      PROCESS_HOST,
      envelope.ownerPidNamespaceIdentity,
      envelope.ownerScopeVerified === true,
    )
    if (authority.kind !== "authorized")
      return authority.reason === "other_host"
        ? unavailable("FOREIGN_OWNER", false)
        : unavailable("OWNER_ALIVE", true)
    if (dockerExecutable === null || envelope.daemonBinding === null)
      return unavailable("DOCKER_UNAVAILABLE", true)
    const session = resumeDockerDaemonSession(dockerExecutable, envelope.daemonBinding)
    return withDockerDaemonSession(session, async () => {
      if (!(await confirmDockerDaemonSession(30_000)))
        return unavailable("DOCKER_UNAVAILABLE", true)
      try {
        if ((await store.reserveRecovery(attemptId)) === "existing")
          return unavailable("RECOVERY_IN_PROGRESS", true)
      } catch {
        return unavailable("STORAGE_FAILED", true)
      }
      let refreshedSnapshot: DockerAttemptSnapshot | null
      try {
        refreshedSnapshot = await store.inspect(attemptId)
      } catch {
        await releaseRecovery(store, attemptId)
        return unavailable("STORAGE_FAILED", true)
      }
      if (refreshedSnapshot === null)
        return releaseUncommitted(store, attemptId, unavailable("STORAGE_FAILED", true))
      return recoverAttempt(store, dockerExecutable, attemptId, {
        snapshot: refreshedSnapshot,
        recoveryReserved: true,
      })
    })
  }
  let snapshot: DockerAttemptSnapshot | null
  try {
    snapshot = await store.inspect(attemptId)
  } catch {
    return unavailable("STORAGE_FAILED", true)
  }
  if (snapshot === null) return unavailable("INVALID_REQUEST", false)
  if (hasAmbiguousDockerCreateHistory(snapshot))
    return snapshot.receipt === null
      ? unresolvedCreateResult()
      : recorded(snapshot.receipt, snapshot.cleanup)
  const ownerScopeAuthority = dockerRecoveryAuthority(
    snapshot.reservation.owner,
    false,
    PROCESS_HOST,
    snapshot.ownerPidNamespaceIdentity,
    snapshot.ownerScopeVerified === true,
  )
  if (ownerScopeAuthority.kind !== "authorized")
    return snapshot.receipt !== null
      ? recorded(snapshot.receipt, snapshot.cleanup)
      : ownerScopeAuthority.reason === "other_host"
        ? unavailable("FOREIGN_OWNER", false)
        : unavailable("OWNER_ALIVE", true)
  if (snapshot.daemonBinding === null) {
    if (snapshot.receipt !== null) return recorded(snapshot.receipt, snapshot.cleanup)
    if (snapshot.terminalObserved !== null && snapshot.receipt === null) {
      const authority = dockerRecoveryAuthority(
        snapshot.reservation.owner,
        true,
        PROCESS_HOST,
        snapshot.ownerPidNamespaceIdentity,
        snapshot.ownerScopeVerified === true,
      )
      if (authority.kind !== "authorized")
        return authority.reason === "other_host"
          ? unavailable("FOREIGN_OWNER", false)
          : unavailable("OWNER_ALIVE", true)
      try {
        if ((await store.reserveRecovery(attemptId)) === "existing")
          return unavailable("RECOVERY_IN_PROGRESS", true)
        const current = await store.inspect(attemptId)
        if (current?.terminalObserved === null || current === null)
          return releaseUncommitted(store, attemptId, unavailable("STORAGE_FAILED", true))
        const currentAuthority = dockerRecoveryAuthority(
          current.reservation.owner,
          true,
          PROCESS_HOST,
          current.ownerPidNamespaceIdentity,
          current.ownerScopeVerified === true,
        )
        if (currentAuthority.kind !== "authorized")
          return currentAuthority.reason === "other_host"
            ? unavailable("FOREIGN_OWNER", false)
            : unavailable("OWNER_ALIVE", true)
        if (current.receipt === null)
          await store.persistReceipt(attemptId, current.terminalObserved)
        await releaseRecovery(store, attemptId)
        return {
          kind: "recovered",
          receipt: current.terminalObserved,
          output_available: false,
          cleanup: current.cleanup,
        }
      } catch {
        await releaseRecovery(store, attemptId)
        return unavailable("STORAGE_FAILED", true)
      }
    }
    return unavailable("DOCKER_UNAVAILABLE", false, "DOCKER_DAEMON_BINDING_MISSING")
  }
  if (dockerExecutable === null) return recoverAttempt(store, null, attemptId)
  const session = resumeDockerDaemonSession(dockerExecutable, snapshot.daemonBinding)
  return withDockerDaemonSession(session, () => recoverAttempt(store, dockerExecutable, attemptId))
}

async function reconcilePendingCleanup(
  store: DockerAttemptStore,
  dockerExecutable: string | null,
  snapshot: DockerAttemptSnapshot,
): Promise<
  | Readonly<{ kind: "cleanup"; cleanup: DockerCleanupState }>
  | Readonly<{ kind: "unavailable"; code: DockerErrorCode; retryable: boolean }>
> {
  if (snapshot.cleanup === "removed") return { kind: "cleanup", cleanup: "removed" }
  if (dockerExecutable === null) return { kind: "cleanup", cleanup: "pending" }
  if (snapshot.container !== null) {
    if (snapshot.reservation.schema === "goppi.docker_attempt_reservation.v3") {
      const inspected = await inspectContainer(
        dockerExecutable,
        snapshot.container.container_id,
        30_000,
      )
      if (inspected.kind === "unavailable") return inspected
      if (inspected.kind === "missing")
        return {
          kind: "cleanup",
          cleanup: await persistNoContainerCleanup(
            store,
            snapshot.reservation.attempt_id,
            snapshot.container.container_id,
          ),
        }
      if (!matchesReservationContainer(snapshot, inspected.state, snapshot.container.container_id))
        return unavailable("CONTAINER_IDENTITY_MISMATCH", false)
    }
    return {
      kind: "cleanup",
      cleanup: await cleanupContainer(
        store,
        dockerExecutable,
        snapshot.reservation.attempt_id,
        snapshot.container.container_id,
        30_000,
      ),
    }
  }
  const discovered = await inspectContainer(
    dockerExecutable,
    snapshot.reservation.container_name,
    30_000,
  )
  if (discovered.kind === "unavailable") return discovered
  if (discovered.kind === "missing")
    return {
      kind: "cleanup",
      cleanup: await persistNoContainerCleanup(store, snapshot.reservation.attempt_id),
    }
  if (!matchesReservationContainer(snapshot, discovered.state))
    return unavailable("CONTAINER_IDENTITY_MISMATCH", false)
  return {
    kind: "cleanup",
    cleanup: await cleanupContainer(
      store,
      dockerExecutable,
      snapshot.reservation.attempt_id,
      discovered.state.id,
      30_000,
    ),
  }
}

async function inspectImage(
  executable: string,
  imageReference: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<
  | Readonly<{ kind: "available"; identity: DockerImageIdentity }>
  | Readonly<{ kind: "unavailable"; code: DockerErrorCode; retryable: boolean }>
> {
  if (signal?.aborted) return unavailable("ABORTED", false)
  const daemon = await runDockerCli({
    executable,
    argv: ["version", "--format", "{{.Server.Version}}"],
    timeoutMs,
    outputLimitBytes: PREFLIGHT_OUTPUT_LIMIT,
    ...(signal === undefined ? {} : { signal }),
  })
  if (daemon.kind === "aborted") return unavailable("ABORTED", false)
  if (daemon.kind !== "completed" || daemon.exitCode !== 0)
    return unavailable("DOCKER_UNAVAILABLE", true)
  const result = await runDockerCli({
    executable,
    argv: ["image", "inspect", imageReference],
    timeoutMs,
    outputLimitBytes: PREFLIGHT_OUTPUT_LIMIT,
    ...(signal === undefined ? {} : { signal }),
  })
  if (result.kind === "aborted") return unavailable("ABORTED", false)
  if (result.kind === "spawn_error" && result.code === "DOCKER_DAEMON_BINDING_MISMATCH")
    return unavailable("DOCKER_UNAVAILABLE", true)
  if (result.kind !== "completed" || result.exitCode !== 0)
    return unavailable("IMAGE_UNAVAILABLE", true)
  try {
    const values = result.stdout.json()
    if (!Array.isArray(values) || values.length !== 1 || !isRecord(values[0])) throw new TypeError()
    const value = values[0]
    if (
      typeof value["Id"] !== "string" ||
      !/^sha256:[a-f0-9]{64}$/.test(value["Id"]) ||
      value["Os"] !== "linux" ||
      typeof value["Architecture"] !== "string" ||
      !Array.isArray(value["RepoDigests"]) ||
      !value["RepoDigests"].some(
        (repoDigest) =>
          typeof repoDigest === "string" && repoDigest.endsWith(`@${imageReference.split("@")[1]}`),
      )
    )
      return unavailable("IMAGE_IDENTITY_MISMATCH", false)
    return {
      kind: "available",
      identity: Object.freeze({
        imageId: value["Id"],
        platform: value["Os"],
        architecture: value["Architecture"],
      }),
    }
  } catch {
    return unavailable("IMAGE_IDENTITY_MISMATCH", false)
  }
}

async function createV12ContainerWithRecovery(
  input: Readonly<{
    store: DockerAttemptStore
    dockerExecutable: string
    request: DockerProcessRequest
    requestDigest: string
    reservation: DockerReservation
    ownerInstance: string
    projectScopeId: string
    name: string
    snapshotSource: string | undefined
    privateEnvironment: Readonly<Record<string, string>>
    signal: AbortSignal | undefined
  }>,
): Promise<V12CreateRecovery> {
  const startedAt = process.hrtime.bigint()
  const { request, signal, dockerExecutable } = input
  const timeoutMs = request.limits.docker_cli_timeout_ms
  const pauseMs = Math.max(1, Math.min(1_000, Math.floor(timeoutMs / 5)))
  let createResult: DockerCliResult = { kind: "aborted", ...NO_OUTPUT }
  let discovered: Exclude<DockerContainerInspection, { kind: "unavailable" }> = { kind: "missing" }
  let createCliSpawned = false

  const elapsed = (): number => Math.ceil(Number(process.hrtime.bigint() - startedAt) / 1_000_000)
  const cancelledResult = (): DockerCliResult => ({ kind: "aborted", ...NO_OUTPUT })
  const failed = (): V12CreateRecovery => ({
    kind: "failed",
    created: signal?.aborted ? cancelledResult() : createResult,
    discovered,
  })
  const failedWithCreate = (containerCreate: DockerContainerCreate): V12CreateRecovery => ({
    kind: "failed",
    created: signal?.aborted ? cancelledResult() : createResult,
    discovered,
    containerCreate,
  })
  const unresolved = (): V12CreateRecovery => ({
    kind: "unavailable",
    result: unresolvedCreateResult(),
  })
  const inspectNamed = async (
    calls: DockerContainerCreate["calls"],
  ): Promise<V12CreateRecovery | "missing"> => {
    const inspected = await inspectContainer(dockerExecutable, input.name, timeoutMs)
    if (!dockerDaemonSessionBindingValid() || inspected.kind === "unavailable") return unresolved()
    discovered = inspected
    if (inspected.kind === "missing") return "missing"
    const matchesAttempt = matchesReservationContainer(
      { reservation: input.reservation },
      inspected.state,
      inspected.state.id,
    )
    const untouched = matchesAttempt && !containerStarted(inspected.state)
    if (signal?.aborted)
      return matchesAttempt ? failedWithCreate({ calls, adopted: true }) : failed()
    return untouched
      ? {
          kind: "ready",
          containerId: inspected.state.id,
          containerCreate: { calls, adopted: true },
          preStartElapsedMs: elapsed(),
        }
      : matchesAttempt
        ? failedWithCreate({ calls, adopted: true })
        : failed()
  }
  const waitForRegistration = async (
    calls: DockerContainerCreate["calls"],
  ): Promise<V12CreateRecovery> => {
    for (let poll = 0; poll < LATE_CREATE_REGISTRATION_INSPECTIONS; poll += 1) {
      await waitForCreateRetry(pauseMs, undefined)
      const inspected = await inspectNamed(calls)
      if (inspected !== "missing") return inspected
    }
    return unresolved()
  }

  if (signal?.aborted) return failed()
  try {
    await input.store.persistContainerCreateIntent(request.attempt_id)
  } catch {
    return { kind: "unavailable", result: unavailable("STORAGE_FAILED", true) }
  }
  createResult = await createContainer(
    dockerExecutable,
    request,
    input.requestDigest,
    input.ownerInstance,
    input.projectScopeId,
    input.name,
    input.snapshotSource,
    input.privateEnvironment,
    signal,
    () => {
      createCliSpawned = true
    },
  )
  if (!dockerDaemonSessionBindingValid()) return unresolved()

  const containerId = createdContainerId(createResult)
  if (containerId !== null)
    return {
      kind: "ready",
      containerId,
      containerCreate: { calls: 1, adopted: false },
    }

  const inspected = await inspectNamed(1)
  if (inspected !== "missing") return inspected
  if (signal?.aborted && !createCliSpawned) return failed()
  if (createDefinitelyRejectedBeforeCreate(createResult, createCliSpawned)) return failed()
  return waitForRegistration(1)
}

function createdContainerId(result: DockerCliResult): string | null {
  if (result.kind !== "completed" || result.exitCode !== 0) return null
  const id = result.stdout.exactText()?.trim() ?? ""
  return /^[a-f0-9]{12,64}$/.test(id) ? id : null
}

function createDefinitelyRejectedBeforeCreate(
  result: DockerCliResult,
  cliSpawned: boolean,
): boolean {
  if (!cliSpawned) return true
  if (result.kind !== "completed" || result.exitCode === 0) return false
  // v1/v2 create always passes --pull=never. Only this explicit daemon refusal proves no create.
  const stderr = result.stderr.exactText()
  return (
    stderr !== null && /^(?:docker: )?Error response from daemon: No such image:/im.test(stderr)
  )
}

async function waitForCreateRetry(ms: number, signal: AbortSignal | undefined): Promise<boolean> {
  if (signal?.aborted) return false
  return await new Promise<boolean>((resolve) => {
    let settled = false
    const finish = (elapsed: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener("abort", abort)
      resolve(elapsed && !signal?.aborted)
    }
    const abort = (): void => finish(false)
    const timer = setTimeout(() => finish(true), ms)
    signal?.addEventListener("abort", abort, { once: true })
    if (signal?.aborted) abort()
  })
}

function createContainer(
  dockerExecutable: string,
  request: AnyDockerRequest,
  requestDigest: string,
  ownerInstance: string,
  projectScopeId: string,
  name: string,
  snapshotSource: string | undefined,
  privateEnvironment: Readonly<Record<string, string>>,
  signal?: AbortSignal,
  onSpawnSuccess?: () => void,
): Promise<DockerCliResult> {
  const environmentNames = [
    ...Object.keys(request.environment),
    ...(request.schema === "goppi.docker_process_request.v2"
      ? request.private_environment_names
      : []),
  ].sort()
  return runDockerCli({
    executable: dockerExecutable,
    argv: [
      ...DOCKER_CREATE_WITHOUT_PULL,
      "--name",
      name,
      ...ownedLabelArgs(request.attempt_id, requestDigest, ownerInstance, projectScopeId),
      "--user",
      request.schema === "goppi.docker_process_request.v3"
        ? dockerContainerUserText(request.user, requestDockerUserNamespace(request))
        : "65532:65532",
      "--interactive",
      "--read-only",
      "--tmpfs",
      `/tmp:rw,nosuid,nodev,size=${request.limits.tmpfs_bytes}`,
      ...(request.schema === "goppi.docker_process_request.v2"
        ? [
            "--tmpfs",
            `/work:rw,nosuid,nodev,mode=1777,size=${request.work_tmpfs_bytes}`,
            "--mount",
            `type=bind,${quoteMountCsv(`src=${snapshotSource ?? ""}`)},dst=/goppi/harness,readonly`,
          ]
        : []),
      ...(request.schema === "goppi.docker_process_request.v3"
        ? [
            "--tmpfs",
            "/work/.git:ro,nosuid,nodev,size=1048576,mode=0555",
            "--mount",
            `type=bind,${quoteMountCsv(`src=${snapshotSource ?? ""}`)},dst=/work`,
          ]
        : []),
      ...(request.schema === "goppi.docker_process_request.v4"
        ? [
            "--tmpfs",
            "/work/.git:ro,nosuid,nodev,size=1048576,mode=0555",
            "--mount",
            `type=bind,${quoteMountCsv(`src=${snapshotSource ?? ""}`)},dst=/work,readonly,bind-recursive=disabled`,
            "--mount",
            `type=bind,${quoteMountCsv(`src=${request.test.canonical_path}`)},dst=${request.test.target},readonly,bind-recursive=disabled`,
          ]
        : []),
      "--network",
      request.network,
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--memory",
      String(request.limits.memory_bytes),
      "--cpus",
      String(request.limits.cpu_count),
      "--pids-limit",
      String(request.limits.pids),
      "--log-driver",
      "json-file",
      "--log-opt",
      "max-size=1m",
      "--log-opt",
      "max-file=1",
      "--workdir",
      request.working_directory,
      "--entrypoint",
      request.executable,
      ...environmentNames.flatMap((name) => ["--env", name]),
      request.image_repo_digest,
      ...request.argv,
    ],
    timeoutMs: request.limits.docker_cli_timeout_ms,
    outputLimitBytes: PREFLIGHT_OUTPUT_LIMIT,
    environment: { ...request.environment, ...privateEnvironment },
    ...(signal === undefined ? {} : { signal }),
    ...(onSpawnSuccess === undefined ? {} : { onSpawnSuccess }),
  })
}

async function validateTaskWorldCalibrationSources(
  input: { readonly projectRoot: string; readonly workspaceRoot: string },
  request: TaskWorldDockerRequestV4,
): Promise<"WORKSPACE_SOURCE_INVALID" | "TEST_SOURCE_INVALID" | null> {
  const parent = join(input.workspaceRoot, request.attempt_id)
  const workspacePath = join(parent, "workspace")
  const testDirectory = join(parent, "test")
  // The validated request names its script's leaf: the hidden test, or an exercise beside it.
  const testPath = join(input.workspaceRoot, request.test.source_leaf_relative)
  try {
    if (!isAbsolute(input.workspaceRoot) || resolve(input.workspaceRoot) !== input.workspaceRoot)
      return "WORKSPACE_SOURCE_INVALID"
    const project = realpathSync(input.projectRoot)
    if (
      input.workspaceRoot === project ||
      input.workspaceRoot.startsWith(`${project}${sep}`) ||
      project.startsWith(`${input.workspaceRoot}${sep}`) ||
      request.workspace.canonical_path !== workspacePath ||
      request.workspace.source_leaf_relative !== `${request.attempt_id}/workspace`
    )
      return "WORKSPACE_SOURCE_INVALID"
    for (const path of [input.workspaceRoot, parent, workspacePath]) {
      const stats = lstatSync(path, { bigint: true })
      if (!stats.isDirectory() || stats.isSymbolicLink() || realpathSync(path) !== path)
        return "WORKSPACE_SOURCE_INVALID"
    }
    const stats = lstatSync(workspacePath, { bigint: true })
    const identity = request.workspace.identity
    if (
      identity.dev !== stats.dev.toString() ||
      identity.ino !== stats.ino.toString() ||
      identity.uid !== Number(stats.uid) ||
      identity.gid !== Number(stats.gid) ||
      identity.mode !== Number(stats.mode)
    )
      return "WORKSPACE_SOURCE_INVALID"
    const observed = scanTaskWorldWorkspace(workspacePath)
    if (
      canonicalJson(observed.files) !== canonicalJson(request.workspace.files) ||
      taskWorldBaseInventoryDigest(observed.files) !== request.workspace.inventory_digest
    )
      return "WORKSPACE_SOURCE_INVALID"
  } catch {
    return "WORKSPACE_SOURCE_INVALID"
  }
  try {
    if (
      request.test.canonical_path !== testPath ||
      dirname(testPath) !== testDirectory ||
      !request.test.source_leaf_relative.startsWith(`${request.attempt_id}/test/`)
    )
      return "TEST_SOURCE_INVALID"
    const owner = process.geteuid?.()
    if (owner === undefined) return "TEST_SOURCE_INVALID"
    for (const path of [parent, testDirectory]) {
      const directory = lstatSync(path, { bigint: true })
      if (
        !directory.isDirectory() ||
        directory.isSymbolicLink() ||
        realpathSync(path) !== path ||
        directory.uid !== BigInt(owner) ||
        (directory.mode & 0o077n) !== 0n
      )
        return "TEST_SOURCE_INVALID"
    }
    const handle = await openNonBlockingNoFollow(testPath)
    try {
      const before = await handle.stat({ bigint: true })
      const identity = request.test.identity
      if (
        !before.isFile() ||
        before.nlink !== 1n ||
        (before.mode & 0o777n) !== 0o444n ||
        owner !== Number(before.uid) ||
        identity.dev !== before.dev.toString() ||
        identity.ino !== before.ino.toString() ||
        identity.uid !== Number(before.uid) ||
        identity.gid !== Number(before.gid) ||
        identity.mode !== Number(before.mode) ||
        request.test.size_bytes !== Number(before.size)
      )
        return "TEST_SOURCE_INVALID"
      const bytes = await readFileAtMost(handle, 32_768)
      const after = await handle.stat({ bigint: true })
      const pathAfter = await lstat(testPath, { bigint: true })
      if (
        bytes.length !== Number(before.size) ||
        !sameCalibrationTestFile(before, after) ||
        !sameCalibrationTestFile(before, pathAfter) ||
        request.test.sha256 !== `sha256:${createHash("sha256").update(bytes).digest("hex")}`
      )
        return "TEST_SOURCE_INVALID"
    } finally {
      await handle.close()
    }
  } catch {
    return "TEST_SOURCE_INVALID"
  }
  return null
}

/** The fixed loader's input marker: the first line of the output the receipt vouches for. */
function calibrationInputCheck(
  output: CapturedOutput | null,
  request: TaskWorldDockerRequestV4,
): "matches_request" | "unavailable" {
  if (output === null) return "unavailable"
  const stdout = output.stdout.bytes()
  const end = stdout.indexOf(0x0a)
  if (end < 1 || end > 1_024) return "unavailable"
  try {
    const value = parseUtf8Json(stdout.subarray(0, end))
    if (
      !isRecord(value) ||
      Object.keys(value).length !== 4 ||
      value["schema"] !== "goppi.task_world_calibration_input_check.v1" ||
      value["workspace_inventory_digest"] !== request.workspace.inventory_digest ||
      value["test_sha256"] !== request.test.sha256 ||
      value["status"] !== "matches_request"
    )
      return "unavailable"
    return "matches_request"
  } catch {
    return "unavailable"
  }
}

/**
 * Records the one input check of a v4 run whose receipt is journaled, for its first owner and for a
 * resumed run alike: the fixed loader's marker read from the output the receipt vouches for, the
 * sources checked now, and the receipt's own end (`calibrationInputStatus`). Stored output that
 * fails that vouching is no input to retry: the check records it unverified. A failure that may
 * clear is thrown.
 */
async function recordCalibrationInputCheck(
  store: DockerAttemptStore,
  request: TaskWorldDockerRequestV4,
  roots: { readonly projectRoot: string; readonly workspaceRoot: string },
  receipt: DockerProcessReceipt,
  mountCheckDigest: string,
): Promise<void> {
  let marker: "matches_request" | "unavailable" | "output_unreadable"
  try {
    marker = calibrationInputCheck(await store.readCalibrationOutput(request.attempt_id), request)
  } catch (cause) {
    if (storageFailureMayClear(cause)) throw cause
    marker = "output_unreadable"
  }
  const sourceError = await validateTaskWorldCalibrationSources(roots, request)
  await store.persistCalibrationInputCheck(
    sealTaskWorldCalibrationInputCheck({
      schema: "goppi.task_world_calibration_input_check.v1",
      attempt_id: request.attempt_id,
      request_digest: receipt.request_digest,
      mount_check_digest: mountCheckDigest,
      receipt_digest: receipt.content_digest,
      status: calibrationInputStatus(receipt, marker, sourceError),
    }),
  )
}

/** A journaled run whose owner left before its input check gets that check, as its owner would. */
async function resumeCalibrationInputCheck(
  store: DockerAttemptStore,
  snapshot: DockerAttemptSnapshot,
  request: TaskWorldDockerRequestV4,
  roots: { readonly projectRoot: string; readonly workspaceRoot: string },
): Promise<TaskWorldCalibrationObservation> {
  if (
    snapshot.mountCheck?.schema !== "goppi.task_world_calibration_mount_checked.v1" ||
    snapshot.receipt === null
  )
    return unavailable("INPUT_CHECK_INCOMPLETE", true)
  try {
    await recordCalibrationInputCheck(
      store,
      request,
      roots,
      snapshot.receipt,
      snapshot.mountCheck.content_digest,
    )
    const completed = await store.inspect(request.attempt_id)
    return completed === null ? unavailable("STORAGE_FAILED", true) : calibrationRecorded(completed)
  } catch (cause) {
    return unavailable("STORAGE_FAILED", storageFailureMayClear(cause))
  }
}

/** The Docker calls a v3/v4 mount check makes after the look: its one full inspection. */
const MOUNT_CHECK_DOCKER_CALLS = 1

async function inspectTaskWorldContainer(
  executable: string,
  containerId: string,
  request: TaskWorldDockerRequestV3,
): Promise<TaskWorldMountCheckpoint | DockerUnavailable | null> {
  const inspected = await runDockerCli({
    executable,
    argv: ["container", "inspect", containerId],
    timeoutMs: request.limits.docker_cli_timeout_ms,
    outputLimitBytes: PREFLIGHT_OUTPUT_LIMIT,
  })
  if (inspected.kind !== "completed" || inspected.exitCode !== 0)
    return unavailable("DOCKER_UNAVAILABLE", true)
  try {
    const parsed = inspected.stdout.json()
    if (!Array.isArray(parsed) || parsed.length !== 1 || !isRecord(parsed[0])) return null
    const value = parsed[0]
    const config = value["Config"]
    const host = value["HostConfig"]
    const mounts = value["Mounts"]
    const workspaceMount = Array.isArray(mounts)
      ? mounts.find((mount) => isRecord(mount) && mount["Destination"] === "/work")
      : undefined
    if (
      value["Id"] !== containerId ||
      !isRecord(config) ||
      !isRecord(host) ||
      !Array.isArray(mounts) ||
      mounts.length !== 1 ||
      !isRecord(workspaceMount) ||
      workspaceMount["Type"] !== "bind" ||
      workspaceMount["Source"] !== request.workspace.canonical_path ||
      workspaceMount["RW"] !== true ||
      config["User"] !==
        dockerContainerUserText(request.user, requestDockerUserNamespace(request)) ||
      config["WorkingDir"] !== "/work" ||
      host["ReadonlyRootfs"] !== true ||
      host["NetworkMode"] !== "none" ||
      host["Memory"] !== request.limits.memory_bytes ||
      host["NanoCpus"] !== request.limits.cpu_count * 1_000_000_000 ||
      host["PidsLimit"] !== request.limits.pids ||
      host["Privileged"] !== false ||
      !Array.isArray(host["CapDrop"]) ||
      !host["CapDrop"].includes("ALL") ||
      !Array.isArray(host["SecurityOpt"]) ||
      !host["SecurityOpt"].some(
        (option: unknown) => typeof option === "string" && option.startsWith("no-new-privileges"),
      ) ||
      !isRecord(host["Tmpfs"]) ||
      typeof host["Tmpfs"]["/tmp"] !== "string" ||
      host["Tmpfs"]["/work/.git"] !== "ro,nosuid,nodev,size=1048576,mode=0555" ||
      "/work" in host["Tmpfs"]
    )
      return null
    return sealTaskWorldMountCheckpoint({
      schema: "goppi.task_world_mount_checked.v1",
      container_id: containerId,
      source: request.workspace.canonical_path,
      target: "/work",
      rw: true,
      git_tmpfs: "ro,nosuid,nodev,size=1048576,mode=0555",
      user: dockerContainerUserText(request.user, requestDockerUserNamespace(request)),
      network: "none",
      readonly_rootfs: true,
      memory_bytes: request.limits.memory_bytes,
      nano_cpus: request.limits.cpu_count * 1_000_000_000,
      pids: request.limits.pids,
    })
  } catch {
    return null
  }
}

async function inspectTaskWorldCalibrationContainer(
  executable: string,
  containerId: string,
  request: TaskWorldDockerRequestV4,
): Promise<TaskWorldCalibrationMountCheckpoint | DockerUnavailable | null> {
  const inspected = await runDockerCli({
    executable,
    argv: ["container", "inspect", containerId],
    timeoutMs: request.limits.docker_cli_timeout_ms,
    outputLimitBytes: PREFLIGHT_OUTPUT_LIMIT,
  })
  if (inspected.kind !== "completed" || inspected.exitCode !== 0)
    return unavailable("DOCKER_UNAVAILABLE", true)
  try {
    const parsed = inspected.stdout.json()
    if (!Array.isArray(parsed) || parsed.length !== 1 || !isRecord(parsed[0])) return null
    const value = parsed[0]
    const config = value["Config"]
    const host = value["HostConfig"]
    const mounts = value["Mounts"]
    if (!isRecord(config) || !isRecord(host) || !Array.isArray(mounts)) return null
    const workspaceMount = mounts.find(
      (mount) => isRecord(mount) && mount["Destination"] === "/work",
    )
    const testMount = mounts.find(
      (mount) => isRecord(mount) && mount["Destination"] === request.test.target,
    )
    const configuredMounts = host["Mounts"]
    const configuredWorkspace = Array.isArray(configuredMounts)
      ? configuredMounts.find((mount) => isRecord(mount) && mount["Target"] === "/work")
      : undefined
    const configuredTest = Array.isArray(configuredMounts)
      ? configuredMounts.find((mount) => isRecord(mount) && mount["Target"] === request.test.target)
      : undefined
    if (
      value["Id"] !== containerId ||
      mounts.length !== 2 ||
      !isRecord(workspaceMount) ||
      !isRecord(testMount) ||
      !Array.isArray(configuredMounts) ||
      configuredMounts.length !== 2 ||
      !isRecord(configuredWorkspace) ||
      !isRecord(configuredTest) ||
      configuredWorkspace["Type"] !== "bind" ||
      configuredWorkspace["Source"] !== request.workspace.canonical_path ||
      configuredWorkspace["ReadOnly"] !== true ||
      !isRecord(configuredWorkspace["BindOptions"]) ||
      configuredWorkspace["BindOptions"]["NonRecursive"] !== true ||
      configuredTest["Type"] !== "bind" ||
      configuredTest["Source"] !== request.test.canonical_path ||
      configuredTest["ReadOnly"] !== true ||
      !isRecord(configuredTest["BindOptions"]) ||
      configuredTest["BindOptions"]["NonRecursive"] !== true ||
      workspaceMount["Type"] !== "bind" ||
      workspaceMount["Source"] !== request.workspace.canonical_path ||
      workspaceMount["RW"] !== false ||
      testMount["Type"] !== "bind" ||
      testMount["Source"] !== request.test.canonical_path ||
      testMount["RW"] !== false ||
      config["User"] !== "65532:65532" ||
      config["WorkingDir"] !== "/work" ||
      !Array.isArray(config["Entrypoint"]) ||
      config["Entrypoint"].length !== 1 ||
      config["Entrypoint"][0] !== "/usr/local/bin/node" ||
      !Array.isArray(config["Cmd"]) ||
      config["Cmd"].length !== 3 ||
      config["Cmd"][0] !== "--input-type=module" ||
      config["Cmd"][1] !== "-e" ||
      config["Cmd"][2] !== request.argv[2] ||
      host["ReadonlyRootfs"] !== true ||
      host["NetworkMode"] !== "none" ||
      host["Memory"] !== request.limits.memory_bytes ||
      host["NanoCpus"] !== request.limits.cpu_count * 1_000_000_000 ||
      host["PidsLimit"] !== request.limits.pids ||
      host["Privileged"] !== false ||
      !Array.isArray(host["CapDrop"]) ||
      !host["CapDrop"].includes("ALL") ||
      !Array.isArray(host["SecurityOpt"]) ||
      !host["SecurityOpt"].some(
        (option: unknown) => typeof option === "string" && option.startsWith("no-new-privileges"),
      ) ||
      !isRecord(host["Tmpfs"]) ||
      typeof host["Tmpfs"]["/tmp"] !== "string" ||
      host["Tmpfs"]["/work/.git"] !== "ro,nosuid,nodev,size=1048576,mode=0555" ||
      "/work" in host["Tmpfs"]
    )
      return null
    return sealTaskWorldCalibrationMountCheckpoint({
      schema: "goppi.task_world_calibration_mount_checked.v1",
      container_id: containerId,
      workspace_source: request.workspace.canonical_path,
      workspace_target: "/work",
      workspace_rw: false,
      test_source: request.test.canonical_path,
      test_target: request.test.target,
      test_rw: false,
      git_tmpfs: "ro,nosuid,nodev,size=1048576,mode=0555",
      user: "65532:65532",
      network: "none",
      readonly_rootfs: true,
      memory_bytes: request.limits.memory_bytes,
      nano_cpus: request.limits.cpu_count * 1_000_000_000,
      pids: request.limits.pids,
    })
  } catch {
    return null
  }
}

async function persistObservedWithoutContainer(
  store: DockerAttemptStore,
  request: AnyDockerRequest,
  requestDigest: string,
  image: DockerImageIdentity,
  reason: DockerTerminalReason,
  cli: DockerCliResult,
): Promise<DockerProcessObservation> {
  const process = processOutcome(cli, reason, null)
  const receipt = createReceipt({
    request,
    requestDigest,
    image,
    containerId: null,
    reason,
    state: null,
    output: null,
  })
  try {
    await store.persistTerminalObserved(request.attempt_id, receipt)
    await store.persistReceipt(request.attempt_id, receipt)
    return { kind: "observed", process, output: NO_OUTPUT, receipt, cleanup: "pending" }
  } catch {
    return unavailable("STORAGE_FAILED", true)
  }
}

/** v1-v4: a container found after a failed create is concluded, never started (v5 adopts it). */
async function reconcileCreateFailure(
  store: DockerAttemptStore,
  dockerExecutable: string,
  reservation: DockerReservation,
  request: AnyDockerRequest,
  requestDigest: string,
  image: DockerImageIdentity,
  created: DockerCliResult,
  previouslyDiscovered?: Exclude<DockerContainerInspection, { kind: "unavailable" }>,
  containerCreate?: DockerContainerCreate,
): Promise<DockerProcessObservation> {
  const discovered =
    previouslyDiscovered ??
    (await inspectContainer(
      dockerExecutable,
      reservation.container_name,
      request.limits.docker_cli_timeout_ms,
    ))
  if (discovered.kind === "unavailable") return discovered
  if (discovered.kind === "missing") {
    if (
      request.schema === "goppi.docker_process_request.v4" &&
      request.operation === "task_world_attempt_acceptance"
    ) {
      const persisted = await persistTaskWorldObservedPrestartClosure(
        store,
        request,
        requestDigest,
        image,
        null,
        [],
        true,
        "start_not_issued_and_absent",
      )
      const snapshot = persisted ? await store.inspect(request.attempt_id) : null
      if (snapshot?.receipt === null || snapshot === null)
        return unavailable("STORAGE_FAILED", true)
      return {
        kind: "observed",
        process: processOutcome(created, "interrupted_before_start", null),
        output: NO_OUTPUT,
        receipt: snapshot.receipt,
        cleanup: snapshot.cleanup,
      }
    }
    return persistObservedWithoutContainer(
      store,
      request,
      requestDigest,
      image,
      request.schema === "goppi.docker_process_request.v3" ||
        request.schema === "goppi.docker_process_request.v4"
        ? "interrupted_before_start"
        : created.kind === "aborted"
          ? "aborted"
          : "transport_failed",
      created,
    )
  }
  if (!matchesReservationContainer({ reservation }, discovered.state))
    return unavailable("CONTAINER_IDENTITY_MISMATCH", false)
  const checkpoint: DockerContainerCheckpoint = Object.freeze({
    schema: "goppi.docker_container_created.v1",
    container_id: discovered.state.id,
    container_name: discovered.state.name,
    image_id: discovered.state.imageId,
  })
  try {
    if (containerCreate !== undefined)
      await store.persistContainerCreateOutcome(request.attempt_id, {
        container_id: checkpoint.container_id,
        ...containerCreate,
      })
    await store.persistContainer(request.attempt_id, checkpoint)
    // No start was requested, so a container that does not run has ended; one that runs is ended
    // before the receipt, like every other concluded container.
    const end = await endAttemptContainer({
      executable: dockerExecutable,
      id: discovered.state.id,
      timeoutMs: request.limits.docker_cli_timeout_ms,
      startRequested: false,
      observed: discovered,
    })
    if (end.kind === "unconfirmed")
      return unavailable("DOCKER_UNAVAILABLE", true, "WORKLOAD_END_UNCONFIRMED")
    if (request.schema === "goppi.docker_process_request.v4") {
      if (end.disposition === "observed_stopped") {
        const removed = await removeContainerWithDisposition(
          dockerExecutable,
          discovered.state.id,
          request.limits.docker_cli_timeout_ms,
        )
        if (removed === "unavailable") return unavailable("DOCKER_UNAVAILABLE", true)
      }
      const states = end.state === null ? [discovered.state] : [discovered.state, end.state]
      const persisted = await persistTaskWorldObservedPrestartClosure(
        store,
        request,
        requestDigest,
        image,
        discovered.state.id,
        states,
        end.state !== null && !containerStarted(discovered.state) && !containerStarted(end.state),
        "start_not_issued_and_absent",
      )
      const current = persisted ? await store.inspect(request.attempt_id) : null
      if (current?.receipt === null || current === null) return unavailable("STORAGE_FAILED", true)
      return {
        kind: "observed",
        process: processOutcome(created, current.receipt.termination_reason, end.state),
        output: NO_OUTPUT,
        receipt: current.receipt,
        cleanup: current.cleanup,
      }
    }
    const reason: DockerTerminalReason =
      request.schema === "goppi.docker_process_request.v3"
        ? "interrupted_before_start"
        : created.kind === "aborted"
          ? "aborted"
          : "transport_failed"
    const process = processOutcome(created, reason, end.state)
    const output = reason === "aborted" ? { stdout: created.stdout, stderr: created.stderr } : null
    const receipt = createReceipt({
      request,
      requestDigest,
      image,
      containerId: discovered.state.id,
      reason,
      state: end.state,
      output,
    })
    await store.persistTerminalObserved(request.attempt_id, receipt)
    await store.persistReceipt(request.attempt_id, receipt)
    const cleanup = await cleanupContainer(
      store,
      dockerExecutable,
      request.attempt_id,
      discovered.state.id,
      request.limits.docker_cli_timeout_ms,
    )
    return { kind: "observed", process, output: output ?? NO_OUTPUT, receipt, cleanup }
  } catch {
    // As in `executeReserved`: nothing is concluded here, so only spending stops.
    await killOwnedContainer(
      dockerExecutable,
      discovered.state.id,
      request.limits.docker_cli_timeout_ms,
    )
    return unavailable("STORAGE_FAILED", true)
  }
}

/** v1-v4 candidate cleanup journals `50` itself; v5 pods use `removeTaskWorldPiContainer`. */
async function cleanupContainer(
  store: DockerAttemptStore,
  executable: string,
  attemptId: string,
  id: string,
  timeoutMs: number,
): Promise<DockerCleanupState> {
  try {
    const snapshot = await store.inspect(attemptId)
    if (
      snapshot?.reservation.schema === "goppi.docker_attempt_reservation.v3" ||
      snapshot?.reservation.schema === "goppi.docker_attempt_reservation.v4"
    ) {
      const inspected = await inspectContainer(executable, id, timeoutMs)
      if (!dockerDaemonSessionBindingValid()) return "pending"
      if (inspected.kind === "unavailable") return "pending"
      if (inspected.kind === "missing") {
        await store.persistCleanup(attemptId, id)
        return "removed"
      }
      if (!matchesReservationContainer(snapshot, inspected.state, id)) return "pending"
    }
  } catch {
    return "pending"
  }
  if (!(await removeContainer(executable, id, timeoutMs))) return "pending"
  if (!dockerDaemonSessionBindingValid()) return "pending"
  try {
    await store.persistCleanup(attemptId, id)
    return "removed"
  } catch {
    return "pending"
  }
}

async function persistNoContainerCleanup(
  store: DockerAttemptStore,
  attemptId: string,
  containerId: string | null = null,
): Promise<DockerCleanupState> {
  try {
    await store.persistCleanup(attemptId, containerId)
    return "removed"
  } catch {
    return "pending"
  }
}

/**
 * The one judgment that a container this executor created is the attempt's and untouched, made at
 * the look after its creation: Docker reports it as the attempt's, and no start.
 */
function createdForAttempt(
  attempt: Pick<DockerAttemptSnapshot, "reservation">,
  state: DockerContainerState,
  containerId: string,
): boolean {
  return matchesReservationContainer(attempt, state, containerId) && !containerStarted(state)
}

/** Docker reports the container as the attempt's: its ID, name, image and every reservation label. */
function matchesReservationContainer(
  snapshot: Pick<DockerAttemptSnapshot, "reservation">,
  state: DockerContainerState,
  expectedContainerId?: string,
): boolean {
  return matchesAttemptContainer(
    snapshot.reservation,
    state,
    { name: snapshot.reservation.container_name, imageId: snapshot.reservation.image_id },
    expectedContainerId,
  )
}

/**
 * The one rule for a concluded v4 run's answer, from its journal alone, the same to its first owner
 * and to a resumed or replayed run: an input check that refuses the run answers that refusal; a
 * check still expected keeps the run in progress, and a run that can never get one is concluded
 * unverified; null when the run stands, so the verdict rules read its journal.
 */
function calibrationRefusal(
  snapshot: DockerAttemptSnapshot,
  receipt: DockerProcessReceipt,
): DockerUnavailable | null {
  const status = snapshot.calibrationInputCheck?.status
  if (status === "workspace_changed") return unavailable("WORKSPACE_SOURCE_INVALID", false)
  if (status === "test_changed") return unavailable("TEST_SOURCE_INVALID", false)
  if (status === "marker_missing") return unavailable("INPUT_BINDING_MISMATCH", false)
  // A pre-mount unknown under a new profile has no output to check and no positive verdict.
  if (
    status === undefined &&
    receipt.termination_reason !== "interrupted_before_start" &&
    !dockerSnapshotHasFinalPreMountUnknown(snapshot)
  )
    return unavailable("INPUT_CHECK_INCOMPLETE", inputCheckExpected(receipt))
  return null
}

/** A resumed or replayed v4 run's answer: its journal's refusal, or its recorded receipt. */
function calibrationRecorded(snapshot: DockerAttemptSnapshot) {
  if (snapshot.receipt === null) return unavailable("INPUT_CHECK_INCOMPLETE", true)
  return (
    calibrationRefusal(snapshot, snapshot.receipt) ?? recorded(snapshot.receipt, snapshot.cleanup)
  )
}

async function resolvePrivateEnvironment(
  request: DockerProcessRequest,
  options: DockerExecutionOptions | undefined,
): Promise<Readonly<Record<string, string>> | null> {
  if (request.schema === "goppi.docker_process_request.v1") {
    return options?.privateEnvironment === undefined ? Object.freeze({}) : null
  }
  let environment: Readonly<Record<string, string>>
  try {
    environment = (await options?.privateEnvironment?.()) ?? {}
  } catch {
    return null
  }
  if (!isRecord(environment)) return null
  const names = Object.keys(environment).sort()
  if (
    names.length !== request.private_environment_names.length ||
    names.some((name, index) => name !== request.private_environment_names[index]) ||
    Object.values(environment).some(
      (value) =>
        typeof value !== "string" ||
        value.includes("\0") ||
        Buffer.byteLength(value, "utf8") > 1024 * 1024,
    )
  ) {
    return null
  }
  return Object.freeze({ ...environment })
}

function quoteMountCsv(value: string): string {
  return `"${value.replaceAll('"', '""')}"`
}
