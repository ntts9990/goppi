import type {
  DockerErrorCode,
  DockerProcessObservation,
  DockerProcessReceipt,
  DockerProcessRequest,
  LocalDockerExecutor,
} from "../../runtime/docker-contracts.js"
import { validateDockerProcessRequest } from "../../runtime/docker-contracts.js"
import type {
  LocalProcessExecutionOptions,
  LocalProcessObservation,
  LocalProcessRecoveryResult,
} from "../../runtime/local-process-contracts.js"
import type {
  AnyLocalNativeExecutor,
  AnyNativeProcessRequest,
  LocalNativeExecutor,
  NativeErrorCode,
  NativeProcessReceipt,
  NativeProcessRequest,
} from "../../runtime/native-contracts.js"
import { validateAnyNativeProcessRequest } from "../../runtime/native-contracts.js"

export type LocalProcessRequest = DockerProcessRequest | NativeProcessRequest
export type AnyLocalProcessRequest = DockerProcessRequest | AnyNativeProcessRequest
export type LocalProcessReceipt = DockerProcessReceipt | NativeProcessReceipt
export type LocalProcessErrorCode = DockerErrorCode | NativeErrorCode
export type LocalExecutionObservation = LocalProcessObservation<
  LocalProcessReceipt,
  LocalProcessErrorCode
>
export type LocalExecutionRecovery = LocalProcessRecoveryResult<
  LocalProcessReceipt,
  LocalProcessErrorCode
>
/** Request and executor narrow together, so a backend cannot consume another backend's request. */
export type PreparedLocalInvocation =
  | Readonly<{ backend: "docker"; request: DockerProcessRequest; executor: LocalDockerExecutor }>
  | Readonly<{ backend: "native"; request: NativeProcessRequest; executor: LocalNativeExecutor }>
export type AnyPreparedLocalInvocation =
  | Readonly<{ backend: "docker"; request: DockerProcessRequest; executor: LocalDockerExecutor }>
  | Readonly<{
      backend: "native"
      request: AnyNativeProcessRequest
      executor: AnyLocalNativeExecutor
    }>

export function normalizeDockerObservation(
  result: DockerProcessObservation,
): LocalExecutionObservation {
  switch (result.kind) {
    case "observed":
    case "recorded":
      return { ...result, cleanup: result.cleanup === "removed" ? "complete" : "pending" }
    case "unavailable":
      return result
    default:
      return assertNever(result)
  }
}

export async function executePreparedLocalInvocation(
  invocation: PreparedLocalInvocation,
  options?: LocalProcessExecutionOptions,
): Promise<LocalExecutionObservation> {
  switch (invocation.backend) {
    case "docker":
      return normalizeDockerObservation(
        await invocation.executor.execute(invocation.request, options),
      )
    case "native":
      return invocation.executor.execute(invocation.request, options)
    default:
      return assertNever(invocation)
  }
}

export async function executeAnyPreparedLocalInvocation(
  invocation: AnyPreparedLocalInvocation,
  options?: LocalProcessExecutionOptions,
): Promise<LocalExecutionObservation> {
  switch (invocation.backend) {
    case "docker":
      return normalizeDockerObservation(
        await invocation.executor.execute(invocation.request, options),
      )
    case "native":
      return invocation.executor.execute(invocation.request, options)
    default:
      return assertNever(invocation)
  }
}

export async function recoverPreparedLocalInvocation(
  invocation: PreparedLocalInvocation,
): Promise<LocalExecutionRecovery> {
  switch (invocation.backend) {
    case "docker": {
      const result = await invocation.executor.recover(invocation.request.attempt_id)
      switch (result.kind) {
        case "recorded":
        case "recovered":
          return { ...result, cleanup: result.cleanup === "removed" ? "complete" : "pending" }
        case "unavailable":
          return result
        default:
          return assertNever(result)
      }
    }
    case "native":
      return invocation.executor.recover(invocation.request.attempt_id)
    default:
      return assertNever(invocation)
  }
}

export async function recoverAnyPreparedLocalInvocation(
  invocation: AnyPreparedLocalInvocation,
): Promise<LocalExecutionRecovery> {
  switch (invocation.backend) {
    case "docker": {
      const result = await invocation.executor.recover(invocation.request.attempt_id)
      switch (result.kind) {
        case "recorded":
        case "recovered":
          return { ...result, cleanup: result.cleanup === "removed" ? "complete" : "pending" }
        case "unavailable":
          return result
        default:
          return assertNever(result)
      }
    }
    case "native":
      return invocation.executor.recover(invocation.request.attempt_id)
    default:
      return assertNever(invocation)
  }
}

export function assertLocalReceiptMatchesRequest(
  request: AnyLocalProcessRequest,
  receipt: LocalProcessReceipt,
): void {
  switch (request.schema) {
    case "goppi.docker_process_request.v1":
    case "goppi.docker_process_request.v2": {
      const validated = validateDockerProcessRequest(request)
      if (
        !validated.ok ||
        receipt.schema !== "goppi.docker_process_receipt.v1" ||
        receipt.request_digest !== validated.requestDigest ||
        receipt.attempt_id !== request.attempt_id ||
        receipt.image_repo_digest !== request.image_repo_digest
      )
        throw new LocalExecutionPortError("EXECUTION_CONFLICT")
      return
    }
    case "goppi.native_process_request.v1":
    case "goppi.native_process_request.v2": {
      const validated = validateAnyNativeProcessRequest(request)
      if (
        !validated.ok ||
        (receipt.schema !== "goppi.native_process_receipt.v1" &&
          receipt.schema !== "goppi.native_process_receipt.v2") ||
        receipt.request_digest !== validated.requestDigest ||
        receipt.attempt_id !== request.attempt_id ||
        receipt.executable_digest !== request.executable.content_digest ||
        receipt.profile_identity_digest !== request.profile_identity_digest ||
        receipt.snapshot_digest !== request.harness_snapshot.source_digest
      )
        throw new LocalExecutionPortError("EXECUTION_CONFLICT")
      return
    }
    default:
      assertNever(request)
  }
}

export class LocalExecutionPortError extends Error {
  readonly name = "LocalExecutionPortError"
  constructor(readonly code: "EXECUTION_BUSY" | "EXECUTION_CONFLICT") {
    super(code)
  }
}
function assertNever(value: never): never {
  throw new TypeError(`Unexpected local backend: ${JSON.stringify(value)}`)
}
