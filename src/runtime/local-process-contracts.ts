import type { CapturedOutput } from "./captured-stream.js"
import type { ProcessOutcome } from "./process-executor.js"

export type LocalProcessExecutionOptions = Readonly<{
  signal?: AbortSignal
  privateEnvironment?: () =>
    | Readonly<Record<string, string>>
    | Promise<Readonly<Record<string, string>>>
  onStdoutChunk?: (chunk: Uint8Array, observedAtUnixNano: string) => void
  /** For a native process: lines of stdout that are no output (`NativeKernelRequest`). */
  dropStdoutLine?: (line: string) => boolean
  /** For a native executable that is larger than goppi takes by default. */
  maxExecutableBytes?: number
}>
export type LocalProcessCleanupState = "complete" | "pending"
/**
 * An observed process hands its caller how it ended and the bytes it wrote, never a text view: the
 * receipt names the streams by their bytes, and a reader takes text only through `exactText()`.
 * `output` is `NO_OUTPUT` when the receipt vouches for no output.
 */
export type LocalProcessObservation<
  Receipt,
  ErrorCode,
  Process extends ProcessOutcome = ProcessOutcome,
> =
  | Readonly<{
      kind: "observed"
      process: Process
      output: CapturedOutput
      receipt: Receipt
      cleanup: LocalProcessCleanupState
    }>
  | Readonly<{
      kind: "recorded"
      receipt: Receipt
      output_available: false
      cleanup: LocalProcessCleanupState
    }>
  | Readonly<{ kind: "unavailable"; code: ErrorCode; retryable: boolean }>
export type LocalProcessRecoveryResult<Receipt, ErrorCode> =
  | Readonly<{
      kind: "recovered" | "recorded"
      receipt: Receipt
      output_available: false
      cleanup: LocalProcessCleanupState
    }>
  | Readonly<{ kind: "unavailable"; code: ErrorCode; retryable: boolean }>
export type LocalProcessExecutor<
  Request,
  Receipt,
  ErrorCode,
  Process extends ProcessOutcome = ProcessOutcome,
> = Readonly<{
  execute(
    request: Request,
    options?: LocalProcessExecutionOptions,
  ): Promise<LocalProcessObservation<Receipt, ErrorCode, Process>>
  recover(attemptId: string): Promise<LocalProcessRecoveryResult<Receipt, ErrorCode>>
}>
