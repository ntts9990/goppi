import { lstat, realpath, rm } from "node:fs/promises"
import { hostname } from "node:os"
import { basename, relative, resolve, sep } from "node:path"
import { NO_OUTPUT } from "./captured-stream.js"
import type { LocalProcessExecutionOptions } from "./local-process-contracts.js"
import { cacheNativeExecutable } from "./native-cache.js"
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
import { runNativeProcess } from "./native-kernel.js"
import { bytesSource, locationDependentLibrary } from "./native-linkage.js"
import {
  NativeMaterialError,
  prepareNativeOwnedDirectories,
  readNativeExecutable,
} from "./native-material.js"
import { isSupportedNativePlatform } from "./native-platform.js"
import { nativeTerminalReason, receiptForObservation, unknownReceipt } from "./native-receipt.js"
import {
  createNativeAttemptStore,
  type NativeAttemptSnapshot,
  type NativeAttemptStore,
  NativeStorageError,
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
  }>,
): LocalNativeExecutor & AnyLocalNativeExecutor {
  const hostPath = process.env["PATH"] ?? "/usr/bin:/bin"
  // Lazy initialization avoids manufacturing state for unsupported platforms or invalid requests.
  let storePromise: Promise<NativeAttemptStore> | undefined
  const store = (): Promise<NativeAttemptStore> => {
    storePromise ??= createNativeAttemptStore(input.projectRoot)
    return storePromise
  }
  const active = new Set<string>()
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
      try {
        const existing = await storage.inspect(request.attempt_id)
        if (existing !== null) return existingResult(existing, requestDigest)
        const material = await readNativeExecutable(request)
        // A copy runs elsewhere than its original, so it cannot load libraries found next to the
        // original (Homebrew's node loads libnode through @loader_path/../lib): refuse it here,
        // before anything is copied, reserved or spawned.
        if (
          material.executionSource === "private_content_snapshot" &&
          (await locationDependentLibrary(bytesSource(material.bytes))) !== undefined
        )
          throw new NativeMaterialError("EXECUTABLE_LOCATION_DEPENDENT")
        // An executable runs under its requested name, by which multi-call executables pick their
        // function (BusyBox reads argv[0], Ubuntu's Rust coreutils the kernel's AT_EXECFN): in
        // place when its whole link chain is protected, so the kernel follows the links itself,
        // and otherwise as a private copy that keeps the name (echo for /bin/echo, not busybox).
        const executable =
          material.executionSource === "verified_host_system_path"
            ? request.executable.path
            : await cacheNativeExecutable(storage.root, {
                digest: request.executable.content_digest,
                name: basename(request.executable.path),
                material,
              })
        await input.snapshotValidator(storage.root, request.harness_snapshot)
        const environment = await privateEnvironment(request, options)
        if (environment === null) return unavailable("PRIVATE_ENVIRONMENT_INVALID", false)
        if (options?.signal?.aborted) return unavailable("ABORTED", false)
        const reservation = await storage.reserve({
          attempt_id: request.attempt_id,
          request_digest: requestDigest,
          executable_digest: request.executable.content_digest,
          executable_source: material.executionSource,
          profile_identity_digest: request.profile_identity_digest,
          snapshot_digest: request.harness_snapshot.source_digest,
        })
        if (reservation.kind === "existing")
          return existingResult(reservation.snapshot, requestDigest)
        active.add(request.attempt_id)
        const owned = await prepareNativeOwnedDirectories(storage.root, request.attempt_id)
        const cwd = await validateWorkingDirectory(owned.work, request.working_directory_relative)
        // Validate bound snapshot immediately before the sole spawn boundary.
        await input.snapshotValidator(storage.root, request.harness_snapshot)
        // A file run in place is read again here: still the same bytes, and still in place.
        if (
          material.executionSource === "verified_host_system_path" &&
          (await readNativeExecutable(request)).executionSource !== "verified_host_system_path"
        )
          throw new NativeMaterialError("EXECUTABLE_IDENTITY_MISMATCH")
        try {
          await input.beforeSpawn?.()
        } catch (rejection) {
          throw new NativeSpawnAdmissionRejected(rejection)
        }
        const observed = await runNativeProcess({
          executable,
          argv: request.argv,
          cwd,
          stdin: request.stdin.content,
          durableAttempt: {
            project_root: storage.root,
            attempt_id: request.attempt_id,
            request_digest: requestDigest,
          },
          limits: request.limits,
          environment: {
            ...request.environment,
            ...environment,
            PATH: hostPath,
            HOME: owned.home,
            TMPDIR: owned.tmp,
            TMP: owned.tmp,
            TEMP: owned.tmp,
          },
          ...(options?.signal === undefined ? {} : { signal: options.signal }),
          ...(options?.onStdoutChunk === undefined ? {} : { onStdoutChunk: options.onStdoutChunk }),
        })
        const receipt = receiptForObservation({
          request,
          requestDigest,
          observed,
          executableSource: material.executionSource,
        })
        const persisted = await storage.persistReceipt(request.attempt_id, receipt)
        const cleanup = observed.cleanup
        if (cleanup === "complete") {
          await rm(owned.work, { recursive: true, force: true })
          await rm(owned.home, { recursive: true, force: true })
          await rm(owned.tmp, { recursive: true, force: true })
          await storage.persistCleanup(request.attempt_id)
        }
        return {
          kind: "observed",
          process: observed.process,
          output: persisted.output_available ? observed.output : NO_OUTPUT,
          receipt: persisted,
          cleanup,
        }
      } catch (cause) {
        if (cause instanceof NativeSpawnAdmissionRejected) throw cause.rejection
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
