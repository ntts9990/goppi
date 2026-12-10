import { DOCKER_CREATE_UNRESOLVED_DETAIL } from "../../runtime/docker-contracts.js"
import type {
  LocalProcessCleanupState,
  LocalProcessExecutionOptions,
} from "../../runtime/local-process-contracts.js"
import {
  throwAfterUnavailableLocalCancellation,
  throwIfLocalExecutionCancelled,
} from "./cancellation.js"
import {
  type AnyPreparedLocalInvocation,
  assertLocalReceiptMatchesRequest,
  executeAnyPreparedLocalInvocation,
  type LocalExecutionObservation,
  type LocalProcessReceipt,
  recoverAnyPreparedLocalInvocation,
} from "./execution-port.js"
import { LocalDockerStageError } from "./paired-errors.js"

type ReceiptOnly = Readonly<{ receipt: LocalProcessReceipt; outputAvailable: false }>
export type Executed =
  | Readonly<{
      kind: "observed"
      process: Extract<LocalExecutionObservation, { kind: "observed" }>["process"]
      output: Extract<LocalExecutionObservation, { kind: "observed" }>["output"]
      receipt: LocalProcessReceipt
      outputAvailable: true
      cleanup: LocalProcessCleanupState
    }>
  | (ReceiptOnly & Readonly<{ kind: "receipt"; cleanup: LocalProcessCleanupState }>)
  | Readonly<{ kind: "unavailable" }>

export async function executeOrRecover(
  invocation: AnyPreparedLocalInvocation,
  options?: LocalProcessExecutionOptions,
  externalSignal?: AbortSignal,
): Promise<Executed> {
  return executeWithRecoveryPolicy(invocation, options, externalSignal, "recover")
}

export async function executeFreshOnly(
  invocation: AnyPreparedLocalInvocation,
  options?: LocalProcessExecutionOptions,
  externalSignal?: AbortSignal,
): Promise<Executed> {
  return executeWithRecoveryPolicy(invocation, options, externalSignal, "fresh_only")
}

async function executeWithRecoveryPolicy(
  invocation: AnyPreparedLocalInvocation,
  options: LocalProcessExecutionOptions | undefined,
  externalSignal: AbortSignal | undefined,
  policy: "recover" | "fresh_only",
): Promise<Executed> {
  throwIfLocalExecutionCancelled(externalSignal)
  const request = invocation.request
  const result = await executeAnyPreparedLocalInvocation(invocation, options)
  if (result.kind === "observed") {
    assertLocalReceiptMatchesRequest(request, result.receipt)
    return {
      kind: "observed",
      process: result.process,
      output: result.output,
      receipt: result.receipt,
      outputAvailable: true,
      cleanup: result.cleanup,
    }
  }
  if (result.kind === "recorded") {
    assertLocalReceiptMatchesRequest(request, result.receipt)
    if (policy === "fresh_only") throw new LocalDockerStageError("EXECUTION_CONFLICT")
    return {
      kind: "receipt",
      receipt: result.receipt,
      outputAvailable: false,
      cleanup: result.cleanup,
    }
  }
  throwAfterUnavailableLocalCancellation(externalSignal, result.code)
  if (isUnresolvedDockerCreate(result))
    throw new LocalDockerStageError("EXECUTION_RECOVERY_REQUIRED")
  if (result.code !== "ATTEMPT_IN_PROGRESS") {
    if (
      result.code === "ATTEMPT_CONFLICT" ||
      result.code === "CONTAINER_IDENTITY_MISMATCH" ||
      result.code === "EXECUTABLE_IDENTITY_MISMATCH"
    ) {
      throw new LocalDockerStageError("EXECUTION_CONFLICT")
    }
    if (isBusy(result.code)) throw new LocalDockerStageError("EXECUTION_BUSY")
    return { kind: "unavailable" }
  }
  if (policy === "fresh_only") throw new LocalDockerStageError("EXECUTION_CONFLICT")
  const recovered = await recoverAnyPreparedLocalInvocation(invocation)
  if (recovered.kind !== "unavailable") {
    assertLocalReceiptMatchesRequest(request, recovered.receipt)
    return {
      kind: "receipt",
      receipt: recovered.receipt,
      outputAvailable: false,
      cleanup: recovered.cleanup,
    }
  }
  throwAfterUnavailableLocalCancellation(externalSignal, recovered.code)
  if (isUnresolvedDockerCreate(recovered))
    throw new LocalDockerStageError("EXECUTION_RECOVERY_REQUIRED")
  if (
    recovered.code === "ATTEMPT_CONFLICT" ||
    recovered.code === "CONTAINER_IDENTITY_MISMATCH" ||
    recovered.code === "EXECUTABLE_IDENTITY_MISMATCH"
  ) {
    throw new LocalDockerStageError("EXECUTION_CONFLICT")
  }
  if (isBusy(recovered.code) || recovered.code === "ATTEMPT_IN_PROGRESS") {
    throw new LocalDockerStageError("EXECUTION_BUSY")
  }
  return { kind: "unavailable" }
}

function isBusy(code: string): boolean {
  return code === "OWNER_ALIVE" || code === "RECOVERY_IN_PROGRESS" || code === "FOREIGN_OWNER"
}

function isUnresolvedDockerCreate(result: { readonly kind: "unavailable" }): boolean {
  return "detail" in result && result.detail === DOCKER_CREATE_UNRESOLVED_DETAIL
}
