import type { DevelopmentStage, SealedReportStage } from "../../contracts/stage.js"
import type { DockerCleanupState, DockerErrorCode } from "../../runtime/docker-contracts.js"
import type { LocalProcessCleanupState } from "../../runtime/local-process-contracts.js"
import type { NativeErrorCode } from "../../runtime/native-contracts.js"

export type LocalExecutionCancellationCode =
  | "LOCAL_EXECUTION_CANCELLED"
  | "LOCAL_CANCELLATION_CLEANUP_PENDING"

export type LocalExecutionProgressEvent<
  S extends DevelopmentStage | SealedReportStage = DevelopmentStage,
> =
  | Readonly<{ phase: "preparing" }>
  | Readonly<{
      phase: "stage_started" | "stage_completed"
      stage: S
      run_id: string
    }>
  /**
   * A connectivity wait after a transport failure: once before its first probe, then after
   * every probe, the last time with the outcome that ended it. Without it a flapping link
   * accumulates hours of waiting that surface only after the run seals.
   */
  | Readonly<{
      phase: "transport_wait"
      stage: S
      run_id: string
      attempt_id: string
      outcome: "waiting" | "connected" | "budget_exhausted"
      probes: number
      waited_seconds: number
      budget_seconds: number
    }>

export class LocalExecutionCancellationError extends Error {
  readonly code: LocalExecutionCancellationCode

  constructor(code: LocalExecutionCancellationCode) {
    super(code)
    this.name = "LocalExecutionCancellationError"
    this.code = code
  }
}

export function throwIfLocalExecutionCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw new LocalExecutionCancellationError("LOCAL_EXECUTION_CANCELLED")
  }
}

export function throwAfterLocalCancellation(
  signal: AbortSignal | undefined,
  cleanup: DockerCleanupState | LocalProcessCleanupState,
): void {
  if (signal?.aborted !== true) return
  throw new LocalExecutionCancellationError(
    cleanup === "removed" || cleanup === "complete"
      ? "LOCAL_EXECUTION_CANCELLED"
      : "LOCAL_CANCELLATION_CLEANUP_PENDING",
  )
}

export function throwAfterUnavailableLocalCancellation(
  signal: AbortSignal | undefined,
  code: DockerErrorCode | NativeErrorCode,
): void {
  if (signal?.aborted !== true) return
  throw new LocalExecutionCancellationError(
    code === "ABORTED" ? "LOCAL_EXECUTION_CANCELLED" : "LOCAL_CANCELLATION_CLEANUP_PENDING",
  )
}

export function composedExecutionSignal(
  external: AbortSignal | undefined,
  internal: AbortSignal | undefined,
): AbortSignal | undefined {
  if (external === undefined) return internal
  if (internal === undefined) return external
  return AbortSignal.any([external, internal])
}

export function reportLocalExecutionProgress<
  S extends DevelopmentStage | SealedReportStage = DevelopmentStage,
>(
  onProgress: ((event: LocalExecutionProgressEvent<S>) => void) | undefined,
  event: LocalExecutionProgressEvent<S>,
): void {
  try {
    onProgress?.(event)
  } catch {
    // Host progress rendering is observational and cannot change engine behavior.
  }
}
