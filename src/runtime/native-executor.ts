import { lstat, realpath } from "node:fs/promises"
import { hostname } from "node:os"
import { basename, join, relative, resolve, sep } from "node:path"
import { NO_OUTPUT } from "./captured-stream.js"
import type { LocalProcessExecutionOptions } from "./local-process-contracts.js"
import { removeRunsOfDeadOwners } from "./native-abandoned-runs.js"
import { placeNativeExecutable, reuseNativeExecutable } from "./native-cache.js"
import {
  type AnyLocalNativeExecutor,
  type AnyNativeProcessRequest,
  type AnyNativeSnapshotValidator,
  isNativeEnvironmentName,
  type LocalNativeExecutor,
  NativeAttemptIdSchema,
  type NativeErrorCode,
  type NativeProcessObservation,
  type NativeRecoveryResult,
  validateAnyNativeProcessRequest,
} from "./native-contracts.js"
import { isNoSpace, saysNoSpace, warnOfFullPlace } from "./native-full-place.js"
import { runNativeProcess } from "./native-kernel.js"
import { NativeMaterialError, readNativeExecutable } from "./native-material.js"
import { isSupportedNativePlatform } from "./native-platform.js"
import { nativeTerminalReason, receiptForObservation, unknownReceipt } from "./native-receipt.js"
import {
  createNativeRunDirectory,
  locateNativeRunRoot,
  NativeRunDirectoryError,
  type OwnedNativeRunDirectory,
  projectPackageType,
  removeNativeRunDirectory,
} from "./native-run-directory.js"
import {
  copyNativeHarnessSnapshot,
  relocateNativePath,
  searchPathOutsideProject,
} from "./native-run-launch.js"
import {
  createNativeAttemptStore,
  type NativeAttemptSnapshot,
  type NativeAttemptStore,
  NativeStorageError,
  nativeAttemptDirectory,
} from "./native-store.js"

class NativeSpawnAdmissionRejected extends Error {
  constructor(readonly rejection: unknown) {
    super("NATIVE_SPAWN_ADMISSION_REJECTED")
  }
}

