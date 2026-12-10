import { createConnection } from "node:net"
import { GLM_CODING_PLAN_URL } from "../../contracts/pi-provider.js"
import { throwIfLocalExecutionCancelled } from "./cancellation.js"

/**
 * The host the connectivity probe dials. It is the provider endpoint the product allows and
 * nothing else: `resolveLocalGlmCredential` refuses any `GOPPI_GLM_BASE_URL` that is not
 * {@link GLM_CODING_PLAN_URL}, so a run can only ever talk to this host.
 */
export const TRANSPORT_PROBE_HOST = new URL(GLM_CODING_PLAN_URL).hostname
export const TRANSPORT_PROBE_PORT = 443
export const TRANSPORT_PROBE_TIMEOUT_MS = 10_000

/**
 * Seconds to wait before each retry after the first probe. The last entry repeats for as long
 * as the budget allows, so a long outage settles into a five-minute poll rather than a spin.
 */
export const TRANSPORT_BACKOFF_SECONDS: readonly number[] = [15, 30, 60, 120, 300]

/** Resolves true when the endpoint accepted a TCP connection, false for anything else. */
export type TransportProbe = () => Promise<boolean>

export type TransportWaitRecord = Readonly<{
  schema: "goppi.transport_wait.v1"
  /** The transport-failed attempt this wait followed. */
  attempt_id: string
  started_at: string
  /** When the wait ended, or, while it is still `waiting`, when its latest probe was taken. */
  ended_at: string
  /**
   * `waiting` is the state persisted between probes. A sealed run that still carries it had
   * the wait cut short by a crash or a cancel, and the record says how far it had got.
   */
  outcome: "waiting" | "connected" | "budget_exhausted"
  budget_seconds: number
  /** Wall-clock seconds from the start of the wait to `ended_at`, probe time included. */
  waited_seconds: number
  probes: readonly Readonly<{
    /** Seconds slept immediately before this probe; zero for the first one. */
    delay_seconds: number
    connected: boolean
    observed_at: string
  }>[]
}>

export type TransportWaitPorts = Readonly<{
  probe: TransportProbe
  /** Injected so tests never sleep and never touch the network. */
  sleep?: (seconds: number, signal?: AbortSignal) => Promise<void>
  now?: () => Date
}>

/**
 * Waits for the provider endpoint to answer again after a transport failure.
 *
 * A disconnected link can fail fresh attempts immediately, so counting failures alone can end
 * a run during a temporary outage. Waiting instead turns a drop into wall time:
 * the run pauses, probes with backoff, and resumes the moment the endpoint answers.
 *
 * The budget is a wall-clock deadline, not a sum of sleeps: a probe that hangs until its
 * timeout spends the budget like a sleep does, so the sleeps shrink to fit. Sleeps never cross
 * the deadline; only the final probe can, by at most its own timeout. The first probe runs
 * immediately, so a link that never actually went away costs one connect and no sleep.
 *
 * `onUpdate` sees the wait before its first probe and again after every probe, the last time
 * with the final outcome. The caller persists and reports from it, so a wait cut short by a
 * crash or a cancel still leaves the probes it had taken.
 */
export async function waitForTransport(
  input: Readonly<{
    attemptId: string
    budgetSeconds: number
    ports: TransportWaitPorts
    signal?: AbortSignal
    onUpdate?: (snapshot: TransportWaitRecord) => Promise<void> | void
  }>,
): Promise<TransportWaitRecord> {
  const now = input.ports.now ?? (() => new Date())
  const sleep = input.ports.sleep ?? sleepSeconds
  const startedAt = now()
  const deadline = startedAt.getTime() + input.budgetSeconds * 1_000
  const probes: TransportWaitRecord["probes"][number][] = []
  const snapshot = (at: Date, outcome: TransportWaitRecord["outcome"]): TransportWaitRecord => ({
    schema: "goppi.transport_wait.v1",
    attempt_id: input.attemptId,
    started_at: startedAt.toISOString(),
    ended_at: at.toISOString(),
    outcome,
    budget_seconds: input.budgetSeconds,
    waited_seconds: Math.max(0, Math.round((at.getTime() - startedAt.getTime()) / 1_000)),
    probes: Object.freeze([...probes]),
  })
  throwIfLocalExecutionCancelled(input.signal)
  await input.onUpdate?.(snapshot(startedAt, "waiting"))
  let delay = 0
  for (let index = 0; ; index += 1) {
    throwIfLocalExecutionCancelled(input.signal)
    if (delay > 0) {
      await sleep(delay, input.signal)
      throwIfLocalExecutionCancelled(input.signal)
    }
    const connected = await input.ports.probe()
    const observedAt = now()
    probes.push({ delay_seconds: delay, connected, observed_at: observedAt.toISOString() })
    const remaining = Math.floor((deadline - observedAt.getTime()) / 1_000)
    const outcome = connected ? "connected" : remaining <= 0 ? "budget_exhausted" : "waiting"
    const current = snapshot(observedAt, outcome)
    await input.onUpdate?.(current)
    if (outcome !== "waiting") return current
    // Clamping the sleep to what is left spends the whole budget rather than stopping early
    // with time unused, and never sleeps past the deadline.
    delay = Math.min(TRANSPORT_BACKOFF_SECONDS.at(index) ?? lastBackoff(), remaining)
  }
}

/**
 * A bare TCP connect: no TLS handshake, no request, no credential. It answers one question --
 * can this host reach the endpoint at all -- and writes nothing that could carry a secret.
 */
export function createTcpTransportProbe(
  host: string = TRANSPORT_PROBE_HOST,
  port: number = TRANSPORT_PROBE_PORT,
  timeoutMs: number = TRANSPORT_PROBE_TIMEOUT_MS,
): TransportProbe {
  return () =>
    new Promise<boolean>((resolve) => {
      const socket = createConnection({ host, port })
      const settle = (connected: boolean) => {
        socket.removeAllListeners()
        socket.destroy()
        resolve(connected)
      }
      socket.setTimeout(timeoutMs, () => settle(false))
      socket.once("connect", () => settle(true))
      socket.once("error", () => settle(false))
    })
}

function lastBackoff(): number {
  return TRANSPORT_BACKOFF_SECONDS.at(-1) ?? 300
}

function sleepSeconds(seconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, seconds * 1_000)
    function onAbort() {
      clearTimeout(timer)
      reject(signal?.reason ?? new Error("LOCAL_EXECUTION_CANCELLED"))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}
