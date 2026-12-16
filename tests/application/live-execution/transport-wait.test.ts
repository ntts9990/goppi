import { createServer, type Server } from "node:net"

import { afterEach, describe, expect, it } from "vitest"

import { LocalExecutionCancellationError } from "../../../src/application/live-execution/cancellation.js"
import {
  createTcpTransportProbe,
  resolveRunnerTransportProbeTarget,
  TRANSPORT_BACKOFF_SECONDS,
  TRANSPORT_PROBE_PORT,
  type TransportWaitPorts,
  type TransportWaitRecord,
  waitForTransport,
} from "../../../src/application/live-execution/transport-wait.js"
import {
  EXAMPLE_COMPAT_ENDPOINT,
  EXAMPLE_ENDPOINT,
  EXAMPLE_ENDPOINT_AUTHORITY,
} from "../../support/provider-selection.js"

describe("connectivity wait", () => {
  it("derives the probe target only from an endpoint the runner declares", () => {
    expect(TRANSPORT_PROBE_PORT).toBe(443)
    expect(resolveRunnerTransportProbeTarget({ endpoint: EXAMPLE_ENDPOINT })).toEqual({
      host: "api.example-provider.test",
      port: 443,
    })
    expect(resolveRunnerTransportProbeTarget({ endpoint: EXAMPLE_COMPAT_ENDPOINT })).toEqual({
      host: "compat.example-provider.test",
      port: 8443,
    })
    // A Claude preview runner declares a loopback provider URL; the probe dials that loopback port.
    expect(
      resolveRunnerTransportProbeTarget({
        provider_policy: { selected_base_url: "http://127.0.0.1:43123" },
      }),
    ).toEqual({ host: "127.0.0.1", port: 43123 })
  })

  it("never guesses a provider host when no endpoint is declared", () => {
    expect(resolveRunnerTransportProbeTarget({})).toBeNull()
    expect(resolveRunnerTransportProbeTarget({ endpoint: "not a url" })).toBeNull()
    expect(resolveRunnerTransportProbeTarget({ endpoint: "http://example.com/v1" })).toBeNull()
    expect(EXAMPLE_ENDPOINT_AUTHORITY).toBe("api.example-provider.test:443")
    expect(() => createTcpTransportProbe("")).toThrowError(/TRANSPORT_PROBE_HOST_REQUIRED/u)
  })

  it("costs one probe and no sleep when the endpoint was reachable all along", async () => {
    const ports = recording([true])

    const wait = await waitForTransport({
      attemptId: "a",
      budgetSeconds: 1_800,
      ports: ports.ports,
    })

    expect(wait).toMatchObject({
      schema: "goppi.transport_wait.v1",
      attempt_id: "a",
      outcome: "connected",
      budget_seconds: 1_800,
      waited_seconds: 0,
      probes: [{ delay_seconds: 0, connected: true }],
    })
    expect(ports.slept).toEqual([])
  })

  it("backs off on the declared schedule until the endpoint answers", async () => {
    const ports = recording([false, false, false, false, false, true])

    const wait = await waitForTransport({
      attemptId: "a",
      budgetSeconds: 1_800,
      ports: ports.ports,
    })

    expect(ports.slept).toEqual([...TRANSPORT_BACKOFF_SECONDS])
    expect(wait.outcome).toBe("connected")
    expect(wait.waited_seconds).toBe(525)
    expect(wait.probes.map((probe) => probe.delay_seconds)).toEqual([
      0,
      ...TRANSPORT_BACKOFF_SECONDS,
    ])
  })

  it("repeats the last delay rather than growing without bound", async () => {
    const ports = recording([])

    const wait = await waitForTransport({
      attemptId: "a",
      budgetSeconds: 1_800,
      ports: ports.ports,
    })

    expect(wait.outcome).toBe("budget_exhausted")
    expect(wait.waited_seconds).toBe(1_800)
    // 15+30+60+120 then 300 until the budget is gone, with the last sleep clamped to the rest.
    expect(ports.slept).toEqual([15, 30, 60, 120, 300, 300, 300, 300, 300, 75])
    expect(ports.slept.reduce((sum, value) => sum + value, 0)).toBe(1_800)
  })

  it("spends the whole budget and gives up with a probe, never mid-sleep", async () => {
    const ports = recording([])

    const wait = await waitForTransport({ attemptId: "a", budgetSeconds: 100, ports: ports.ports })

    expect(ports.slept).toEqual([15, 30, 55])
    expect(wait.waited_seconds).toBe(100)
    // Four probes: the immediate one plus one after each sleep. The budget buys probes, and the
    // last one is taken before the run is closed.
    expect(wait.probes).toHaveLength(4)
    expect(wait.probes.at(-1)).toMatchObject({ delay_seconds: 55, connected: false })
  })

  /**
   * A captive portal or a half-dead hotspot hangs a connect until its timeout rather than
   * refusing it. The budget is a deadline, so that hanging time is spent like a sleep: the
   * sleeps shrink to fit, and only the final probe can run past the deadline, by at most its
   * own duration. Counting sleeps alone would have slept 100 s here and reported 100 s while
   * 140 s went by.
   */
  it("bounds the wait by wall time when every probe hangs until its timeout", async () => {
    const ports = recording([], { probeSeconds: 10 })

    const wait = await waitForTransport({ attemptId: "a", budgetSeconds: 100, ports: ports.ports })

    expect(ports.slept).toEqual([15, 30, 25])
    expect(wait.outcome).toBe("budget_exhausted")
    expect(wait.probes).toHaveLength(4)
    // Ten seconds over: the last probe started exactly at the deadline and hung for its timeout.
    expect(wait.waited_seconds).toBe(110)
    expect(Date.parse(wait.ended_at) - Date.parse(wait.started_at)).toBe(110_000)
  })

  it("probes once and gives up when the plan declares a zero budget", async () => {
    const ports = recording([])

    const wait = await waitForTransport({ attemptId: "a", budgetSeconds: 0, ports: ports.ports })

    expect(ports.slept).toEqual([])
    expect(wait).toMatchObject({ outcome: "budget_exhausted", waited_seconds: 0 })
    expect(wait.probes).toHaveLength(1)
  })

  it("reports the wait before its first probe and after every probe", async () => {
    const ports = recording([false, false, true])
    const updates: TransportWaitRecord[] = []

    const wait = await waitForTransport({
      attemptId: "a",
      budgetSeconds: 1_800,
      ports: ports.ports,
      onUpdate: (snapshot) => {
        updates.push(snapshot)
      },
    })

    expect(
      updates.map((update) => [update.outcome, update.probes.length, update.waited_seconds]),
    ).toEqual([
      ["waiting", 0, 0],
      ["waiting", 1, 0],
      ["waiting", 2, 15],
      ["connected", 3, 45],
    ])
    // The last update is the returned record, so what is persisted last is what the run used.
    expect(updates.at(-1)).toEqual(wait)
  })

  /**
   * The record on disk is the last snapshot taken. A wait that a cancel cuts short still leaves
   * the probes it had taken, marked `waiting`, rather than nothing at all.
   */
  it("leaves the probes taken so far when the run is cancelled mid-outage", async () => {
    const controller = new AbortController()
    const updates: TransportWaitRecord[] = []
    const ports = recording([], {
      onSleep: () => {
        if (ports.slept.length === 2) controller.abort()
      },
    })

    await expect(
      waitForTransport({
        attemptId: "a",
        budgetSeconds: 1_800,
        ports: ports.ports,
        signal: controller.signal,
        onUpdate: (snapshot) => {
          updates.push(snapshot)
        },
      }),
    ).rejects.toBeInstanceOf(LocalExecutionCancellationError)
    expect(ports.slept).toEqual([15, 30])
    expect(updates.at(-1)).toMatchObject({
      outcome: "waiting",
      waited_seconds: 15,
      probes: [
        { delay_seconds: 0, connected: false },
        { delay_seconds: 15, connected: false },
      ],
    })
  })

  it("abandons the wait when the run is cancelled rather than holding the process open", async () => {
    const controller = new AbortController()
    const ports = recording([])
    controller.abort()

    await expect(
      waitForTransport({
        attemptId: "a",
        budgetSeconds: 1_800,
        ports: ports.ports,
        signal: controller.signal,
      }),
    ).rejects.toBeInstanceOf(LocalExecutionCancellationError)
    expect(ports.probes).toBe(0)
  })
})

