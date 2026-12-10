import type { ChildProcess } from "node:child_process"
import { EventEmitter } from "node:events"

import { afterEach, describe, expect, it } from "vitest"
import { taskWorldIsolatedAcceptanceId } from "../../src/contracts/task-world-attempt-evaluation.js"
import type { DockerAttemptSnapshot } from "../../src/runtime/docker-store.js"
import { PiRunCallers } from "./task-world-pi-run-callers.js"
import type { PiCleanupAttempt } from "./task-world-pi-run-cleanup.js"
import {
  cleanupPiRunFixtures,
  disposePiRunSnapshot,
  type GateContext,
  installPiRunCalibrationGateForTest,
  installPiRunCleanupHarness,
  type PiRunCleanupOps,
  piRunCleanupTrackingForTest,
  resetPiRunCleanupHarness,
  trackPiEvaluationAttempts,
} from "./task-world-pi-run-fixture.js"
import { type PiRunLease, piRunDeadline } from "./task-world-pi-run-gate.js"

afterEach(resetPiRunCleanupHarness)

const binding = { context_name: "fixture", engine_id: "engine-1" }
const id = "a".repeat(64)
const attempt: PiCleanupAttempt = {
  attemptId: "attempt-1",
  projectRoot: "/project-1",
  executable: "/bin/fake-docker",
}
const context: GateContext = {
  gate: {
    root: "/gate-1",
    openPath: "/gate-1/open",
    closedPath: "/gate-1/closed",
    epoch: "e".repeat(32),
  },
  projectRoot: attempt.projectRoot,
  projectScopeId: "scope-1",
  executable: "/bin/fake-docker",
  binding,
}
const active: PiRunLease = {
  nonce: "f".repeat(32),
  argv: ["start", "--attach", id],
  state: "active",
  attachedId: id,
}
const snapshot = { daemonBinding: binding } as DockerAttemptSnapshot

function fakeWorker(kind: "exits" | "kill_fails" | "hangs" = "exits") {
  const worker = new EventEmitter() as ChildProcess
  Object.assign(worker, { exitCode: null, signalCode: null })
  worker.kill = () => {
    if (kind === "kill_fails") return false
    if (kind === "exits")
      queueMicrotask(() => {
        Object.assign(worker, { signalCode: "SIGKILL" })
        worker.emit("exit", null, "SIGKILL")
      })
    return true
  }
  return worker
}

