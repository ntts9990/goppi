import { z } from "zod"
import type { CapturedOutput } from "./captured-stream.js"
import type { NativeDurableAttemptReference } from "./native-supervisor-witness.js"
import type { ProcessResult } from "./process-executor.js"

export type NativeKernelRequest = Readonly<{
  executable: string
  argv: readonly string[]
  cwd: string
  environment: Readonly<Record<string, string>>
  stdin: string
  durableAttempt?: NativeDurableAttemptReference
  limits: Readonly<{
    workload_timeout_ms: number
    termination_grace_ms: number
    stdout_bytes: number
    stderr_bytes: number
  }>
  signal?: AbortSignal
  onStdoutChunk?: (chunk: Uint8Array, observedAtUnixNano: string) => void
}>
export type NativeStreamObservation = Readonly<{
  bytes: number
  digest: string
  truncated: boolean
}>
export type NativeKernelObservation = Readonly<{
  /** Its text view is lossy and read only by the offline assessment until C3; `output` is exact. */
  process: ProcessResult
  output: CapturedOutput
  pid: number | null
  pgid: number | null
  signal: string | null
  started_at: string | null
  finished_at: string
  duration_ms: number
  stdout: NativeStreamObservation
  stderr: NativeStreamObservation
  cleanup: "complete" | "pending"
}>
export const supervisorMessage = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("started"),
      pid: z.number().int().positive(),
      at: z.string().datetime(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("forced"),
      reason: z.enum(["timeout", "aborted", "output_limit", "stdin_error"]),
    })
    .strict(),
  z.object({ kind: z.literal("spawn_error"), code: z.string() }).strict(),
  z
    .object({
      kind: z.literal("terminal"),
      code: z.number().int().nullable(),
      signal: z.string().nullable(),
      cleanup: z.enum(["complete", "pending"]),
    })
    .strict(),
])