describe("TCP connectivity probe", () => {
  const servers = new Set<Server>()
  afterEach(async () => {
    for (const server of servers) await new Promise((resolve) => server.close(resolve))
    servers.clear()
  })

  it("answers true for a listening loopback port and settles once", async () => {
    const server = createServer((socket) => socket.destroy())
    servers.add(server)
    const port = await listen(server)
    const unhandled = captureUnhandled()

    const probe = createTcpTransportProbe("127.0.0.1", port, 2_000)
    const settled = await Promise.all([probe(), probe()])

    expect(settled).toEqual([true, true])
    await unhandled.settle()
    expect(unhandled.errors).toEqual([])
  })

  it("answers false for a closed loopback port without leaking an error event", async () => {
    // A port that was just listening and is now closed refuses the connect.
    const server = createServer()
    const port = await listen(server)
    await new Promise((resolve) => server.close(resolve))
    const unhandled = captureUnhandled()

    const probe = createTcpTransportProbe("127.0.0.1", port, 2_000)

    await expect(probe()).resolves.toBe(false)
    await unhandled.settle()
    expect(unhandled.errors).toEqual([])
  })
})

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      if (address === null || typeof address === "string") {
        reject(new Error("expected a TCP address"))
        return
      }
      resolve(address.port)
    })
  })
}

/** Collects anything the probe let escape, then detaches after a turn of the event loop. */
function captureUnhandled() {
  const errors: unknown[] = []
  const record = (cause: unknown) => {
    errors.push(cause)
  }
  process.on("uncaughtException", record)
  process.on("unhandledRejection", record)
  return {
    errors,
    settle: async () => {
      await new Promise((resolve) => setTimeout(resolve, 50))
      process.off("uncaughtException", record)
      process.off("unhandledRejection", record)
    },
  }
}

/**
 * Ports on a fake clock that only moves when the wait sleeps or a probe takes time, so the
 * recorded wall time is exactly what the schedule spent.
 */
function recording(
  answers: readonly boolean[],
  options: Readonly<{ onSleep?: () => void; probeSeconds?: number }> = {},
) {
  const slept: number[] = []
  let index = 0
  let clock = Date.UTC(2026, 8, 16)
  return {
    ports: {
      probe: async () => {
        clock += (options.probeSeconds ?? 0) * 1_000
        return answers[index++] ?? false
      },
      sleep: async (seconds: number) => {
        slept.push(seconds)
        clock += seconds * 1_000
        options.onSleep?.()
      },
      now: () => new Date(clock),
    } satisfies TransportWaitPorts,
    slept,
    get probes() {
      return index
    },
  }
}