function setup(
  options: Readonly<{
    active?: boolean
    observerStarted?: boolean
    attempts?: readonly PiCleanupAttempt[]
    contexts?: readonly Readonly<{ root: string; context: GateContext }>[]
    worker?: ChildProcess
    noJournal?: boolean
    scopeResidue?: boolean
    secondPassResidue?: boolean
    mapping?: "zero" | "multiple"
    timeoutMs?: number
    journaledId?: string
    leaseFailure?: boolean
    rootFailure?: boolean
    rootFailureOnce?: boolean
    gateFailure?: boolean
    strictTimeout?: boolean
    callerHold?: Promise<void>
    readinessHold?: Promise<void>
    retainedRoot?: string
    /** Receives each root the cleanup's removal step is asked to remove, in order. */
    removedRoots?: string[]
  }> = {},
) {
  const events: string[] = []
  let cleanupCalls = 0
  let rootFailuresRemaining = options.rootFailureOnce ? 1 : 0
  const activeRegistry = new PiRunCallers(context.gate.root)
  if (options.callerHold) void activeRegistry.run(() => options.callerHold ?? Promise.resolve())
  if (options.readinessHold)
    void activeRegistry.run(() => options.readinessHold ?? Promise.resolve())
  const ops: PiRunCleanupOps = {
    deadline: () => piRunDeadline(options.timeoutMs ?? 120_000),
    settleCallers: (_context, deadline) => {
      const registry = _context === context ? activeRegistry : new PiRunCallers(_context.gate.root)
      if (options.callerHold) events.push("caller-closing")
      if (options.readinessHold) events.push("readiness-closing")
      return registry.closeAndSettle(deadline)
    },
    closeGate: async () => {
      if (options.worker && options.worker.exitCode === null && options.worker.signalCode === null)
        throw new Error("worker was not awaited before gate close")
      events.push("gate-close")
    },
    waitLeases: async (_gate, phase) => {
      events.push(`leases-${phase}`)
      if (options.leaseFailure) throw new Error("partial lease deadline")
      if (options.observerStarted)
        return [{ nonce: "d".repeat(32), argv: [], state: "observer_started", attachedId: null }]
      return phase === "ordinary" && options.active ? [active] : []
    },
    resolveAttached: async (registered) => {
      events.push("resolve-attached")
      if (options.mapping !== undefined) throw new Error(`mapping-${options.mapping}`)
      const owner = registered[0]
      if (owner === undefined) throw new Error("no owner")
      return owner
    },
    readSnapshot: async (_projectRoot, attemptId) => {
      events.push("read-journal")
      return options.noJournal ||
        (options.journaledId !== undefined && attemptId !== options.journaledId)
        ? null
        : snapshot
    },
    cleanupAttempt: async () => {
      cleanupCalls += 1
      events.push(`strict-${cleanupCalls}`)
      if (options.strictTimeout) throw new Error("PI_FIXTURE_QUIESCENCE_UNPROVEN")
      if (options.secondPassResidue && cleanupCalls === 2) throw new Error("second-pass residue")
    },
    assertScopeAbsent: async () => {
      events.push("project-scope-absence")
      if (options.scopeResidue) throw new Error("unknown project resource")
    },
    removeRoot: async (root) => {
      events.push("root-remove")
      options.removedRoots?.push(root)
      if (options.rootFailure) throw new Error("root removal failed")
      if (rootFailuresRemaining > 0) {
        rootFailuresRemaining -= 1
        throw new Error("root removal failed once")
      }
    },
    disposeGate: async () => {
      events.push("gate-dispose")
      if (options.gateFailure) throw new Error("gate disposal failed")
    },
  }
  installPiRunCleanupHarness({
    contexts: options.contexts ?? [{ root: "/root-1", context }],
    attempts: options.attempts ?? [attempt],
    ...(options.worker === undefined ? {} : { workers: [options.worker] }),
    snapshotInUse: true,
    ...(options.retainedRoot === undefined ? {} : { retainedRoot: options.retainedRoot }),
    ops,
  })
  return events
}

