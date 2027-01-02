import { spawn } from "node:child_process"
import { z } from "zod"
import { SUPERVISOR_NOT_CONFIGURED_EXIT_CODE } from "./native-kernel-contracts.js"
import { isSupportedNativePlatform } from "./native-platform.js"
import { waitForNativeProcessGroupQuiescence } from "./native-process-group.js"
import {
  type NativeDurableAttemptReference,
  NativeDurableAttemptReferenceSchema,
  persistNativeSupervisorCleanup,
  persistNativeSupervisorWorkload,
} from "./native-supervisor-witness.js"
import { observeNativeWorkload } from "./native-workload.js"

const configSchema = z
  .object({
    executable: z.string().min(1),
    durable_attempt: NativeDurableAttemptReferenceSchema.optional(),
    argv: z.array(z.string()),
    cwd: z.string().min(1),
    environment: z.record(z.string(), z.string()),
    timeout_ms: z.number().int().positive().max(86_400_000),
    grace_ms: z.number().int().nonnegative().max(10_000),
  })
  .strict()
const stopSchema = z
  .object({ stop: z.enum(["timeout", "aborted", "output_limit", "stdin_error"]) })
  .strict()
let workload: ReturnType<typeof spawn> | undefined
let deadline: ReturnType<typeof setTimeout> | undefined
let grace: ReturnType<typeof setTimeout> | undefined
let stopped = false
let configured = false
let graceMs = 0
let closed = false
function signalGroup(signal: NodeJS.Signals): void {
  if (workload?.pid === undefined) return
  try {
    process.kill(-workload.pid, signal)
  } catch (cause) {
    if (typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ESRCH")
      return
    workload.kill(signal)
  }
}
function send(value: unknown): void {
  if (!process.connected || process.send === undefined) return
  process.send(value, (error) => {
    if (error !== null) stop("aborted")
  })
}
function stop(reason: "timeout" | "aborted" | "output_limit" | "stdin_error"): void {
  if (stopped || closed) return
  stopped = true
  send({ kind: "forced", reason })
  signalGroup("SIGTERM")
  grace = setTimeout(() => signalGroup("SIGKILL"), graceMs)
}
process.on("exit", () => {
  if (!configured) process.exitCode = SUPERVISOR_NOT_CONFIGURED_EXIT_CODE
})
process.on("disconnect", () => {
  if (!configured) process.exit()
  stop("aborted")
})
// IPC is the only input; private values are never placed in argv or files.
process.on("message", (input: unknown) => {
  if (configured) {
    const message = stopSchema.safeParse(input)
    if (!message.success) {
      stop("aborted")
      return
    }
    stop(message.data.stop)
    return
  }
  const parsed = configSchema.safeParse(input)
  if (!parsed.success || !isSupportedNativePlatform(process.platform)) {
    process.exit()
    return
  }
  configured = true
  const config = parsed.data
  graceMs = config.grace_ms
  let recorded: Promise<void> = Promise.resolve()
  const conclude = async (code: number | null, signal: NodeJS.Signals | null): Promise<void> => {
    // A live retained child handle owns this group; persisted identities never authorize signals.
    signalGroup("SIGKILL")
    closed = true
    if (deadline !== undefined) clearTimeout(deadline)
    if (grace !== undefined) clearTimeout(grace)
    let cleanup = await waitForNativeProcessGroupQuiescence(workload?.pid)
    // The record ends with the cleanup, so it is not written after it.
    await recorded
    if (cleanup === "complete" && config.durable_attempt !== undefined) {
      try {
        await persistNativeSupervisorCleanup(config.durable_attempt)
      } catch (cause) {
        if (cause instanceof Error) cleanup = "pending"
        else throw cause
      }
    }
    const exitCode = workload?.pid === undefined ? null : code
    send({ kind: "terminal", code: exitCode, signal, cleanup })
    // The terminal message carries the exit code of the workload. This process ends with its own.
    process.exitCode = 0
    if (process.connected) process.disconnect?.()
  }
  try {
    workload = spawn(config.executable, config.argv, {
      cwd: config.cwd,
      env: config.environment,
      shell: false,
      detached: true,
      stdio: [0, 1, 2],
    })
  } catch (cause) {
    send({ kind: "spawn_error", code: safeCode(cause) })
    // No process started, so the attempt concludes as it does after a start that failed later.
    void conclude(null, null)
    return
  }
  workload.on("spawn", () =>
    send({ kind: "started", pid: workload?.pid, at: new Date().toISOString() }),
  )
  workload.on("error", (cause) => send({ kind: "spawn_error", code: safeCode(cause) }))
  workload.on("close", conclude)
  deadline = setTimeout(() => stop("timeout"), config.timeout_ms)
  // After the start of the time limit, because on macOS this waits for other programs.
  if (workload.pid !== undefined && config.durable_attempt !== undefined)
    recorded = recordWorkload(workload.pid, config.durable_attempt)
  if (!process.connected) stop("aborted")
})
async function recordWorkload(
  pid: number,
  reference: NativeDurableAttemptReference,
): Promise<void> {
  const observed = observeNativeWorkload(pid, reference.run_directory.path)
  if (observed === undefined) return
  try {
    await persistNativeSupervisorWorkload(reference, observed)
  } catch (cause) {
    // The run does not need the record. A later run keeps a directory that has none, and says so.
    if (!(cause instanceof Error)) throw cause
  }
}
function safeCode(cause: unknown): string {
  return typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    typeof cause.code === "string"
    ? cause.code
    : "SPAWN_FAILED"
}