export function createLocalNativeExecutor(
  input: Readonly<{
    projectRoot: string
    snapshotValidator: AnyNativeSnapshotValidator
    beforeSpawn?: () => Promise<void>
    /**
     * Throws `NativeRunDirectoryError` when no directory can hold a run, and gives no result. For a
     * caller whose same command continues the work after the user made a place.
     */
    refuseWithoutPlace?: boolean
  }>,
): LocalNativeExecutor & AnyLocalNativeExecutor {
  const hostPath = process.env["PATH"] ?? "/usr/bin:/bin"
  // Lazy initialization avoids manufacturing state for unsupported platforms or invalid requests.
  let storePromise: Promise<NativeAttemptStore> | undefined
  const store = (): Promise<NativeAttemptStore> => {
    storePromise ??= createNativeAttemptStore(input.projectRoot)
    return storePromise
  }
  // This hint selects a comparison strategy only. Each launch reads both files in full.
  let previous: AnyNativeProcessRequest["executable"] | undefined
  const active = new Set<string>()
  // Before the first run below a root, the directories that dead runs of this project left there are
  // removed. The root itself is prepared for each run: the system or the user can remove it while
  // this process lives.
  const swept = new Map<string, Promise<void>>()
  const runRoot = async (storage: NativeAttemptStore): Promise<string> => {
    const root = await locateNativeRunRoot(storage.root)
    let sweep = swept.get(root)
    if (sweep === undefined) {
      sweep = removeRunsOfDeadOwners(storage, root, async (attemptId) => {
        if (active.has(attemptId)) return true
        const snapshot = await storage.inspect(attemptId)
        return snapshot === null || ownerMayBeAlive(snapshot)
      })
      swept.set(root, sweep)
      // A failure can pass: the next run tries again.
      sweep.catch(() => swept.delete(root))
    }
    await sweep
    return root
  }
  return Object.freeze({
    execute: async (requestInput, options) => {
      if (!isSupportedNativePlatform(process.platform))
        return unavailable("NATIVE_PLATFORM_UNSUPPORTED", false)
      const validated = validateAnyNativeProcessRequest(requestInput)
      if (!validated.ok) return unavailable(validated.code, false)
      const { request, requestDigest } = validated
      if (options?.signal?.aborted) return unavailable("ABORTED", false)
      let storage: NativeAttemptStore
      try {
        storage = await store()
      } catch (cause) {
        if (cause instanceof Error) return unavailable("STORAGE_FAILED", true)
        throw cause
      }
      /** Where Goppi writes now, to name the place when it is full. */
      let writingTo = join(storage.root, ".goppi")
      try {
        const existing = await storage.inspect(request.attempt_id)
        if (existing !== null) return existingResult(existing, requestDigest)
        const repeated =
          previous?.path === request.executable.path &&
          previous.content_digest === request.executable.content_digest
        const initial = repeated
          ? undefined
          : await readNativeExecutable(request, options?.maxExecutableBytes)
        // No attempt is reserved when no directory outside the project can hold the run.
        const root = await runRoot(storage).catch(async (cause: unknown) => {
          // The paired read was deferred until placement. Preserve the original
          // source-first error priority even when placement cannot be reached.
          if (repeated) await readNativeExecutable(request, options?.maxExecutableBytes)
          throw cause
        })
        const reused = repeated
          ? await reuseNativeExecutable(
              storage.root,
              request,
              options?.maxExecutableBytes,
              request.operation === "verifier" && !(await isOwnNode(request)),
            )
          : undefined
        const material =
          initial ??
          reused?.material ??
          (await readNativeExecutable(request, options?.maxExecutableBytes))
        // An executable runs under its requested name, by which multi-call executables pick their
        // function (BusyBox reads argv[0], Ubuntu's Rust coreutils the kernel's AT_EXECFN): in
        // place when its whole link chain is protected, so the kernel follows the links itself,
        // and otherwise as a private copy that keeps the name (echo for /bin/echo, not busybox).
        // The copy stands outside the project, as the run directory does.
        const executable =
          reused?.executable ??
          (material.executionSource === "verified_host_system_path"
            ? request.executable.path
            : await placeNativeExecutable(storage.root, {
                digest: request.executable.content_digest,
                name: basename(request.executable.path),
                material,
                unlisted: request.operation === "verifier" && !(await isOwnNode(request)),
              }))
        previous =
          material.executionSource === "private_content_snapshot" && material.libraries.length === 0
            ? request.executable
            : undefined
        await input.snapshotValidator(storage.root, request.harness_snapshot)
        const environment = await privateEnvironment(request, options)
        if (environment === null) return unavailable("PRIVATE_ENVIRONMENT_INVALID", false)
        if (options?.signal?.aborted) return unavailable("ABORTED", false)
        const reservation = await storage.reserve({
          attempt_id: request.attempt_id,
          request_digest: requestDigest,
          executable_digest: request.executable.content_digest,
          ...(material.libraryClosureDigest === undefined
            ? {}
            : { library_closure_digest: material.libraryClosureDigest }),
          executable_source: material.executionSource,
          profile_identity_digest: request.profile_identity_digest,
          snapshot_digest: request.harness_snapshot.source_digest,
        })
        if (reservation.kind === "existing")
          return existingResult(reservation.snapshot, requestDigest)
        active.add(request.attempt_id)
        // The working directory, HOME, the temporary directory and the harness files of the
        // process all stand outside the project.
        writingTo = root
        const run = await createNativeRunDirectory(
          storage,
          root,
          request.attempt_id,
          await projectPackageType(storage.root),
        )
        let launch: Parameters<typeof runNativeProcess>[0]
        try {
          const cwd = await validateWorkingDirectory(run.work, request.working_directory_relative)
          // The request names harness files in the project. The process gets a copy of them, and
          // each path of the snapshot in its arguments and environment names the copy.
          const projectRoots = [storage.root, resolve(input.projectRoot)] as const
          const snapshots = [
            ...projectRoots.map((projectRoot) =>
              join(projectRoot, request.harness_snapshot.source_leaf_relative),
            ),
            // The verifier of an answer assessment names its file from this working directory, which
            // was the one of the process. Stored requests hold that path, so it stays readable.
            relative(
              join(
                nativeAttemptDirectory(storage.root, request.attempt_id),
                "work",
                request.working_directory_relative,
              ),
              join(storage.root, request.harness_snapshot.source_leaf_relative),
            ),
          ]
          await copyNativeHarnessSnapshot(
            join(storage.root, request.harness_snapshot.source_leaf_relative),
            run.snapshot,
          )
          const relocate = (value: string) => relocateNativePath(value, snapshots, run.snapshot)
          // Validate bound snapshot immediately before the sole spawn boundary.
          await input.snapshotValidator(storage.root, request.harness_snapshot)
          // A file run in place is read again here: still the same bytes, and still in place.
          if (
            material.executionSource === "verified_host_system_path" &&
            (await readNativeExecutable(request, options?.maxExecutableBytes)).executionSource !==
              "verified_host_system_path"
          )
            throw new NativeMaterialError("EXECUTABLE_IDENTITY_MISMATCH")
          launch = {
            executable,
            argv: request.argv.map(relocate),
            cwd,
            stdin: request.stdin.content,
            durableAttempt: {
              project_root: storage.root,
              attempt_id: request.attempt_id,
              request_digest: requestDigest,
              run_directory: {
                path: run.root,
                dev: String(run.owned.identity.dev),
                ino: String(run.owned.identity.ino),
              },
            },
            onLateNoStart: () => void concludeCleanup(storage, run.owned),
            limits: request.limits,
            environment: {
              ...Object.fromEntries(
                Object.entries({ ...request.environment, ...environment }).map(
                  ([name, value]) => [name, relocate(value)] as const,
                ),
              ),
              PATH: await searchPathOutsideProject(hostPath, projectRoots),
              HOME: run.home,
              TMPDIR: run.tmp,
              TMP: run.tmp,
              TEMP: run.tmp,
            },
            ...(options?.signal === undefined ? {} : { signal: options.signal }),
            ...(options?.onStdoutChunk === undefined
              ? {}
              : { onStdoutChunk: options.onStdoutChunk }),
            ...(options?.dropStdoutLine === undefined
              ? {}
              : { dropStdoutLine: options.dropStdoutLine }),
          }
          try {
            await input.beforeSpawn?.()
          } catch (rejection) {
            throw new NativeSpawnAdmissionRejected(rejection)
          }
        } catch (cause) {
          // No process started, so nothing uses the directory. If it cannot be removed now, a
          // later run finds no record of a program and names the directory to the user.
          await removeNativeRunDirectory(run.owned).catch((removal: unknown) => {
            if (!(removal instanceof Error)) throw removal
          })
          throw cause
        }
        const observed = await runNativeProcess(launch)
        writingTo = join(storage.root, ".goppi")
        const failed = observed.process.kind !== "completed" || observed.process.exitCode !== 0
        if (failed && saysNoSpace(observed.output.stderr.exactText()))
          warnOfFullPlace(
            root,
            `A process of the run failed and wrote an error that says that a disk or a quota is full. Goppi does not know which one. Its working directory, HOME and TMPDIR were in ${root}.`,
          )
        const receipt = receiptForObservation({
          request,
          requestDigest,
          observed,
          executableSource: material.executionSource,
          ...(material.libraryClosureDigest === undefined
            ? {}
            : { libraryClosureDigest: material.libraryClosureDigest }),
        })
        const persisted = await storage.persistReceipt(request.attempt_id, receipt)
        // The run is over and its receipt is stored. A directory that cannot be removed does not
        // take the result away; the cleanup is then reported and recorded as pending.
        const cleanup =
          observed.cleanup === "complete" ? await concludeCleanup(storage, run.owned) : "pending"
        return {
          kind: "observed",
          process: observed.process,
          output: persisted.output_available ? observed.output : NO_OUTPUT,
          receipt: persisted,
          cleanup,
        }
      } catch (cause) {
        if (cause instanceof NativeSpawnAdmissionRejected) throw cause.rejection
        if (isNoSpace(cause))
          warnOfFullPlace(writingTo, `Goppi could not write in ${writingTo}: no free space.`)
        if (cause instanceof NativeRunDirectoryError) {
          if (input.refuseWithoutPlace === true) throw cause
          for (const place of cause.full)
            warnOfFullPlace(place, `A run cannot use ${place}: no free space.`)
          return unavailable(cause.code, false)
        }
        if (cause instanceof NativeMaterialError)
          return unavailable(
            cause.code === "INVALID_REQUEST" || cause.code === "EXECUTABLE_LOCATION_DEPENDENT"
              ? cause.code
              : "EXECUTABLE_IDENTITY_MISMATCH",
            false,
          )
        if (cause instanceof NativeStorageError && cause.code === "STATE_TOO_LARGE")
          return unavailable("STATE_TOO_LARGE", false)
        if (cause instanceof Error) return unavailable("STORAGE_FAILED", true)
        throw cause
      } finally {
        active.delete(request.attempt_id)
      }
    },
    recover: async (attemptId) => {
      if (!isSupportedNativePlatform(process.platform))
        return unavailable("NATIVE_PLATFORM_UNSUPPORTED", false)
      if (!NativeAttemptIdSchema.safeParse(attemptId).success)
        return unavailable("INVALID_REQUEST", false)
      try {
        const storage = await store()
        const snapshot = await storage.inspect(attemptId)
        if (snapshot === null) return unavailable("INVALID_REQUEST", false)
        if (snapshot.receipt !== null)
          return {
            kind: "recorded",
            receipt: snapshot.receipt,
            output_available: false,
            cleanup: snapshot.cleanup,
          }
        if (active.has(attemptId) || ownerMayBeAlive(snapshot))
          return unavailable("ATTEMPT_IN_PROGRESS", true)
        const receipt = await storage.persistReceipt(attemptId, unknownReceipt(snapshot))
        return { kind: "recovered", receipt, output_available: false, cleanup: snapshot.cleanup }
      } catch (cause) {
        if (cause instanceof NativeStorageError && cause.code === "STATE_TOO_LARGE")
          return unavailable("STATE_TOO_LARGE", false)
        if (cause instanceof Error) return unavailable("STORAGE_FAILED", true)
        throw cause
      }
    },
  })
}

