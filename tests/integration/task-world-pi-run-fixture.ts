import { type ChildProcess, execFile, type ForkOptions, fork } from "node:child_process"
import { randomBytes } from "node:crypto"
import { chmod, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"

import { expect } from "vitest"
import { evaluateTaskWorldPiAttempt } from "../../src/application/task-world/attempt-evaluation.js"
import { prepareTaskWorldExecutionPolicy } from "../../src/application/task-world/execution-policy.js"
import {
  inspectTaskWorldExecutionReadiness,
  taskWorldPiVersionProbe,
} from "../../src/application/task-world/execution-preflight.js"
import { runTaskWorldPiAttempt } from "../../src/application/task-world/execution-run.js"
import { runTaskCli } from "../../src/cli/task.js"
import {
  TASK_WORLD_ACCEPTANCE_GENERATIONS,
  TASK_WORLD_JUDGE_TRIES,
  type TaskWorldAttemptEvaluationResult,
  taskWorldIsolatedAcceptanceId,
  taskWorldIsolatedJudgeAttemptId,
} from "../../src/contracts/task-world-attempt-evaluation.js"
import {
  sealTaskWorldExecutionGrant,
  type TaskWorldExecutionPolicy,
} from "../../src/contracts/task-world-execution.js"
import {
  captureDockerDaemonSession,
  resolveDockerExecutable,
} from "../../src/runtime/docker-cli.js"
import type { DockerDaemonBinding } from "../../src/runtime/docker-store.js"
import { openDockerAttemptReader } from "../../src/runtime/docker-store.js"
import type { TaskWorldPiFixtureStep } from "../../src/runtime/task-world-pi-gateway-source.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import { captureSamePath, type SamePathSnapshot } from "../support/same-path-snapshot.js"
import { type PiCallerSettlement, PiRunCallers } from "./task-world-pi-run-callers.js"
import {
  assertPiProjectScopeAbsent,
  cleanupPiDockerAttemptStrict,
  type PiCleanupAttempt,
  resolvePiAttachedLeaseAttempt,
} from "./task-world-pi-run-cleanup.js"
import {
  bindPiRunGateCallers,
  closePiRunGate,
  createPiRunGate,
  disposePiRunGate,
  type PiRunDeadline,
  type PiRunGate,
  type PiRunLease,
  piRunDeadline,
  piRunWrapperScript,
  waitPiRunLeases,
} from "./task-world-pi-run-gate.js"
import {
  createTaskWorldTaskFixture,
  expectCalibratedTaskWorldFixture,
  TASK_WORLD_NODE_IMAGE,
  type TaskWorldTaskFixtureMode,
} from "./task-world-task-fixture.js"

// Shared by the real-daemon Pi run and evaluation tests; each test file gets its own instance.
const execFileAsync = promisify(execFile)
export const dockerExecutable = process.env["GOPPI_DOCKER_EXECUTABLE"] ?? "docker"
const roots = new Set<string>()
const attempts = new Map<string, PiCleanupAttempt>()
const workers = new Set<ChildProcess>()
export type GateContext = Readonly<{
  gate: PiRunGate
  projectRoot: string
  projectScopeId: string
  executable: string
  binding: DockerDaemonBinding
}>
const gates = new Map<string, GateContext>()
const retiredGates = new Set<string>()
/** Per gate root, the attached starts whose exact container a cleanup proved removed. */
const removedAttachedStarts = new Map<string, ReadonlySet<string>>()
const callers = new Map<string, PiRunCallers>()
const calibrationGates = new Map<
  string,
  Readonly<{ gate: PiRunGate; settlement: PiCallerSettlement }>
>()
const retiredCalibrationGates = new Set<string>()

export type PiRunCleanupOps = Readonly<{
  deadline: () => PiRunDeadline
  settleCallers: (context: GateContext, deadline: PiRunDeadline) => Promise<PiCallerSettlement>
  closeGate: (gate: PiRunGate, settlement: PiCallerSettlement) => Promise<void>
  waitLeases: (
    gate: PiRunGate,
    phase: "ordinary" | "all",
    deadline: PiRunDeadline,
    settlement: PiCallerSettlement,
    removedAttached?: ReadonlySet<string>,
  ) => Promise<readonly PiRunLease[]>
  resolveAttached: (
    attempts: readonly PiCleanupAttempt[],
    id: string,
    deadline: PiRunDeadline,
  ) => Promise<PiCleanupAttempt>
  readSnapshot: (
    projectRoot: string,
    attemptId: string,
  ) => Promise<Awaited<ReturnType<Awaited<ReturnType<typeof openDockerAttemptReader>>["inspect"]>>>
  cleanupAttempt: (attempt: PiCleanupAttempt, deadline: PiRunDeadline) => Promise<void>
  assertScopeAbsent: (context: GateContext, deadline: PiRunDeadline) => Promise<void>
  removeRoot: (root: string) => Promise<void>
  disposeGate: (
    gate: PiRunGate,
    settlement: PiCallerSettlement,
    removedAttached?: ReadonlySet<string>,
  ) => Promise<void>
}>

/**
 * The deadline the cleanup after a test works to, and the timeout that `afterEach` and the
 * `afterAll` disposing the snapshot are registered with. Vitest gives a hook 10 seconds by default;
 * on a loaded host the cleanup of a test that ran an evaluation took about 13 seconds, was cut
 * off, and left the snapshot undisposed. A cleanup is given the same time here, so one that cannot
 * finish fails by its own report before the hook limit ends it.
 */
export const PI_RUN_CLEANUP_DEADLINE_MS = 120_000

const defaultCleanupOps: PiRunCleanupOps = {
  deadline: () => piRunDeadline(PI_RUN_CLEANUP_DEADLINE_MS),
  settleCallers: (context, deadline) => {
    const root = [...gates].find(([, value]) => value === context)?.[0]
    const registry = root === undefined ? undefined : callers.get(root)
    if (registry === undefined) throw new Error("PI_FIXTURE_CALLER_REGISTRY_MISSING")
    registry.bindGate(context.gate.root)
    return registry.closeAndSettle(deadline)
  },
  closeGate: closePiRunGate,
  waitLeases: waitPiRunLeases,
  resolveAttached: resolvePiAttachedLeaseAttempt,
  readSnapshot: async (projectRoot, attemptId) =>
    (await openDockerAttemptReader(projectRoot)).inspect(attemptId),
  cleanupAttempt: (attempt, deadline) => cleanupPiDockerAttemptStrict(attempt, undefined, deadline),
  assertScopeAbsent: (context, deadline) =>
    assertPiProjectScopeAbsent(
      context.projectScopeId,
      context.executable,
      context.binding,
      deadline,
    ),
  removeRoot: (root) => rm(root, { recursive: true, force: true }),
  disposeGate: async (gate, settlement, removedAttached) => {
    await disposePiRunGate(gate, settlement, removedAttached)
  },
}
let cleanupOps = defaultCleanupOps
let resolveAttemptExecutable = (_projectRoot: string) => resolveDockerExecutable(dockerExecutable)

/** Isolated test seam for the real afterEach coordinator, without a Docker daemon. */
export function installPiRunCleanupHarness(
  input: Readonly<{
    contexts: readonly Readonly<{ root: string; context: GateContext }>[]
    attempts: readonly PiCleanupAttempt[]
    workers?: readonly ChildProcess[]
    snapshotInUse?: boolean
    /** The snapshot's fixture root, which the cleanup leaves in place; see `snapshotPolicy`. */
    retainedRoot?: string
    ops: PiRunCleanupOps
  }>,
): void {
  roots.clear()
  attempts.clear()
  workers.clear()
  gates.clear()
  retiredGates.clear()
  removedAttachedStarts.clear()
  callers.clear()
  calibrationGates.clear()
  retiredCalibrationGates.clear()
  for (const { root, context } of input.contexts) {
    roots.add(root)
    gates.set(root, context)
    callers.set(root, new PiRunCallers(root))
  }
  for (const attempt of input.attempts)
    attempts.set(`${attempt.projectRoot}\0${attempt.attemptId}`, attempt)
  for (const worker of input.workers ?? []) workers.add(worker)
  snapshotInUse = input.snapshotInUse ?? false
  retainedRoot = input.retainedRoot
  cleanupOps = input.ops
  resolveAttemptExecutable = (projectRoot) =>
    input.contexts.find(({ context }) => context.projectRoot === projectRoot)?.context.executable ??
    null
}

export function resetPiRunCleanupHarness(): void {
  roots.clear()
  attempts.clear()
  workers.clear()
  gates.clear()
  retiredGates.clear()
  removedAttachedStarts.clear()
  callers.clear()
  calibrationGates.clear()
  retiredCalibrationGates.clear()
  snapshotInUse = false
  retainedRoot = undefined
  cleanupOps = defaultCleanupOps
  resolveAttemptExecutable = (_projectRoot) => resolveDockerExecutable(dockerExecutable)
}

export function installPiRunCalibrationGateForTest(
  root: string,
  gate: PiRunGate,
  settlement: PiCallerSettlement,
): void {
  calibrationGates.set(root, { gate, settlement })
}

export function piRunCleanupTrackingForTest(): Readonly<{
  roots: number
  attempts: number
  workers: number
  gates: number
  retiredGates: number
  calibrationGates: number
  snapshotInUse: boolean
}> {
  return {
    roots: roots.size,
    attempts: attempts.size,
    workers: workers.size,
    gates: gates.size,
    retiredGates: retiredGates.size,
    calibrationGates: calibrationGates.size,
    snapshotInUse,
  }
}

/**
 * Call from `afterEach`: kills owned workers, removes their Docker resources and roots. A
 * snapshot's fixture root is left in place until `disposePiRunSnapshot`; see `snapshotPolicy`.
 */
export async function cleanupPiRunFixtures(): Promise<void> {
  const deadline = cleanupOps.deadline()
  const failures: Error[] = []
  const contexts: GateContext[] = []
  for (const root of roots) {
    const context = gates.get(root)
    if (context === undefined) failures.push(new Error(`PI_FIXTURE_GATE_MISSING: ${root}`))
    else contexts.push(context)
  }
  if (failures.length > 0) throw new AggregateError(failures, "PI_FIXTURE_CLEANUP_UNPROVEN")
  // Close all admissions synchronously before waiting for any caller or worker.
  const settlements = new Map<GateContext, PiCallerSettlement>()
  const pendingSettlements = contexts.map((context) => {
    try {
      return cleanupOps
        .settleCallers(context, deadline)
        .then((token) => settlements.set(context, token))
    } catch (error) {
      failures.push(new Error("PI_FIXTURE_CALLER_SETTLEMENT_UNPROVEN", { cause: error }))
      return Promise.resolve()
    }
  })
  const settledResults = await Promise.allSettled(pendingSettlements)
  for (const result of settledResults)
    if (result.status === "rejected")
      failures.push(new Error("PI_FIXTURE_CALLER_SETTLEMENT_UNPROVEN", { cause: result.reason }))
  if (failures.length > 0) throw new AggregateError(failures, "PI_FIXTURE_CLEANUP_UNPROVEN")
  for (const worker of workers) {
    if (worker.exitCode === null && worker.signalCode === null && !worker.kill("SIGKILL"))
      failures.push(new Error("PI_FIXTURE_WORKER_KILL_FAILED"))
  }
  for (const worker of workers) {
    if (worker.exitCode !== null || worker.signalCode !== null) {
      workers.delete(worker)
      continue
    }
    try {
      await new Promise<void>((resolveExit, rejectExit) => {
        const timeout = setTimeout(
          () => rejectExit(new Error("PI_FIXTURE_WORKER_EXIT_UNPROVEN")),
          deadline.remainingMs(),
        )
        worker.once("exit", () => {
          clearTimeout(timeout)
          resolveExit()
        })
        worker.once("error", (error) => {
          clearTimeout(timeout)
          rejectExit(error)
        })
      })
      workers.delete(worker)
    } catch (error) {
      failures.push(new Error("PI_FIXTURE_WORKER_EXIT_UNPROVEN", { cause: error }))
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, "PI_FIXTURE_CLEANUP_UNPROVEN")

  // Every producer registration is disabled before the first Docker inventory or mutation.
  for (const context of contexts) {
    try {
      const root = [...gates].find(([, value]) => value === context)?.[0]
      if (root === undefined) throw new Error("PI_FIXTURE_GATE_TRACKING_INVALID")
      const token = settlements.get(context)
      if (token === undefined) throw new Error("PI_FIXTURE_CALLER_SETTLEMENT_UNPROVEN")
      if (!retiredGates.has(root)) await cleanupOps.closeGate(context.gate, token)
    } catch (error) {
      failures.push(
        new Error(`PI_FIXTURE_GATE_CLOSE_UNPROVEN: ${context.gate.root}`, { cause: error }),
      )
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, "PI_FIXTURE_CLEANUP_UNPROVEN")

  for (const context of contexts) {
    try {
      const relevant = [...attempts.values()].filter(
        (attempt) => attempt.projectRoot === context.projectRoot,
      )
      const root = [...gates].find(([, value]) => value === context)?.[0]
      if (root === undefined) throw new Error("PI_FIXTURE_GATE_TRACKING_INVALID")
      const token = settlements.get(context)
      if (token === undefined) throw new Error("PI_FIXTURE_CALLER_SETTLEMENT_UNPROVEN")
      const leases = retiredGates.has(root)
        ? []
        : await cleanupOps.waitLeases(context.gate, "ordinary", deadline, token)
      for (const attempt of relevant) {
        if (attempt.executable !== context.executable)
          throw new Error("PI_FIXTURE_DOCKER_EXECUTABLE_MISMATCH")
        const snapshot = await cleanupOps.readSnapshot(attempt.projectRoot, attempt.attemptId)
        if (
          snapshot !== null &&
          (snapshot.daemonBinding?.context_name !== context.binding.context_name ||
            snapshot.daemonBinding.engine_id !== context.binding.engine_id)
        )
          throw new Error("PI_FIXTURE_DAEMON_BINDING_MISMATCH")
      }
      const active = leases.filter((lease) => lease.state === "active" && lease.attachedId !== null)
      const ids = active.map((lease) => lease.attachedId)
      if (new Set(ids).size !== ids.length) throw new Error("PI_FIXTURE_ATTACHED_LEASE_DUPLICATE")
      const attachedAttempts = new Map<string, PiCleanupAttempt>()
      for (const lease of active) {
        const id = lease.attachedId
        if (id === null) throw new Error("PI_FIXTURE_ATTACHED_LEASE_INVALID")
        const owner = await cleanupOps.resolveAttached(relevant, id, deadline)
        attachedAttempts.set(`${owner.projectRoot}\0${owner.attemptId}`, owner)
      }
      for (const owner of attachedAttempts.values())
        await cleanupOps.cleanupAttempt(owner, deadline)
      // Each attached ID is its owner's journaled container, which that cleanup proved removed.
      const removedAttached = new Set([
        ...(removedAttachedStarts.get(root) ?? []),
        ...ids.filter((id): id is string => id !== null),
      ])
      removedAttachedStarts.set(root, removedAttached)
      if (!retiredGates.has(root))
        await cleanupOps.waitLeases(context.gate, "all", deadline, token, removedAttached)
      // The second pass covers commands that settled while the exact attached containers stopped.
      for (const attempt of relevant) {
        const snapshot = await cleanupOps.readSnapshot(attempt.projectRoot, attempt.attemptId)
        if (snapshot === null) continue // A planned ID cannot mutate before its reservation.
        if (
          snapshot.daemonBinding?.context_name !== context.binding.context_name ||
          snapshot.daemonBinding.engine_id !== context.binding.engine_id
        )
          throw new Error("PI_FIXTURE_DAEMON_BINDING_MISMATCH")
        await cleanupOps.cleanupAttempt(attempt, deadline)
      }
      await cleanupOps.assertScopeAbsent(context, deadline)
    } catch (error) {
      failures.push(
        new Error(`PI_FIXTURE_ROOT_CLEANUP_UNPROVEN: ${context.projectRoot}`, { cause: error }),
      )
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, "PI_FIXTURE_CLEANUP_UNPROVEN")
  for (const context of contexts) {
    const root = [...gates].find(([, value]) => value === context)?.[0]
    if (root === undefined) throw new Error("PI_FIXTURE_GATE_TRACKING_INVALID")
    const calibration = calibrationGates.get(root)
    if (calibration === undefined || retiredCalibrationGates.has(root)) continue
    try {
      await cleanupOps.disposeGate(calibration.gate, calibration.settlement)
      retiredCalibrationGates.add(root)
    } catch (error) {
      failures.push(new Error(`PI_FIXTURE_CALIBRATION_GATE_UNPROVEN: ${root}`, { cause: error }))
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, "PI_FIXTURE_CLEANUP_UNPROVEN")
  // A disposed gate cannot admit another producer; retaining this state permits root-removal retry.
  for (const context of contexts) {
    const root = [...gates].find(([, value]) => value === context)?.[0]
    if (root === undefined) throw new Error("PI_FIXTURE_GATE_TRACKING_INVALID")
    if (retiredGates.has(root)) continue
    const token = settlements.get(context)
    if (token === undefined) throw new Error("PI_FIXTURE_CALLER_SETTLEMENT_UNPROVEN")
    try {
      await cleanupOps.disposeGate(context.gate, token, removedAttachedStarts.get(root))
      retiredGates.add(root)
    } catch (error) {
      failures.push(new Error(`PI_FIXTURE_GATE_DISPOSAL_UNPROVEN: ${root}`, { cause: error }))
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, "PI_FIXTURE_CLEANUP_UNPROVEN")
  for (const context of contexts) {
    const root = [...gates].find(([, value]) => value === context)?.[0]
    if (root === undefined) throw new Error("PI_FIXTURE_GATE_TRACKING_INVALID")
    try {
      // The snapshot's root stays for its next restore; `disposePiRunSnapshot` removes it.
      if (root !== retainedRoot) await cleanupOps.removeRoot(root)
      roots.delete(root)
      gates.delete(root)
      retiredGates.delete(root)
      removedAttachedStarts.delete(root)
      callers.delete(root)
      calibrationGates.delete(root)
      retiredCalibrationGates.delete(root)
      for (const [key, attempt] of attempts)
        if (attempt.projectRoot === context.projectRoot) attempts.delete(key)
    } catch (error) {
      failures.push(new Error(`PI_FIXTURE_ROOT_REMOVE_FAILED: ${root}`, { cause: error }))
    }
  }
  if (failures.length === 0) snapshotInUse = false
  if (failures.length > 0) throw new AggregateError(failures, "PI_FIXTURE_CLEANUP_UNPROVEN")
}

/** Cleaned up after each test even when an assertion fails first. */
export function trackPiRunAttempt(attemptId: string, projectRoot: string): void {
  const key = `${projectRoot}\0${attemptId}`
  if (attempts.has(key)) return
  attempts.set(key, {
    attemptId,
    projectRoot,
    executable: resolveAttemptExecutable(projectRoot),
  })
}

/** Register every deterministic exercise and judge ID before an evaluator can reserve Docker. */
export function trackPiEvaluationAttempts(
  policy: Pick<TaskWorldExecutionPolicy, "attempt_id" | "test_id">,
  projectRoot: string,
): void {
  for (let generation = 0; generation < TASK_WORLD_ACCEPTANCE_GENERATIONS; generation += 1) {
    const exerciseId = taskWorldIsolatedAcceptanceId({
      policy_attempt_id: policy.attempt_id,
      test_id: policy.test_id,
      generation,
    })
    trackPiRunAttempt(exerciseId, projectRoot)
    for (let judgeTry = 0; judgeTry < TASK_WORLD_JUDGE_TRIES; judgeTry += 1)
      trackPiRunAttempt(taskWorldIsolatedJudgeAttemptId(exerciseId, judgeTry), projectRoot)
  }
}

/**
 * Evaluates until the run concludes. Each call starts at most one new generation, and a run whose
 * start a loaded host did not observe is retried, so this takes up to three calls.
 */
export async function evaluateToConclusion(
  evaluate: () => Promise<TaskWorldAttemptEvaluationResult>,
): Promise<TaskWorldAttemptEvaluationResult> {
  let result = await evaluate()
  for (let call = 1; call < 3 && result.next_action === "evaluate_attempt"; call += 1)
    result = await evaluate()
  return result
}

/** Settings that act only after calibration, on the policy; see `snapshotPolicy`. */
type PolicyOptions = Readonly<{ piImage?: string; workloadTimeoutMs?: number }>

export async function readyPolicy(
  options: PolicyOptions & Readonly<{ mode?: TaskWorldTaskFixtureMode }>,
) {
  const task = await calibratedTask(options.mode)
  const registry = new PiRunCallers(task.fixture.root)
  callers.set(task.fixture.root, registry)
  return registry.run(() => policyFor(task, options, registry))
}

let snapshot: Readonly<{ task: CalibratedTask; files: SamePathSnapshot }> | undefined
let snapshotInUse = false
/** The snapshot's fixture root, which the cleanup after a test leaves in place; see `snapshotPolicy`. */
let retainedRoot: string | undefined

/**
 * `readyPolicy` on this file's calibrated task: created and calibrated once, at the first test that
 * asks, then restored at the same absolute path for each test, since its records name that path.
 * The policy is prepared afresh after each restore, so every test gets its own attempt ID and
 * Docker resources. A test whose task differs (`mode`), or that needs a second task, calibrates its
 * own with `readyPolicy`.
 *
 * This saves only repeated identical calibrations. Each test still evaluates a task the product
 * calibrated, restored byte for byte as calibration left it (`captureSamePath` checks the kept copy
 * against its inventory before every restore), the product checks that calibration on every use as
 * before, and task-world-calibration.test.ts still calibrates afresh. The restore keeps a directory
 * that is still at its path, and the cleanup after a test leaves the root there for the same reason:
 * Docker Desktop reports every path under a root absent to its daemon once that root was removed
 * and made again after its subdirectories were bind-mounted. The attempt root, the parent of every
 * path a candidate binds, is part of the snapshot for that reason and is only emptied by a restore.
 * Every file is written anew, so a file has new device and inode numbers after each restore and a
 * directory keeps them. Should a read of the restored records compare them, these tests must go
 * back to `readyPolicy`.
 */
export async function snapshotPolicy(options: PolicyOptions = {}) {
  if (snapshotInUse)
    throw new Error("SNAPSHOT_IN_USE: create a test's second task with readyPolicy")
  snapshotInUse = true
  if (snapshot === undefined) {
    const task = await calibratedTask(undefined)
    // The attempt root, empty, is part of the snapshot: it is the parent of every path a test's
    // candidate binds, so each restore keeps it where it is and only empties it.
    await mkdir(join(task.fixture.root, "attempts"), { mode: 0o700 })
    const files = await captureSamePath(task.fixture.root)
    retainedRoot = task.fixture.root
    snapshot = { task, files }
  }
  // Registered first, so the cleanup also removes a root that a failed restore left half made: a
  // failed restore gives the root up for removal, and the next test's restore makes it again.
  roots.add(snapshot.task.fixture.root)
  const activeSnapshot = snapshot
  const registry = new PiRunCallers(activeSnapshot.task.fixture.root)
  callers.set(activeSnapshot.task.fixture.root, registry)
  return registry.run(async () => {
    await activeSnapshot.files.restore().catch((cause: unknown) => {
      retainedRoot = undefined
      throw cause
    })
    return policyFor(activeSnapshot.task, options, registry)
  })
}

/**
 * Call from `afterAll`: removes the copy this file's snapshot kept and its fixture root, which the
 * cleanup after each test leaves in place.
 */
export async function disposePiRunSnapshot(): Promise<void> {
  if (attempts.size > 0 || snapshotInUse) throw new Error("PI_FIXTURE_SNAPSHOT_DISPOSAL_UNPROVEN")
  const files = snapshot?.files
  const root = retainedRoot
  snapshot = undefined
  retainedRoot = undefined
  await files?.dispose()
  if (root !== undefined) await cleanupOps.removeRoot(root)
}

type CalibratedTask = Awaited<ReturnType<typeof calibratedTask>>

/** A new task fixture with its logging Docker wrapper, calibrated through that wrapper. */
async function calibratedTask(mode: TaskWorldTaskFixtureMode | undefined) {
  const fixture = await createTaskWorldTaskFixture({
    rootPrefix: join(HOST_TEMPORARY_ROOT, "goppi-a3-e2-"),
    register: (root) => roots.add(root),
    ...(mode === undefined ? {} : { mode }),
  })
  const log = join(fixture.root, "docker-calls.ndjson")
  const hook = join(fixture.root, "docker-hook.json")
  const wrapper = join(fixture.root, "docker-wrapper.mjs")
  const calibrationExecutable = resolveDockerExecutable(dockerExecutable)
  if (calibrationExecutable === null) throw new Error("PI_FIXTURE_DOCKER_EXECUTABLE_UNRESOLVED")
  const calibrationGate = await createPiRunGate()
  const registry = new PiRunCallers(fixture.root)
  callers.set(fixture.root, registry)
  bindPiRunGateCallers(calibrationGate, registry)
  try {
    await registry.run(async (signal) => {
      await writeFile(
        wrapper,
        piRunWrapperScript(calibrationGate, log, hook, calibrationExecutable),
        {
          mode: 0o700,
        },
      )
      await chmod(wrapper, 0o700)
      await expectCalibratedTaskWorldFixture(fixture, wrapper, signal)
    })
  } finally {
    const deadline = piRunDeadline(120_000)
    registry.bindGate(calibrationGate.root)
    const settlement = await registry.closeAndSettle(deadline)
    await closePiRunGate(calibrationGate, settlement)
    calibrationGates.set(fixture.root, { gate: calibrationGate, settlement })
    await waitPiRunLeases(calibrationGate, "all", deadline, settlement)
  }
  return { fixture, log, hook, wrapper }
}

async function policyFor(task: CalibratedTask, options: PolicyOptions, runRegistry: PiRunCallers) {
  const { fixture, log, hook } = task
  const policy = await prepareTaskWorldExecutionPolicy({
    project_root: fixture.projectRoot,
    task_id: fixture.taskId,
    test_id: fixture.testId,
    pi_image_repo_digest: options.piImage ?? (await repoDigest(piImageName())),
    gateway_image_repo_digest: await repoDigest(gatewayImageName()),
    model: "example-model-1",
    allowed_new_paths: ["src/new.js"],
    max_gateway_requests: 4,
    max_gateway_request_bytes: 256 * 1024,
    max_output_tokens: 128,
    workload_timeout_ms: options.workloadTimeoutMs ?? 120_000,
    max_reported_cost_usd: 0.25,
  })
  trackPiRunAttempt(policy.attempt_id, fixture.projectRoot)
  for (let generation = 0; generation < 3; generation += 1)
    trackPiRunAttempt(taskWorldPiVersionProbe(policy, generation).attempt_id, fixture.projectRoot)
  const attemptRoot = join(fixture.root, "attempts")
  // A snapshot's restore leaves the attempt root of the test before in place, empty.
  await mkdir(attemptRoot, { mode: 0o700 }).catch((cause: NodeJS.ErrnoException) => {
    if (cause.code !== "EEXIST") throw cause
  })
  if ((await readdir(attemptRoot)).length > 0) throw new Error("PI_FIXTURE_ATTEMPT_ROOT_NOT_EMPTY")
  const executable = resolveDockerExecutable(dockerExecutable)
  if (executable === null) throw new Error("PI_FIXTURE_DOCKER_EXECUTABLE_UNRESOLVED")
  const captured = await captureDockerDaemonSession({ executable, timeoutMs: 60_000 })
  if (captured.kind !== "ready") throw new Error("PI_FIXTURE_DAEMON_BINDING_UNAVAILABLE")
  const gate = await createPiRunGate()
  bindPiRunGateCallers(gate, runRegistry)
  gates.set(fixture.root, {
    gate,
    projectRoot: fixture.projectRoot,
    projectScopeId: (await openDockerAttemptReader(fixture.projectRoot)).projectScopeId,
    executable,
    binding: captured.session.binding,
  })
  const wrapper = join(fixture.root, `docker-wrapper-${gate.epoch}.mjs`)
  await writeFile(wrapper, piRunWrapperScript(gate, log, hook, executable), { mode: 0o700 })
  await chmod(wrapper, 0o700)
  const calls = async () =>
    (await readFile(log, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as string[])
  const requestFor = (grant: unknown, steps: readonly TaskWorldPiFixtureStep[]) => ({
    project_root: fixture.projectRoot,
    task_id: fixture.taskId,
    workspace_root: attemptRoot,
    grant,
    provider: { kind: "fixture" as const, steps },
    docker_executable: wrapper,
  })
  return {
    fixture,
    policy,
    attemptRoot,
    wrapper,
    withCaller: <T>(action: (signal: AbortSignal) => Promise<T>) => runRegistry.run(action),
    inspectReadiness: (grant: unknown, steps: readonly TaskWorldPiFixtureStep[]) =>
      runRegistry.run(() => inspectTaskWorldExecutionReadiness(requestFor(grant, steps))),
    run: (grant: unknown, steps: readonly TaskWorldPiFixtureStep[]) =>
      runRegistry.run(() => runTaskWorldPiAttempt(requestFor(grant, steps))),
    evaluate: (request: unknown) =>
      runRegistry.run((signal) => evaluateTaskWorldPiAttempt(request, { signal })),
    startWorker: (modulePath: string | URL, args: readonly string[], options: ForkOptions) => {
      const worker = runRegistry.startWorker(() => fork(modulePath, [...args], options))
      workers.add(worker)
      return worker
    },
    calls,
    request: requestFor,
    hookOnVolumeCreate: (target: string) =>
      runRegistry.run(() => writeFile(hook, JSON.stringify({ target }))),
    /** The next `container rm` kills the Docker caller's process once, before removing anything. */
    killOnContainerRemove: () =>
      runRegistry.run(() => writeFile(hook, JSON.stringify({ kill_on: "container_rm" }))),
    /** The next attached start kills the Docker caller's process once, then still starts it. */
    killOnAttachedStart: () =>
      runRegistry.run(() => writeFile(hook, JSON.stringify({ kill_on: "attached_start" }))),
    /** Gateway, candidate and probe starts; the collector's plain `start --attach` is excluded. */
    podStarts: async () =>
      (await calls()).filter(
        (argv) => argv[0] === "start" && (argv.length === 2 || argv.includes("--interactive")),
      ).length,
    /** Version probes, candidate creations and candidate starts issued through the wrapper. */
    counts: async () => {
      const issued = await calls()
      const journal = await (await openDockerAttemptReader(fixture.projectRoot)).inspect(
        policy.attempt_id,
      )
      const candidate = journal?.container?.container_id
      return {
        probe: issued.filter((argv) => argv[0] === "create" && argv.includes("exec pi --version"))
          .length,
        candidateCreate: issued.filter(
          (argv) => argv[0] === "create" && argv.includes("dev.goppi.role=candidate"),
        ).length,
        candidateStart: issued.filter(
          (argv) => argv[0] === "start" && candidate !== undefined && argv.at(-1) === candidate,
        ).length,
      }
    },
  }
}

export function grantFor(policy: TaskWorldExecutionPolicy) {
  return sealTaskWorldExecutionGrant({
    schema: "goppi.task_world_execution_grant.v1",
    task_id: policy.task_id,
    attempt_id: policy.attempt_id,
    policy_digest: policy.content_digest,
    authorization_id: `grant-${randomBytes(16).toString("hex")}`,
    authorized_by: "operator-declared",
    authorized_at: new Date(Date.now() - 60_000).toISOString(),
    expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
    max_gateway_requests: policy.max_gateway_requests,
    max_reported_cost_usd: policy.max_reported_cost_usd,
    provenance: "operator_declared_unverified",
    accepts_unverified_local_review: true,
    reported_cost_is_not_provider_billing_cap: true,
  })
}

function piImageName(): string {
  return process.env["GOPPI_DOCKER_PI_IMAGE"] ?? "goppi-pi:1.8.0"
}

/** The pinned reference: a runner that pulls the image by digest has no local tag to resolve. */
function gatewayImageName(): string {
  return process.env["GOPPI_DOCKER_GATEWAY_IMAGE"] ?? TASK_WORLD_NODE_IMAGE
}

export async function repoDigest(name: string): Promise<string> {
  const digests = JSON.parse(
    await docker(["image", "inspect", name, "--format", "{{json .RepoDigests}}"]),
  ) as unknown
  if (!Array.isArray(digests) || typeof digests[0] !== "string")
    throw new Error(`PINNED_IMAGE_REQUIRED: ${name}`)
  return digests[0]
}

export async function docker(argv: readonly string[]): Promise<string> {
  const result = await execFileAsync(dockerExecutable, [...argv], {
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
  })
  return result.stdout.trim()
}

export async function expectNoPodResources(attemptId: string): Promise<void> {
  const label = `label=dev.goppi.attempt=${attemptId}`
  expect(await docker(["ps", "-aq", "--filter", label])).toBe("")
  expect(await docker(["volume", "ls", "-q", "--filter", label])).toBe("")
}

export async function cli(argv: readonly string[]) {
  const project = argv[argv.indexOf("--project") + 1]
  const root = [...gates].find(([, context]) => context.projectRoot === project)?.[0]
  const registry = root === undefined ? undefined : callers.get(root)
  if (registry === undefined) throw new Error("PI_FIXTURE_CALLER_REGISTRY_MISSING")
  const stdout: string[] = []
  const stderr: string[] = []
  const code = await registry.run(() =>
    runTaskCli(argv, {
      cwd: "/",
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
    }),
  )
  return { code, stdout: stdout.join(""), stderr: stderr.join("") }
}

export async function waitFor(condition: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 120_000
  while (Date.now() < deadline) {
    if (await condition()) return
    await new Promise<void>((resolveTurn) => setTimeout(resolveTurn, 250))
  }
  throw new Error("CONDITION_TIMEOUT")
}

export async function waitForMessage(worker: ChildProcess, type: string): Promise<void> {
  await new Promise<void>((resolveMessage, reject) => {
    const timeout = setTimeout(() => reject(new Error(`worker did not report ${type}`)), 30_000)
    worker.on("message", (message: unknown) => {
      if (
        typeof message === "object" &&
        message !== null &&
        "type" in message &&
        message.type === type
      ) {
        clearTimeout(timeout)
        resolveMessage()
      }
    })
    worker.once("exit", (code, signal) => {
      clearTimeout(timeout)
      reject(new Error(`worker exited before ${type}: code=${String(code)} signal=${signal}`))
    })
  })
}
