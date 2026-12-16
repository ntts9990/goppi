import { createConnection } from "node:net"
import { parseOpenAiCompatibleEndpoint } from "../../contracts/pi-provider.js"
import { throwIfLocalExecutionCancelled } from "./cancellation.js"

export const TRANSPORT_PROBE_PORT = 443
export const TRANSPORT_PROBE_TIMEOUT_MS = 10_000

/**
 * Seconds to wait before each retry after the first probe. The last entry repeats for as long
 * as the budget allows, so a long outage settles into a five-minute poll rather than a spin.
 */
export const TRANSPORT_BACKOFF_SECONDS: readonly number[] = [15, 30, 60, 120, 300]

/** Resolves true when the endpoint accepted a TCP connection, false for anything else. */
export type TransportProbe = () => Promise<boolean>

export type TransportProbeTarget = Readonly<{
  host: string
  port: number
}>

/**
 * Derives a TCP connectivity probe target strictly from an endpoint explicitly declared in the
 * runner configuration. Returns null when no explicit endpoint is declared; Goppi never guesses
 * a provider hostname.
 */
export function resolveRunnerTransportProbeTarget(
  runner: Readonly<{
    endpoint?: string | undefined
    provider_policy?: Readonly<{ selected_base_url: string }> | undefined
  }>,
): TransportProbeTarget | null {
  const raw = runner.endpoint ?? runner.provider_policy?.selected_base_url
  if (raw === undefined) return null
  try {
    const parsed = parseOpenAiCompatibleEndpoint(raw)
    return Object.freeze({ host: parsed.host, port: parsed.port })
  } catch {
    try {
      const url = new URL(raw)
      if (
        url.protocol === "http:" &&
        (url.hostname === "127.0.0.1" || url.hostname === "localhost")
      ) {
        const port = url.port === "" ? 80 : Number(url.port)
        if (Number.isSafeInteger(port) && port >= 1 && port <= 65_535) {
          return Object.freeze({ host: url.hostname, port })
        }
      }
    } catch {
      return null
    }
    return null
  }
}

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
 * Waits for the declared provider endpoint to answer again after a transport failure.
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
    delay = Math.min(TRANSPORT_BACKOFF_SECONDS.at(index) ?? lastBackoff(), remaining)
  }
}

/**
 * A bare TCP connect: no TLS handshake, no request, no credential. Host must be explicitly
 * supplied from a declared endpoint; this helper never defaults to any vendor host.
 */
export function createTcpTransportProbe(
  host: string,
  port: number = TRANSPORT_PROBE_PORT,
  timeoutMs: number = TRANSPORT_PROBE_TIMEOUT_MS,
): TransportProbe {
  if (typeof host !== "string" || host.trim().length === 0) {
    throw new TypeError("TRANSPORT_PROBE_HOST_REQUIRED")
  }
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
