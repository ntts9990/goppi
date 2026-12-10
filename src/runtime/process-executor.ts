export type ProcessResult =
  | Readonly<{
      readonly kind: "signaled"
      readonly signal: string
      readonly stdout: string
      readonly stderr: string
    }>
  | Readonly<{
      readonly kind: "completed"
      readonly exitCode: number
      readonly stdout: string
      readonly stderr: string
    }>
  | Readonly<{
      readonly kind: "timeout" | "aborted" | "output_limit" | "input_limit" | "stdin_error"
      readonly stdout: string
      readonly stderr: string
    }>
  | Readonly<{
      readonly kind: "spawn_error"
      readonly code: string
      readonly stdout: ""
      readonly stderr: ""
    }>
  | Readonly<{
      readonly kind: "invalid_request"
      readonly code: "INVALID_TIMEOUT" | "INVALID_OUTPUT_LIMIT"
      readonly stdout: ""
      readonly stderr: ""
    }>

/** How a process ended, without its output, which an observation carries as captured bytes. */
export type ProcessOutcome = ProcessResult extends infer Result
  ? Result extends ProcessResult
    ? Readonly<Omit<Result, "stdout" | "stderr">>
    : never
  : never

export type ProcessRequest = Readonly<{
  readonly executable: string
  readonly argv: readonly string[]
  readonly cwd: string
  readonly timeoutMs: number
  readonly outputLimitBytes: number
  readonly environment: Readonly<Record<string, string | undefined>>
  readonly environmentAllowlist: readonly string[]
  readonly stdin?: Readonly<{ readonly content: string; readonly maxBytes: number }>
  readonly signal?: AbortSignal
}>

export type ExecutionClassification = "success" | "verifier" | "infrastructure"

export function classifyProcessResult(result: ProcessResult): ExecutionClassification {
  if (result.kind !== "completed") return "infrastructure"
  return result.exitCode === 0 ? "success" : "verifier"
}