/** The Node.js that runs Goppi holds no grading code: a verifier gets its program another way. */
async function isOwnNode(request: AnyNativeProcessRequest): Promise<boolean> {
  return (await realpath(request.executable.path)) === (await realpath(process.execPath))
}

/** Removes the run directory of a run whose processes are gone, then records the cleanup. */
async function concludeCleanup(
  storage: NativeAttemptStore,
  owned: OwnedNativeRunDirectory,
): Promise<"complete" | "pending"> {
  try {
    await removeNativeRunDirectory(owned)
    await storage.persistCleanup(owned.attemptId)
    return "complete"
  } catch (cause) {
    if (cause instanceof Error) return "pending"
    throw cause
  }
}

function unavailable(
  code: NativeErrorCode,
  retryable: boolean,
): Extract<NativeProcessObservation, { kind: "unavailable" }> {
  return { kind: "unavailable", code, retryable }
}
function existingResult(snapshot: NativeAttemptSnapshot, digest: string): NativeProcessObservation {
  if (snapshot.reservation.metadata.request_digest !== digest)
    return unavailable("ATTEMPT_CONFLICT", false)
  if (snapshot.receipt !== null)
    return {
      kind: "recorded",
      receipt: snapshot.receipt,
      output_available: false,
      cleanup: snapshot.cleanup,
    }
  return unavailable("ATTEMPT_IN_PROGRESS", true)
}