describe("actual Pi run afterEach coordinator with deterministic ports", () => {
  it("keeps the settled calibration gate until strict project absence is proven", async () => {
    const prior = { ...context.gate, root: "/calibration-gate" }
    const token = await new PiRunCallers(prior.root).closeAndSettle(piRunDeadline(10_000))
    const blocked = setup({ scopeResidue: true })
    installPiRunCalibrationGateForTest("/root-1", prior, token)
    await expect(cleanupPiRunFixtures()).rejects.toThrow("CLEANUP_UNPROVEN")
    expect(blocked).not.toContain("gate-dispose")
    expect(piRunCleanupTrackingForTest().calibrationGates).toBe(1)
    const released = setup()
    installPiRunCalibrationGateForTest("/root-1", prior, token)
    await cleanupPiRunFixtures()
    expect(released.filter((event) => event === "gate-dispose")).toHaveLength(2)
    expect(released.lastIndexOf("gate-dispose")).toBeLessThan(released.indexOf("root-remove"))
  })

  it("permits caller-settled observer residue only after strict and project-scope proof", async () => {
    const events = setup({ observerStarted: true })
    await cleanupPiRunFixtures()
    expect(events.indexOf("strict-1")).toBeLessThan(events.indexOf("project-scope-absence"))
    expect(events.indexOf("project-scope-absence")).toBeLessThan(events.indexOf("gate-dispose"))
    expect(events.indexOf("gate-dispose")).toBeLessThan(events.indexOf("root-remove"))
    expect(events).not.toContain("resolve-attached")
  })

  it("retains observer evidence and root if project-scope absence fails", async () => {
    const events = setup({ observerStarted: true, scopeResidue: true })
    await expect(cleanupPiRunFixtures()).rejects.toThrow("CLEANUP_UNPROVEN")
    expect(events).not.toContain("gate-dispose")
    expect(events).not.toContain("root-remove")
    expect(piRunCleanupTrackingForTest()).toMatchObject({ roots: 1, gates: 1, attempts: 1 })
  })

  it("does not close a gate until its in-process caller settles", async () => {
    const held = Promise.withResolvers<void>()
    const events = setup({ callerHold: held.promise })
    const cleanup = cleanupPiRunFixtures()
    await new Promise<void>((resolve) => setTimeout(resolve, 50))
    expect(events).toEqual(["caller-closing"])
    held.resolve()
    await cleanup
    expect(events.indexOf("gate-close")).toBeGreaterThan(events.indexOf("caller-closing"))
  })

  it("keeps a readiness caller active before gate close and root disposal", async () => {
    const held = Promise.withResolvers<void>()
    const events = setup({ readinessHold: held.promise })
    const cleanup = cleanupPiRunFixtures()
    await new Promise<void>((resolve) => setTimeout(resolve, 50))
    expect(events).toEqual(["readiness-closing"])
    expect(piRunCleanupTrackingForTest()).toMatchObject({ roots: 1, gates: 1, attempts: 1 })
    held.resolve()
    await cleanup
    expect(events.indexOf("gate-close")).toBeGreaterThan(events.indexOf("readiness-closing"))
    expect(events.indexOf("root-remove")).toBeGreaterThan(events.indexOf("project-scope-absence"))
  })

  it("retains gate and root when a caller misses its settlement deadline", async () => {
    const held = Promise.withResolvers<void>()
    const events = setup({ callerHold: held.promise, timeoutMs: 5_015 })
    await expect(cleanupPiRunFixtures()).rejects.toThrow("CLEANUP_UNPROVEN")
    expect(events).toEqual(["caller-closing"])
    expect(piRunCleanupTrackingForTest()).toMatchObject({ roots: 1, attempts: 1, gates: 1 })
    held.resolve()
  })

  it("kills and awaits the worker before close, then releases only after terminal and project absence", async () => {
    const worker = fakeWorker()
    const events = setup({ worker })
    await cleanupPiRunFixtures()
    expect(worker.signalCode).toBe("SIGKILL")
    expect(events).toEqual([
      "gate-close",
      "leases-ordinary",
      "read-journal",
      "leases-all",
      "read-journal",
      "strict-1",
      "project-scope-absence",
      "gate-dispose",
      "root-remove",
    ])
    expect(piRunCleanupTrackingForTest()).toEqual({
      roots: 0,
      attempts: 0,
      workers: 0,
      gates: 0,
      retiredGates: 0,
      calibrationGates: 0,
      snapshotInUse: false,
    })
  })

  it("cleans a uniquely mapped attached lease before terminal, then runs the second strict pass", async () => {
    const events = setup({ active: true })
    await cleanupPiRunFixtures()
    expect(events).toEqual([
      "gate-close",
      "leases-ordinary",
      "read-journal",
      "resolve-attached",
      "strict-1",
      "leases-all",
      "read-journal",
      "strict-2",
      "project-scope-absence",
      "gate-dispose",
      "root-remove",
    ])
  })

  it.each(["kill_fails", "hangs"] as const)(
    "retains root and snapshot on worker %s",
    async (kind) => {
      const events = setup({ worker: fakeWorker(kind), timeoutMs: 5_015 })
      await expect(cleanupPiRunFixtures()).rejects.toThrow("CLEANUP_UNPROVEN")
      expect(events).toEqual([])
      expect(piRunCleanupTrackingForTest()).toMatchObject({
        roots: 1,
        attempts: 1,
        gates: 1,
        snapshotInUse: true,
      })
    },
  )

  it("does no Docker cleanup for a planned ID with no journal but still checks project scope", async () => {
    const events = setup({ noJournal: true })
    await cleanupPiRunFixtures()
    expect(events).toEqual([
      "gate-close",
      "leases-ordinary",
      "read-journal",
      "leases-all",
      "read-journal",
      "project-scope-absence",
      "gate-dispose",
      "root-remove",
    ])
  })

  it.each(["scopeResidue", "secondPassResidue", "mapping"] as const)(
    "retains all tracking and roots after %s",
    async (failure) => {
      const events = setup({
        active: failure !== "scopeResidue",
        [failure]: failure === "mapping" ? "zero" : true,
      })
      await expect(cleanupPiRunFixtures()).rejects.toThrow("CLEANUP_UNPROVEN")
      expect(events).not.toContain("root-remove")
      expect(piRunCleanupTrackingForTest()).toMatchObject({
        roots: 1,
        attempts: 1,
        gates: 1,
        snapshotInUse: true,
      })
    },
  )

  it.each(["zero", "multiple"] as const)("retains root on %s attached mapping", async (mapping) => {
    const events = setup({ active: true, mapping })
    await expect(cleanupPiRunFixtures()).rejects.toThrow("CLEANUP_UNPROVEN")
    expect(events).not.toContain("root-remove")
    expect(piRunCleanupTrackingForTest()).toMatchObject({ roots: 1, attempts: 1, gates: 1 })
  })

  it("retains journal, gate, and snapshot after a partial lease deadline", async () => {
    const events = setup({ leaseFailure: true })
    await expect(cleanupPiRunFixtures()).rejects.toThrow("CLEANUP_UNPROVEN")
    expect(events).toEqual(["gate-close", "leases-ordinary"])
    expect(piRunCleanupTrackingForTest()).toMatchObject({
      roots: 1,
      attempts: 1,
      gates: 1,
      snapshotInUse: true,
    })
  })

  it("rejects a stored daemon binding mismatch before any attached cleanup mutation", async () => {
    const changed = { ...context, binding: { ...binding, engine_id: "other-engine" } }
    const events = setup({ active: true, contexts: [{ root: "/root-1", context: changed }] })
    await expect(cleanupPiRunFixtures()).rejects.toThrow("CLEANUP_UNPROVEN")
    expect(events).not.toContain("strict-1")
    expect(events).not.toContain("root-remove")
    expect(piRunCleanupTrackingForTest()).toMatchObject({ roots: 1, attempts: 1, gates: 1 })
  })

  it("retains tracking and snapshot when root removal fails after proven absence", async () => {
    const events = setup({ rootFailure: true })
    await expect(cleanupPiRunFixtures()).rejects.toThrow("CLEANUP_UNPROVEN")
    expect(events).toContain("project-scope-absence")
    expect(events.indexOf("gate-dispose")).toBeLessThan(events.indexOf("root-remove"))
    expect(piRunCleanupTrackingForTest()).toMatchObject({
      roots: 1,
      attempts: 1,
      gates: 1,
      retiredGates: 1,
      snapshotInUse: true,
    })
    await expect(cleanupPiRunFixtures()).rejects.toThrow("CLEANUP_UNPROVEN")
    expect(events.filter((event) => event === "gate-close")).toHaveLength(1)
    expect(events.filter((event) => event === "gate-dispose")).toHaveLength(1)
  })

  it("retains the root when gate disposal fails after terminal proof", async () => {
    const events = setup({ gateFailure: true })
    await expect(cleanupPiRunFixtures()).rejects.toThrow("CLEANUP_UNPROVEN")
    expect(events).toContain("gate-dispose")
    expect(events).not.toContain("root-remove")
    expect(piRunCleanupTrackingForTest()).toMatchObject({
      roots: 1,
      attempts: 1,
      gates: 1,
      retiredGates: 0,
      snapshotInUse: true,
    })
  })

  it("retries a failed root removal without reopening or redisposing the retired gate", async () => {
    const events = setup({ rootFailureOnce: true })
    await expect(cleanupPiRunFixtures()).rejects.toThrow("CLEANUP_UNPROVEN")
    expect(piRunCleanupTrackingForTest()).toMatchObject({ roots: 1, attempts: 1, retiredGates: 1 })
    await cleanupPiRunFixtures()
    expect(events.filter((event) => event === "gate-close")).toHaveLength(1)
    expect(events.filter((event) => event === "gate-dispose")).toHaveLength(1)
    expect(events.filter((event) => event === "root-remove")).toHaveLength(2)
    expect(piRunCleanupTrackingForTest()).toMatchObject({ roots: 0, attempts: 0, retiredGates: 0 })
  })

  it("retains the root when a strict session exhausts the cleanup deadline", async () => {
    const events = setup({ strictTimeout: true })
    await expect(cleanupPiRunFixtures()).rejects.toThrow("CLEANUP_UNPROVEN")
    expect(events).not.toContain("root-remove")
    expect(events).not.toContain("gate-dispose")
    expect(piRunCleanupTrackingForTest()).toMatchObject({
      roots: 1,
      attempts: 1,
      gates: 1,
      snapshotInUse: true,
    })
  })

  it("keeps equal attempt IDs in different roots separate", async () => {
    const other = { ...attempt, projectRoot: "/project-2" }
    const otherContext = {
      ...context,
      projectRoot: other.projectRoot,
      gate: { ...context.gate, root: "/gate-2", callerScope: "/root-2" },
    }
    const events = setup({
      contexts: [
        { root: "/root-1", context },
        { root: "/root-2", context: otherContext },
      ],
      attempts: [attempt, other],
    })
    await cleanupPiRunFixtures()
    expect(events.filter((event) => event === "strict-1" || event === "strict-2")).toEqual([
      "strict-1",
      "strict-2",
    ])
    expect(piRunCleanupTrackingForTest().attempts).toBe(0)
  })

  it("cleans a killed evaluator's journaled exercise despite no returned result", async () => {
    const policy = { attempt_id: "attempt-1", test_id: "test-1" }
    const exerciseId = taskWorldIsolatedAcceptanceId({
      policy_attempt_id: policy.attempt_id,
      test_id: policy.test_id,
      generation: 0,
    })
    const events = setup({ attempts: [], worker: fakeWorker(), journaledId: exerciseId })
    trackPiEvaluationAttempts(policy, attempt.projectRoot)
    expect(piRunCleanupTrackingForTest().attempts).toBeGreaterThan(1)
    await cleanupPiRunFixtures()
    expect(events.filter((event) => event.startsWith("strict-"))).toEqual(["strict-1"])
    expect(events.at(-1)).toBe("root-remove")
    expect(piRunCleanupTrackingForTest().attempts).toBe(0)
  })

  // The snapshot's fixture root is the directory Docker Desktop has seen under bind mounts: made
  // again before the next test, every bind beneath it is refused there (see `snapshotPolicy`).
  it("leaves the snapshot's fixture root after a test, removes a test's other root, then that one at disposal", async () => {
    const removed: string[] = []
    const otherContext = {
      ...context,
      projectRoot: "/project-2",
      gate: { ...context.gate, root: "/gate-2", callerScope: "/root-2" },
    }
    const events = setup({
      retainedRoot: "/root-1",
      contexts: [
        { root: "/root-1", context },
        { root: "/root-2", context: otherContext },
      ],
      removedRoots: removed,
    })
    await cleanupPiRunFixtures()
    expect(removed).toEqual(["/root-2"])
    expect(piRunCleanupTrackingForTest()).toMatchObject({ roots: 0, gates: 0 })
    await disposePiRunSnapshot()
    expect(removed).toEqual(["/root-2", "/root-1"])
    expect(events.at(-1)).toBe("root-remove")
  })
})