export type NativeInvocationStart = "observed" | "observed_not_started" | "unresolved"

/** Classifies workload starts in this executor call, not starts recorded in older receipts. */
export function classifyNativeInvocationStart(
  execution: NativeProcessObservation,
): NativeInvocationStart {
  if (execution.kind === "recorded") return "observed_not_started"
  if (execution.kind === "unavailable") {
    switch (execution.code) {
      case "INVALID_REQUEST":
      case "INPUT_LIMIT":
      case "NATIVE_PLATFORM_UNSUPPORTED":
      case "EXECUTABLE_IDENTITY_MISMATCH":
      case "ATTEMPT_CONFLICT":
      case "ATTEMPT_IN_PROGRESS":
      case "ABORTED":
      case "PRIVATE_ENVIRONMENT_INVALID":
      case "EXECUTABLE_LOCATION_DEPENDENT":
      case "RUN_DIRECTORY_UNAVAILABLE":
        return "observed_not_started"
      case "STATE_TOO_LARGE":
      case "STORAGE_FAILED":
        return "unresolved"
    }
  }
  const receipt = execution.receipt
  const startTuple = [
    receipt.observed_started_at,
    receipt.process_instance_id,
    receipt.observed_pid,
    receipt.observed_pgid,
  ]
  const reason = nativeTerminalReason(execution.process, receipt.observed_started_at)
  if (receipt.termination_reason !== reason) return "unresolved"
  if (startTuple.every((value) => value !== null) && reason !== "start_failed") return "observed"
  if (
    startTuple.every((value) => value === null) &&
    reason === "start_failed" &&
    execution.cleanup === "complete"
  )
    return "observed_not_started"
  return "unresolved"
}
async function privateEnvironment(
  request: AnyNativeProcessRequest,
  options: LocalProcessExecutionOptions | undefined,
): Promise<Readonly<Record<string, string>> | null> {
  const values = options?.privateEnvironment === undefined ? {} : await options.privateEnvironment()
  const names = Object.keys(values).sort()
  if (
    names.length !== request.private_environment_names.length ||
    names.some(
      (name, index) =>
        name !== request.private_environment_names[index] ||
        !isNativeEnvironmentName(name) ||
        typeof values[name] !== "string" ||
        !values[name]?.isWellFormed() ||
        values[name]?.includes("\0"),
    )
  )
    return null
  return Object.freeze({ ...values })
}
async function validateWorkingDirectory(root: string, cwdRelative: string): Promise<string> {
  const cwd = resolve(root, cwdRelative)
  const canonical = await realpath(cwd)
  const within = relative(root, canonical)
  if (
    canonical !== cwd ||
    within === ".." ||
    within.startsWith(`..${sep}`) ||
    !(await lstat(canonical)).isDirectory()
  )
    throw new NativeMaterialError("INVALID_REQUEST")
  return canonical
}
function ownerMayBeAlive(snapshot: NativeAttemptSnapshot): boolean {
  if (snapshot.reservation.owner_hostname !== hostname()) return true
  try {
    process.kill(snapshot.reservation.owner_pid, 0)
    return true
  } catch (cause) {
    return !(
      typeof cause === "object" &&
      cause !== null &&
      "code" in cause &&
      cause.code === "ESRCH"
    )
  }
}

export type { NativeRecoveryResult }
