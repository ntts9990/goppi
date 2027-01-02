import { execFileSync, spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { existsSync, lstatSync } from "node:fs"
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { hostname, tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import {
  exportBaselineSnapshot,
  inventoryHarness,
} from "../../src/application/live-execution/harness-snapshot.js"
import {
  runTaskWorldAcceptanceTest,
  taskWorldAcceptanceRunUnobserved,
} from "../../src/application/task-world/acceptance-run.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import { ProjectError } from "../../src/project/errors.js"
import { NO_OUTPUT } from "../../src/runtime/captured-stream.js"
import { DOCKER_DAEMON_SESSION_CALL_FACTOR } from "../../src/runtime/docker-cli.js"
import {
  createReceipt,
  type DockerContainerState,
  dockerTargetAbsent,
  END_ATTEMPT_DOCKER_CALLS,
  LATE_OOM_REPORT_WAIT_MS,
  observeAttachedStart,
  ownedLabelArgs,
  processOutcome,
} from "../../src/runtime/docker-container-ops.js"
import {
  DOCKER_CREATE_UNRESOLVED_DETAIL,
  type DockerProcessRequestV1,
  type DockerProcessRequestV2,
  type TaskWorldDockerRequestV3,
  type TaskWorldDockerRequestV4,
  type TaskWorldWorkspaceIdentity,
  taskWorldBaseInventoryDigest,
} from "../../src/runtime/docker-contracts.js"
import {
  classifyTaskWorldPrestartObservation,
  createLocalDockerExecutor,
} from "../../src/runtime/docker-executor.js"
import {
  calibrationInputStatus,
  createDockerAttemptStore,
  type DockerAttemptStoreTestOptions,
  dockerContainerName,
  openDockerAttemptReader,
} from "../../src/runtime/docker-store.js"
import { taskWorldCalibrationLoaderSource } from "../../src/runtime/task-world-calibration-loader.js"
import { scanTaskWorldWorkspace } from "../../src/runtime/task-world-workspace-reader.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import { capturedStream, outputBytes } from "./captured-output.js"
import {
  rebindDockerCreateRecordsFixture,
  rebindDockerOwnerScopeFixture,
} from "./docker-owner-scope-fixture.js"
import {
  createFakeDockerPi,
  type FakeDockerPiCall,
  type FakeDockerPiConfig,
} from "./fake-docker-pi.js"
import { UNALLOCATABLE_PID } from "./unallocatable-pid.js"

const IMAGE = `node@sha256:${"a".repeat(64)}`
const IMAGE_ID = `sha256:${"1".repeat(64)}`
const IMAGES = { [IMAGE]: { id: IMAGE_ID, env: ["PATH=/usr/local/bin:/usr/bin:/bin"] } }
// Limits for a test that examines no deadline: far beyond any Docker call or workload these fakes
// make, so a host slowed by other work cannot change what such a test observes. A test of a
// deadline sets its own and keeps the delays it injects seconds away from it.
const ROOMY = { workload: 30_000, cli: 30_000 } as const
const VERSIONS = ["v1", "v4"] as const
const roots = new Set<string>()
// The fake Docker CLI is a Node script and the v4 source checks need POSIX ownership.
const describeFake = process.platform === "win32" ? describe.skip : describe

// A read or a write of one named journal file fails as a test sets it; storage is otherwise real.
const injected = vi.hoisted(() => ({
  read: null as null | Readonly<{ artifact: string; error: unknown; once?: boolean }>,
  writes: [] as string[],
  write: null as null | Readonly<{
    artifact: string | readonly string[]
    error?: unknown
    after?: () => void | Promise<void>
  }>,
}))
vi.mock("../../src/project/artifacts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/project/artifacts.js")>()
  return {
    ...actual,
    readProjectFile: async (...args: Parameters<typeof actual.readProjectFile>) => {
      const failure = injected.read
      if (failure !== null && String(args[1]).endsWith(`/${failure.artifact}`)) {
        if (failure.once === true) injected.read = null
        throw failure.error
      }
      return actual.readProjectFile(...args)
    },
  }
})
vi.mock("../../src/project/immutable-artifacts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/project/immutable-artifacts.js")>()
  return {
    ...actual,
    writeImmutableProjectJson: async (
      ...args: Parameters<typeof actual.writeImmutableProjectJson>
    ) => {
      const hook = injected.write
      if (
        hook === null ||
        ![hook.artifact].flat().some((name) => String(args[1]).endsWith(`/${name}`))
      )
        return actual.writeImmutableProjectJson(...args).then((value) => {
          injected.writes.push(String(args[1]).split("/").at(-1) ?? "")
          return value
        })
      if (hook.error !== undefined) throw hook.error
      const written = await actual.writeImmutableProjectJson(...args)
      injected.writes.push(String(args[1]).split("/").at(-1) ?? "")
      await hook.after?.()
      return written
    },
  }
})

/** A Node system error naming its system call, as a failed read or write reports one. */
function ioFailure(syscall: string): Error {
  return Object.assign(new Error(`EIO: i/o error, ${syscall}`), { code: "EIO", errno: -5, syscall })
}

afterEach(async () => {
  injected.read = null
  injected.write = null
  injected.writes.length = 0
  for (const root of roots) await rm(root, { recursive: true, force: true })
  roots.clear()
})

describeFake("v1-v4 attached start against a fake Docker CLI (no daemon)", () => {
  it.each([
    {
      label: "the start wait ends before Docker starts",
      config: { startDelayMs: 10_000 },
      limits: { workload: 1_000, cli: 3_000 },
    },
    {
      label: "Docker reports a start error",
      config: { acceptanceStartFailures: 1 },
      limits: ROOMY,
    },
    {
      label: "the attach fails without a Docker start error",
      config: { acceptanceStartFailures: 1, acceptanceStartErrorOmitted: true },
      limits: ROOMY,
    },
  ] as const)(
    "records proved absence after $label",
    async ({ config, limits }) => {
      const run = await attachedStart("v4-attempt", config, limits)
      const first = await run.execute()
      expect(first).toMatchObject({
        kind: "observed",
        receipt: { termination_reason: "start_failed", observed_started_at: null },
        cleanup: "removed",
      })
      if (first.kind !== "observed") throw new Error("OBSERVATION_MISSING")
      const journal = await run.journal()
      expect(journal?.runObserved).toMatchObject({
        state: "closed_without_start",
        basis: "start_failed_and_absent",
      })
      expect(journal?.receipt).toMatchObject({ termination_reason: "start_failed" })
      if (journal === null) throw new Error("JOURNAL_MISSING")
      expect(await taskWorldAcceptanceRunUnobserved(journal, async () => null)).toBe(true)
      const calls = await run.fake.calls()
      expect(await run.execute()).toMatchObject({
        kind: "recorded",
        receipt: first.receipt,
        cleanup: "removed",
      })
      const completedJournal = await run.journal()
      if (completedJournal === null) throw new Error("JOURNAL_MISSING")
      expect(await taskWorldAcceptanceRunUnobserved(completedJournal, async () => null)).toBe(true)
      expect(
        (await run.fake.calls()).filter((call) => ["create", "start"].includes(call.argv[0] ?? "")),
      ).toEqual(calls.filter((call) => ["create", "start"].includes(call.argv[0] ?? "")))
    },
    30_000,
  )

  it.each([
    {
      label: "a late start",
      config: { startDelayMs: 10_000, lateStartOn: "remove", removeFailures: 1 },
      limits: { workload: 1_000, cli: 3_000 },
      state: "started",
    },
    {
      label: "a start between the last look and the removal",
      config: { startDelayMs: 10_000, lateStartOn: "remove" },
      limits: { workload: 1_000, cli: 3_000 },
      state: "unknown",
    },
    {
      label: "an ended watcher",
      config: { eventsFailAt: "attach", startDelayMs: 10_000 },
      limits: { workload: 1_000, cli: 3_000 },
      state: "unknown",
    },
    {
      label: "an ended watcher and failed inspection",
      config: { eventsFailAt: "attach", startDelayMs: 10_000, failInspectsAfterStart: true },
      limits: { workload: 1_000, cli: 3_000 },
      state: "unknown",
    },
    {
      label: "a container that remains after start was withheld",
      config: { eventsOmitCreate: true },
      limits: { workload: 1_000, cli: 3_000 },
      state: "unknown",
    },
  ] as const)(
    "does not mark $label as closed without start",
    async ({ config, limits, state }) => {
      const run = await attachedStart("v4-attempt", config, limits)
      const result = await run.execute()
      expect(result).toMatchObject({ kind: "observed" })
      const journal = await run.journal()
      expect(journal?.runObserved?.state).toBe(state)
      if (journal === null) throw new Error("JOURNAL_MISSING")
      expect(await taskWorldAcceptanceRunUnobserved(journal, async () => null)).toBe(false)
    },
    30_000,
  )

  it("does not record a start or receipt while removal remains unconfirmed", async () => {
    const run = await attachedStart(
      "v4-attempt",
      { startDelayMs: 10_000, failRemove: ["workload"] },
      { workload: 1_000, cli: 3_000 },
    )
    expect(await run.execute()).toMatchObject({
      kind: "unavailable",
      detail: "WORKLOAD_END_UNCONFIRMED",
    })
    const journal = await run.journal()
    expect(journal?.runObserved).toBeNull()
    expect(journal?.receipt).toBeNull()
  }, 30_000)

  it("keeps a failed inspection unknown after a proved removal", async () => {
    const run = await attachedStart(
      "v4-attempt",
      { startDelayMs: 10_000, failInspectsAfterStart: true },
      { workload: 1_000, cli: 3_000 },
    )
    expect(await run.execute()).toMatchObject({
      kind: "observed",
      receipt: { termination_reason: "start_failed", observed_started_at: null },
      cleanup: "pending",
    })
    const journal = await run.journal()
    expect(journal?.runObserved).toMatchObject({
      state: "unknown",
      basis: "start_status_unresolved",
    })
    if (journal === null) throw new Error("JOURNAL_MISSING")
    expect(await taskWorldAcceptanceRunUnobserved(journal, async () => null)).toBe(false)
  }, 30_000)

  it("keeps empty or incomplete retained prestart state unknown", () => {
    const unstarted: DockerContainerState = {
      id: "c".repeat(64),
      imageId: IMAGE_ID,
      name: "goppi-prestart",
      labels: {},
      running: false,
      exitCode: 0,
      oomKilled: false,
      startError: false,
      startedAt: null,
      finishedAt: null,
      createdAt: null,
    }
    for (const retained of [[], [unstarted]] as const)
      expect(
        classifyTaskWorldPrestartObservation(retained, false, "start_not_issued_and_absent"),
      ).toEqual({ state: "unknown", basis: "start_status_unresolved" })
    expect(
      classifyTaskWorldPrestartObservation([unstarted], true, "start_not_issued_and_absent"),
    ).toEqual({ state: "closed_without_start", basis: "start_not_issued_and_absent" })
    expect(
      classifyTaskWorldPrestartObservation(
        [{ ...unstarted, running: true }],
        false,
        "start_not_issued_and_absent",
      ),
    ).toEqual({ state: "started", basis: "container_state_started" })
    expect(
      classifyTaskWorldPrestartObservation(
        [{ ...unstarted, startedAt: "2026-11-25T00:00:00.000Z" }],
        true,
        "start_not_issued_and_absent",
      ),
    ).toEqual({ state: "started", basis: "container_state_started" })
  })

  it("publishes 22 before output, terminal, receipt, persistence, cleanup, and input check", async () => {
    const run = await attachedStart("v4-attempt", {}, ROOMY)
    expect(await run.execute()).toMatchObject({ kind: "observed" })
    const ordered = [
      "22-run-observed.json",
      "25-calibration-output.json",
      "30-terminal-observed.json",
      "receipt.json",
      "40-receipt-persisted.json",
      "50-container-cleaned.json",
      "60-calibration-input-checked.json",
    ]
    expect(injected.writes.filter((artifact) => ordered.includes(artifact))).toEqual(ordered)
  }, 30_000)

  it("poisons an attempt session at callback confirmation without publishing 22 or touching the target again", async () => {
    const run = await attachedStart("v4-attempt", { retargetEngineOnCommand: "start" }, ROOMY)
    expect(await run.execute()).toEqual({
      kind: "unavailable",
      code: "DOCKER_UNAVAILABLE",
      retryable: true,
    })
    const entries = await readdir(run.journalPath)
    expect(entries).toEqual([
      "00-reserved.json",
      "01-owner-pid-namespace.json",
      "10-container-created.json",
      "15-mount-checked.json",
      "20-start-intended.json",
    ])
    const calls = await run.fake.calls()
    const start = calls.findIndex((call) => call.argv[0] === "start")
    expect(start).toBeGreaterThanOrEqual(0)
    expect(
      calls
        .slice(start + 1)
        .some((call) =>
          ["inspect", "kill", "rm", "create", "start"].includes(
            call.argv[0] === "container" ? (call.argv[1] ?? "") : (call.argv[0] ?? ""),
          ),
        ),
    ).toBe(false)
  })

  it.each(["before", "after"] as const)(
    "stops attempt spending when durable start publication fails %s its write",
    async (phase) => {
      const run = await attachedStart(
        "v4-attempt",
        { runAfterStartMs: 30_000 },
        { workload: 1_000, cli: ROOMY.cli },
      )
      injected.write =
        phase === "before"
          ? { artifact: "22-run-observed.json", error: ioFailure("write") }
          : { artifact: "22-run-observed.json", after: () => Promise.reject(ioFailure("fsync")) }
      expect(await run.execute()).toEqual({
        kind: "unavailable",
        code: "STORAGE_FAILED",
        retryable: true,
      })
      const containers = Object.values((await run.fake.state()).containers)
      expect(containers).toHaveLength(1)
      expect(containers[0]?.running).toBe(false)
      const entries = await readdir(run.journalPath)
      expect(entries.includes("22-run-observed.json")).toBe(phase === "after")
      expect(
        entries.filter((entry) =>
          [
            "25-calibration-output.json",
            "30-terminal-observed.json",
            "receipt.json",
            "40-receipt-persisted.json",
            "50-container-cleaned.json",
            "60-calibration-input-checked.json",
          ].includes(entry),
        ),
      ).toEqual([])
      injected.write = null
      await rewriteOwner(run.journalPath, { pid: UNALLOCATABLE_PID })
      const recoverer = createLocalDockerExecutor({
        projectRoot: run.projectRoot,
        workspaceRoot: run.workspaceRoot,
        dockerExecutable: run.fake.executable,
      })
      const recovered = await recoverer.recoverTaskWorldCalibration(run.attemptId)
      expect(recovered, JSON.stringify(recovered)).toMatchObject({
        kind: "unavailable",
        code: "INPUT_CHECK_INCOMPLETE",
      })
      expect(await run.journal()).toMatchObject({
        runObserved: { state: "started" },
        receipt: { termination_reason: "outcome_unknown_after_start" },
      })
      expect((await run.fake.calls()).filter((call) => call.argv[0] === "create")).toHaveLength(1)
    },
    30_000,
  )

  it("confirms the recovery daemon before lock, full inspect, or target Docker calls", async () => {
    const run = await attachedStart(
      "v4-attempt",
      { runAfterStartMs: 30_000 },
      { workload: 1_000, cli: ROOMY.cli },
    )
    injected.write = { artifact: "22-run-observed.json", error: ioFailure("write") }
    expect(await run.execute()).toMatchObject({ kind: "unavailable", code: "STORAGE_FAILED" })
    injected.write = null
    await rewriteOwner(run.journalPath, { pid: UNALLOCATABLE_PID })
    await writeFile(join(run.journalPath, "22-run-observed.json"), "not json\n", { mode: 0o600 })
    await run.fake.configure({ daemonEngineId: "retargeted-engine" })
    const entries = await readdir(run.journalPath)
    const callsBefore = (await run.fake.calls()).length
    expect(await run.recover()).toEqual({
      kind: "unavailable",
      code: "DOCKER_UNAVAILABLE",
      retryable: true,
    })
    expect(await readdir(run.journalPath)).toEqual(entries)
    const calls = (await run.fake.calls()).slice(callsBefore)
    expect(calls.every((call) => call.argv[0] === "info")).toBe(true)
    expect(entries.some((entry) => entry.startsWith("recovery-"))).toBe(false)
  }, 30_000)

  it("persists the v1 create intent without an outcome or container checkpoint after engine retarget", async () => {
    const run = await attachedStart("v1", { retargetEngineOnCommand: "create" }, ROOMY)
    expect(await run.execute()).toEqual({
      kind: "unavailable",
      code: "DOCKER_UNAVAILABLE",
      retryable: true,
      detail: DOCKER_CREATE_UNRESOLVED_DETAIL,
    })
    const entries = await readdir(run.journalPath)
    expect(entries).toEqual([
      "00-reserved.json",
      "01-owner-pid-namespace.json",
      "05-container-create-intent-00000001.json",
    ])
    expect(entries).not.toContain("06-container-create-outcome.json")
    expect(entries).not.toContain("10-container-created.json")
    expect(await run.journal()).toMatchObject({
      daemonBinding: { context_name: "default", engine_id: "fake-engine" },
      container: null,
      terminalObserved: null,
      receipt: null,
      cleanup: "pending",
    })
  })

  it("replays a completed v2 before abort, credentials or Docker availability", async () => {
    const run = await attachedStart("v2", {}, ROOMY)
    const completed = await run.execute()
    expect(completed).toMatchObject({ kind: "observed", cleanup: "removed" })
    if (completed.kind !== "observed") return
    const controller = new AbortController()
    controller.abort()
    const credentials = vi.fn(() => {
      throw new Error("must not resolve on replay")
    })
    expect(
      await run.executor.execute(run.request as DockerProcessRequestV2, {
        signal: controller.signal,
        privateEnvironment: credentials,
      }),
    ).toEqual({
      kind: "recorded",
      receipt: completed.receipt,
      output_available: false,
      cleanup: "removed",
    })
    expect(credentials).not.toHaveBeenCalled()
    expect(
      await createLocalDockerExecutor({
        projectRoot: run.projectRoot,
        dockerExecutable: join(run.projectRoot, "missing-docker"),
      }).execute(run.request as DockerProcessRequestV2, { privateEnvironment: credentials }),
    ).toMatchObject({ kind: "recorded", receipt: completed.receipt, cleanup: "removed" })
    expect(credentials).not.toHaveBeenCalled()
  }, 30_000)

  it("refuses a fresh v2 with missing Docker before resolving credentials", async () => {
    const run = await attachedStart("v2", {}, ROOMY)
    const credentials = vi.fn(() => {
      throw new Error("must not resolve without Docker")
    })
    expect(
      await createLocalDockerExecutor({
        projectRoot: run.projectRoot,
        dockerExecutable: join(run.projectRoot, "missing-docker"),
      }).execute(run.request as DockerProcessRequestV2, { privateEnvironment: credentials }),
    ).toEqual({ kind: "unavailable", code: "DOCKER_UNAVAILABLE", retryable: true })
    expect(credentials).not.toHaveBeenCalled()
    expect(existsSync(join(run.projectRoot, ".goppi", "docker-attempts"))).toBe(false)
  })

  it.each(["v1", "v3", "v4"] as const)(
    "replays a completed %s attempt before an aborted signal",
    async (version) => {
      const run = await attachedStart(version, {}, ROOMY)
      const completed = await run.execute()
      expect(completed).toMatchObject({ kind: "observed", cleanup: "removed" })
      const controller = new AbortController()
      controller.abort()
      expect(await run.execute({ signal: controller.signal })).toMatchObject({
        kind: "recorded",
        cleanup: "removed",
      })
    },
    30_000,
  )

  it.each(["v3", "v4"] as const)(
    "keeps a fresh pre-aborted %s attempt out of the Docker namespace",
    async (version) => {
      const run = await attachedStart(version, {}, ROOMY)
      const controller = new AbortController()
      controller.abort()
      expect(await run.execute({ signal: controller.signal })).toEqual({
        kind: "unavailable",
        code: "ABORTED",
        retryable: false,
      })
      expect(existsSync(join(run.projectRoot, ".goppi", "docker-attempts"))).toBe(false)
    },
  )

  it.each(VERSIONS)(
    "counts the workload from Docker's start event, so a slow start completes (%s)",
    async (version) => {
      // The start takes longer than the workload limit, and the start wait leaves it 4 s.
      const run = await attachedStart(
        version,
        { startDelayMs: 4_000 },
        { workload: 3_000, cli: 8_000 },
      )
      const result = await run.execute()
      expect(result).toMatchObject({
        kind: "observed",
        process: { kind: "completed", exitCode: 0 },
        receipt: { termination_reason: "completed", exit_code: 0, output_available: true },
        cleanup: "removed",
      })
      if (version === "v4") expect(result).toMatchObject({ input_check: "matches_request" })
      expect((await run.journal())?.receipt?.observed_started_at).toEqual(expect.any(String))
      // No Docker call while it runs: the start, then the end's look and the removal.
      expect(sequence(await run.fake.calls())).toBe(
        `start inspect${cleanupLook(version)} rm inspect`,
      )
    },
    30_000,
  )

  it.each(["v1", "v3"] as const)(
    "records an OOM kill Docker reports only after the die event as oom (%s)",
    async (version) => {
      // The report comes after the end's look; one seen only after the removal would be lost.
      const run = await attachedStart(
        version,
        { oomKill: { reportAfterDieMs: LATE_OOM_REPORT_WAIT_MS / 2 } },
        ROOMY,
      )
      expect(await run.execute()).toMatchObject({
        kind: "observed",
        process: { kind: "completed", exitCode: 137 },
        receipt: { termination_reason: "oom", exit_code: 137, oom_killed: true },
        cleanup: "removed",
      })
    },
    30_000,
  )

  it("records an OOM kill Docker reports only by its oom event as oom (Docker 23 and earlier)", async () => {
    const run = await attachedStart(
      "v1",
      { oomKill: { reportAfterDieMs: LATE_OOM_REPORT_WAIT_MS / 4, eventOnly: true } },
      ROOMY,
    )
    expect(await run.execute()).toMatchObject({
      kind: "observed",
      receipt: { termination_reason: "oom", exit_code: 137, oom_killed: true },
      cleanup: "removed",
    })
    // The event ended the wait: no second look before the removal.
    expect(sequence(await run.fake.calls())).toBe("start inspect rm inspect")
  }, 30_000)

  it.each(["v1", "v3"] as const)(
    "records a kill Docker never reports as an OOM kill as killed_cause_unknown (%s)",
    async (version) => {
      const run = await attachedStart(version, { oomKill: { reportAfterDieMs: null } }, ROOMY)
      const started = Date.now()
      expect(await run.execute()).toMatchObject({
        kind: "observed",
        process: { kind: "completed", exitCode: 137 },
        receipt: {
          termination_reason: "killed_cause_unknown",
          exit_code: 137,
          oom_killed: false,
          output_available: true,
        },
        cleanup: "removed",
      })
      expect(Date.now() - started).toBeGreaterThanOrEqual(LATE_OOM_REPORT_WAIT_MS)
      expect((await run.journal())?.receipt?.termination_reason).toBe("killed_cause_unknown")
      // The end's look, the second look after the wait, and only then the removal.
      expect(sequence(await run.fake.calls())).toBe(
        `start inspect inspect${cleanupLook(version)} rm inspect`,
      )
    },
    30_000,
  )

  it.each(["v1", "v3", "v4"] as const)(
    "bounds its start watcher by the Docker calls made around the start (%s)",
    async (version) => {
      const run = await attachedStart(version, {}, ROOMY)
      expect(await run.execute()).toMatchObject({
        kind: "observed",
        receipt: { termination_reason: "completed" },
      })
      // Before the start: one look at the created container, the v3/v4 mount inspection, and the
      // watcher.
      const calls = await run.fake.calls()
      expect(beforeStart(calls)).toMatch(
        version === "v1" ? / create inspect events$/ : / create inspect inspect events$/,
      )
      // `--until` covers the start wait, the workload limit and the CLI limit of every Docker call
      // around them: those made before the start, the handshake, the end's, the last wait and the
      // look for a late OOM report, and that look's wait.
      const watcher = calls.find((call) => call.argv[0] === "events")?.argv ?? []
      const before = calls
        .slice(calls.findIndex((call) => call.argv[0] === "create") + 1)
        .findIndex((call) => call.argv[0] === "events")
      expect(
        Date.parse(watcher[watcher.indexOf("--until") + 1] ?? "") -
          Date.parse(watcher[watcher.indexOf("--since") + 1] ?? ""),
      ).toBe(
        Math.max(ROOMY.cli, ROOMY.workload) +
          ROOMY.workload +
          (before + 1 + END_ATTEMPT_DOCKER_CALLS + 1 + 1) *
            DOCKER_DAEMON_SESSION_CALL_FACTOR *
            ROOMY.cli +
          LATE_OOM_REPORT_WAIT_MS,
      )
    },
    30_000,
  )

  it.each(VERSIONS)(
    "times a workload out only after Docker's start event (%s)",
    async (version) => {
      const run = await attachedStart(
        version,
        { startDelayMs: 300, runAfterStartMs: 30_000 },
        { workload: 1_000, cli: ROOMY.cli },
      )
      const result = await run.execute()
      expect(result).toMatchObject({
        kind: "observed",
        process: { kind: "timeout" },
        receipt: { termination_reason: "timeout", exit_code: 137 },
        cleanup: "removed",
      })
      const receipt = (await run.journal())?.receipt
      const started = Date.parse(receipt?.observed_started_at ?? "")
      const finished = Date.parse(receipt?.observed_finished_at ?? "")
      expect(finished - started).toBeGreaterThanOrEqual(1_000)
      expect(receipt?.duration_ms).toBeGreaterThanOrEqual(1_000)
      // The deadline's kill, then the look that sees the stop.
      expect(sequence(await run.fake.calls())).toBe(
        `start kill inspect${cleanupLook(version)} rm inspect`,
      )
    },
    30_000,
  )

  it.each(VERSIONS)(
    "waits for a start as long as the workload deadline when that is the longer one (%s)",
    async (version) => {
      // A 4.5 s start outlasts the 3 s CLI deadline but not the 10 s workload deadline, which
      // absorbed it when the workload was timed from the start call.
      const run = await attachedStart(
        version,
        { startDelayMs: 4_500 },
        { workload: 10_000, cli: 3_000 },
      )
      expect(await run.execute()).toMatchObject({
        kind: "observed",
        process: { kind: "completed", exitCode: 0 },
        receipt: { termination_reason: "completed", exit_code: 0 },
        cleanup: "removed",
      })
      expect((await run.journal())?.receipt?.observed_started_at).toEqual(expect.any(String))
    },
    30_000,
  )

  it.each(VERSIONS)(
    "records a start Docker never reports within its start deadline as a start failure (%s)",
    async (version) => {
      // The start deadline is the longer of the 3 s CLI and 4 s workload deadlines; 10 s exceeds it.
      const run = await attachedStart(
        version,
        { startDelayMs: 10_000 },
        { workload: 4_000, cli: 3_000 },
      )
      const result = await run.execute()
      expect(result).toMatchObject({
        kind: "observed",
        process: { kind: "spawn_error", code: "CONTAINER_START_FAILED" },
        receipt: {
          termination_reason: "start_failed",
          exit_code: null,
          observed_started_at: null,
          duration_ms: null,
          output_available: false,
          stdout_digest: null,
          stderr_digest: null,
        },
        cleanup: "removed",
      })
      const journal = await run.journal()
      expect(journal?.cleanup).toBe("removed")
      if (version === "v4") {
        expect(result).toMatchObject({ input_check: "unavailable" })
        expect(journal?.calibrationInputCheck?.status).toBe("input_unverified")
      }
      const calls = await run.fake.calls()
      // The never-started container is removed before its start failure is journaled, so a start
      // Docker processes late can no longer run it; cleanup then finds it gone.
      expect(sequence(calls)).toMatch(/^start kill inspect rm inspect (rm|inspect)$/)
      const removal = calls.find((call) => call.argv[1] === "rm")
      expect(removal?.journal).toContain("20-start-intended.json")
      expect(removal?.journal).not.toContain("30-terminal-observed.json")
      expect(calls.at(-1)?.journal).toContain("40-receipt-persisted.json")
    },
    30_000,
  )

  it.each(VERSIONS)(
    "confirms the stop of a start Docker processes after the start wait and records that start (%s)",
    async (version) => {
      // The kill finds the container not yet running, and Docker then processes the start it was
      // already sent: the inspection after the kill sees it running. The workload never had its
      // limit, so the run is a transport failure, not a timeout.
      const run = await attachedStart(
        version,
        { startDelayMs: 10_000, lateStartOn: "kill" },
        { workload: 4_000, cli: 3_000 },
      )
      expect(await run.execute()).toMatchObject({
        kind: "observed",
        process: { kind: "spawn_error", code: "DOCKER_TRANSPORT_FAILED" },
        receipt: {
          termination_reason: "transport_failed",
          exit_code: 137,
          observed_started_at: expect.any(String),
          output_available: false,
        },
        cleanup: "removed",
      })
      const calls = await run.fake.calls()
      expect(sequence(calls)).toBe(
        `start kill inspect kill inspect${cleanupLook(version)} rm inspect`,
      )
      // Both kills precede the terminal record.
      expect(
        calls
          .filter((call) => call.argv[1] === "kill")
          .every((call) => !call.journal.includes("30-terminal-observed.json")),
      ).toBe(true)
      expect((await run.fake.state()).containers).toEqual({})
    },
    30_000,
  )

  it.each(VERSIONS)(
    "concludes nothing while a never-started container cannot be removed, and recovery ends it (%s)",
    async (version) => {
      const run = await attachedStart(
        version,
        { startDelayMs: 10_000, failRemove: ["workload"] },
        { workload: 4_000, cli: 3_000 },
      )
      expect(await run.execute()).toEqual({
        kind: "unavailable",
        code: "DOCKER_UNAVAILABLE",
        retryable: true,
        detail: "WORKLOAD_END_UNCONFIRMED",
      })
      const pending = await run.journal()
      expect(pending?.startIntended).toBe(true)
      expect(pending?.terminalObserved).toBeNull()
      expect(pending?.receipt).toBeNull()
      // Once its owner is gone, recovery removes it before its receipt.
      await rewriteOwner(run.journalPath, { pid: UNALLOCATABLE_PID })
      await run.fake.configure({ failRemove: [] })
      const before = (await run.fake.calls()).length
      // A v4 run recovered without its terminal state gets no input check (an existing rule).
      expect(await run.recover()).toMatchObject(
        version === "v1"
          ? { kind: "recovered", cleanup: "removed" }
          : { kind: "unavailable", code: "INPUT_CHECK_INCOMPLETE" },
      )
      expect((await run.journal())?.receipt).toMatchObject({
        termination_reason: "outcome_unknown_after_start",
        observed_started_at: null,
      })
      const removal = (await run.fake.calls()).slice(before).find((call) => call.argv[1] === "rm")
      expect(removal?.journal).not.toContain("30-terminal-observed.json")
      expect((await run.fake.state()).containers).toEqual({})
    },
    30_000,
  )

  it.each(VERSIONS)(
    "records a start Docker processes while its never-started container is removed (%s)",
    async (version) => {
      // Docker processes the start late, as the removal of the never-started container fails.
      const run = await attachedStart(
        version,
        { startDelayMs: 10_000, lateStartOn: "remove", removeFailures: 1 },
        { workload: 4_000, cli: 3_000 },
      )
      expect(await run.execute()).toMatchObject({
        kind: "observed",
        process: { kind: "spawn_error", code: "DOCKER_TRANSPORT_FAILED" },
        receipt: {
          termination_reason: "transport_failed",
          exit_code: 137,
          observed_started_at: expect.any(String),
          output_available: false,
        },
        cleanup: "removed",
      })
      expect((await run.journal())?.cleanup).toBe("removed")
      expect((await run.fake.state()).containers).toEqual({})
      const calls = await run.fake.calls()
      const end = calls.slice(calls.findIndex((call) => call.argv[1] === "rm"))
      // The look after the failed removal sees the start, so the container is killed and its stop
      // observed before the terminal record; only then is it removed.
      expect(end.map((call) => call.argv[1])).toEqual(
        version === "v1"
          ? ["rm", "inspect", "kill", "inspect", "rm", "inspect"]
          : ["rm", "inspect", "kill", "inspect", "inspect", "rm", "inspect"],
      )
      expect(end[2]?.journal).not.toContain("30-terminal-observed.json")
    },
    30_000,
  )

  it.each(VERSIONS)(
    "reports a caller abort while waiting for the start as aborted (%s)",
    async (version) => {
      const run = await attachedStart(version, { startDelayMs: 10_000 }, ROOMY)
      const controller = new AbortController()
      const execution = run.execute({ signal: controller.signal })
      await until(async () => (await run.fake.calls()).some((call) => call.argv[0] === "start"))
      controller.abort()
      expect(await execution).toMatchObject({
        kind: "observed",
        process: { kind: "aborted" },
        receipt: { termination_reason: "aborted", exit_code: null, observed_started_at: null },
        cleanup: "removed",
      })
      expect(sequence(await run.fake.calls())).toMatch(
        /^start kill inspect rm inspect (rm|inspect)$/,
      )
    },
    30_000,
  )

  it.each(VERSIONS)(
    "reports a caller abort after the start as aborted (%s)",
    async (version) => {
      const run = await attachedStart(
        version,
        { startDelayMs: 100, runAfterStartMs: 30_000 },
        { workload: 10_000, cli: ROOMY.cli },
      )
      const controller = new AbortController()
      const execution = run.execute({ signal: controller.signal })
      await until(async () =>
        Object.values((await run.fake.state()).containers).some((container) => container.running),
      )
      controller.abort()
      expect(await execution).toMatchObject({
        kind: "observed",
        process: { kind: "aborted" },
        receipt: { termination_reason: "aborted", exit_code: 137 },
        cleanup: "removed",
      })
      expect((await run.journal())?.receipt?.observed_started_at).toEqual(expect.any(String))
    },
    30_000,
  )

  it("writes no v4 terminal record when the engine changes during output publication", async () => {
    const run = await attachedStart("v4", {}, ROOMY)
    injected.write = {
      artifact: "25-calibration-output.json",
      after: () => run.fake.configure({ daemonEngineId: "retargeted-engine" }),
    }
    expect(await run.execute()).toEqual({
      kind: "unavailable",
      code: "DOCKER_UNAVAILABLE",
      retryable: true,
    })
    const entries = await readdir(run.journalPath)
    expect(entries).toContain("25-calibration-output.json")
    expect(entries).not.toEqual(
      expect.arrayContaining([
        "30-terminal-observed.json",
        "40-receipt-persisted.json",
        "50-container-cleaned.json",
        "receipt.json",
      ]),
    )
  })

  it("retries an input check it cannot read the output for yet, and records it once it can", async () => {
    const run = await attachedStart("v4", {}, ROOMY)
    expect(await run.execute()).toMatchObject({ kind: "observed", input_check: "matches_request" })
    // The owner died after its receipt and cleanup, before `60`.
    await rm(join(run.journalPath, "60-calibration-input-checked.json"))
    // Another process's publication beside `25` outlasted the read's bounded scan: a statement about
    // this host, which the caller may run again, never about the stored bytes.
    injected.read = {
      artifact: "25-calibration-output.json",
      error: new ProjectError("PUBLICATION_SCAN_BUDGET_EXHAUSTED", {
        artifact: "25-calibration-output.json",
      }),
    }
    expect(await run.execute()).toEqual({
      kind: "unavailable",
      code: "STORAGE_FAILED",
      retryable: true,
    })
    expect((await run.journal())?.calibrationInputCheck).toBeNull()
    injected.read = null
    expect(await run.execute()).toMatchObject({ kind: "recorded", cleanup: "removed" })
    expect((await run.journal())?.calibrationInputCheck?.status).toBe("matches_request")
  }, 30_000)

  it("answers a failed write of its input check as retryable when its cause may clear", async () => {
    const run = await attachedStart("v4", {}, ROOMY)
    expect(await run.execute()).toMatchObject({ kind: "observed", input_check: "matches_request" })
    await rm(join(run.journalPath, "60-calibration-input-checked.json"))
    // The immutable writer wraps the I/O failure it met.
    injected.write = {
      artifact: "60-calibration-input-checked.json",
      error: new ProjectError(
        "ATOMIC_WRITE_FAILED",
        { artifact: "60-calibration-input-checked.json" },
        { cause: ioFailure("write") },
      ),
    }
    expect(await run.execute()).toEqual({
      kind: "unavailable",
      code: "STORAGE_FAILED",
      retryable: true,
    })
    expect((await run.journal())?.calibrationInputCheck).toBeNull()
    injected.write = null
    expect(await run.execute()).toMatchObject({ kind: "recorded", cleanup: "removed" })
    expect((await run.journal())?.calibrationInputCheck?.status).toBe("matches_request")
  }, 30_000)

  it("concludes nothing from an answer that may change, so the next call answers from the journal", async () => {
    const run = await attachedStart("v4", { startDelayMs: 10_000 }, { workload: 1_000, cli: 3_000 })
    // The first owner records its input check, then one read of its journal fails as I/O may.
    injected.write = {
      artifact: "60-calibration-input-checked.json",
      after: () => {
        injected.read = { artifact: "00-reserved.json", error: ioFailure("read"), once: true }
      },
    }
    if (run.request.schema !== "goppi.docker_process_request.v4") throw new Error("V4_EXPECTED")
    const input = { executor: run.executor, projectRoot: run.projectRoot, request: run.request }
    const first = await runTaskWorldAcceptanceTest(input)
    expect(first.execution).toEqual({
      kind: "unavailable",
      code: "STORAGE_FAILED",
      retryable: true,
    })
    expect((await run.journal())?.calibrationInputCheck?.status).toBe("input_unverified")
    // Judged now, the run would be named by that passing failure; it is judged on the next call.
    expect(first.concluded).toBeNull()
    injected.write = null
    const next = await runTaskWorldAcceptanceTest(input)
    expect(next.execution).toMatchObject({
      kind: "recorded",
      receipt: { termination_reason: "start_failed" },
    })
    expect(next.concluded).not.toBeNull()
  }, 30_000)

  it("resumes a start failure's input check without reading output its receipt does not vouch for", async () => {
    const run = await attachedStart("v4", { startDelayMs: 10_000 }, { workload: 1_000, cli: 3_000 })
    expect(await run.execute()).toMatchObject({
      kind: "observed",
      receipt: { termination_reason: "start_failed", output_available: false },
    })
    // The owner died after its receipt and cleanup, before `60`; `25` holds the CLI's streams.
    const attempt = join(run.projectRoot, ".goppi/docker-attempts", run.attemptId)
    await rm(join(attempt, "60-calibration-input-checked.json"))
    // The resumed check records the input unverified, as its owner did, and the run stands on its
    // receipt for the verdict rules to read, as it did for its owner.
    for (let call = 0; call < 2; call += 1)
      expect(await run.execute()).toMatchObject({
        kind: "recorded",
        receipt: { termination_reason: "start_failed" },
        cleanup: "removed",
      })
    expect((await run.journal())?.calibrationInputCheck?.status).toBe("input_unverified")
    // The resume reads the journal only: Docker still saw one start.
    expect(sequence(await run.fake.calls())).toBe("start kill inspect rm inspect inspect")
  }, 30_000)

  it("concludes a run recovered between its output and its terminal state without an input check", async () => {
    const run = await attachedStart("v4", {}, ROOMY)
    expect(await run.execute()).toMatchObject({ kind: "observed", input_check: "matches_request" })
    // The owner died after `25` and before `30`: its container is gone and its PID is not alive.
    const attempt = join(run.projectRoot, ".goppi/docker-attempts", run.attemptId)
    for (const entry of [
      "30-terminal-observed.json",
      "receipt.json",
      "40-receipt-persisted.json",
      "50-container-cleaned.json",
      "60-calibration-input-checked.json",
    ])
      await rm(join(attempt, entry))
    await rewriteOwner(run.journalPath, { pid: 2_147_483_647 })
    // Its input can never be checked, so the run is concluded unverified rather than retried.
    const incomplete = { kind: "unavailable", code: "INPUT_CHECK_INCOMPLETE", retryable: false }
    expect(await run.recover()).toEqual(incomplete)
    expect((await run.journal())?.receipt).toMatchObject({
      termination_reason: "outcome_unknown_after_start",
      output_available: false,
    })
    // `25` keeps the owner's streams, which the recovered receipt does not vouch for.
    expect(await run.execute()).toEqual(incomplete)
    expect((await run.journal())?.calibrationInputCheck).toBeNull()
  }, 30_000)

  it("records an attach that ends before Docker starts the container as a start failure", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-attached-start-"))
    roots.add(root)
    const fake = await createFakeDockerPi(root, IMAGES, { journal: join(root, "journal") })
    const containerId = execFileSync(
      fake.executable,
      ["create", "--name", "goppi-never-started", IMAGE],
      { encoding: "utf8" },
    ).trim()
    const terminal = await observeAttachedStart(
      fake.executable,
      containerId,
      {
        kind: "completed",
        exitCode: 1,
        stdout: capturedStream(""),
        stderr: capturedStream("Error response from daemon\n"),
      },
      1_000,
    )
    expect(terminal).toMatchObject({
      reason: "start_failed",
      process: { kind: "spawn_error", code: "CONTAINER_START_FAILED" },
      output: null,
    })
  })

  it("records a timeout without a container state when only Docker's removal confirms the end", async () => {
    const run = await attachedStart(
      "v1",
      { runAfterStartMs: 30_000, failInspectsAfterStart: true },
      { workload: 1_000, cli: ROOMY.cli },
    )
    expect(await run.execute()).toMatchObject({
      kind: "observed",
      receipt: {
        termination_reason: "timeout",
        exit_code: null,
        observed_started_at: null,
        duration_ms: null,
      },
      cleanup: "removed",
    })
    // Every inspection after the start fails, so the confirmed removal alone ends the container.
    const calls = await run.fake.calls()
    expect(sequence(calls)).toBe("start kill inspect rm inspect inspect rm rm")
    const removal = calls.find((call) => call.argv[1] === "rm")
    expect(removal?.journal).not.toContain("30-terminal-observed.json")
  }, 30_000)

  it("records no exit for a running container whose kill fails once Docker confirms its removal", async () => {
    const run = await attachedStart(
      "v1",
      { runAfterStartMs: 30_000, failKill: ["workload"] },
      { workload: 1_000, cli: ROOMY.cli },
    )
    // The last look still showed it running: Docker reported no exit before removing it.
    expect(await run.execute()).toMatchObject({
      kind: "observed",
      receipt: {
        termination_reason: "timeout",
        exit_code: null,
        observed_started_at: expect.any(String),
      },
      cleanup: "removed",
    })
    expect(sequence(await run.fake.calls())).toBe("start kill inspect kill inspect rm inspect rm")
  }, 30_000)

  it("stops a container whose end it cannot confirm without concluding it, and recovery ends it", async () => {
    // Two kills fail and every removal fails, so the end is never observed; the last kill works.
    const run = await attachedStart(
      "v1",
      { runAfterStartMs: 30_000, killFailures: 2, failRemove: ["workload"] },
      { workload: 1_000, cli: ROOMY.cli },
    )
    expect(await run.execute()).toEqual({
      kind: "unavailable",
      code: "DOCKER_UNAVAILABLE",
      retryable: true,
      detail: "WORKLOAD_END_UNCONFIRMED",
    })
    const end = sequence(await run.fake.calls())
    expect(end).toBe("start kill inspect kill inspect rm inspect kill")
    // The end owner's most Docker calls, which bound the start watcher's life.
    expect(end.split(" ").length - 1).toBeLessThanOrEqual(END_ATTEMPT_DOCKER_CALLS)
    const containers = Object.values((await run.fake.state()).containers)
    expect(containers).toHaveLength(1)
    expect(containers[0]?.running).toBe(false)
    const pending = await run.journal()
    expect(pending?.startIntended).toBe(true)
    expect(pending?.terminalObserved).toBeNull()
    await rewriteOwner(run.journalPath, { pid: UNALLOCATABLE_PID })
    await run.fake.configure({ failRemove: [] })
    expect(await run.recover()).toMatchObject({
      kind: "recovered",
      receipt: { termination_reason: "outcome_unknown_after_start", exit_code: 137 },
      cleanup: "removed",
    })
    expect((await run.fake.state()).containers).toEqual({})
  }, 30_000)

  it("leaves a run whose journal write fails stopped, not removed, for recovery to conclude", async () => {
    // The journal turns read-only once the workload starts, so the terminal record cannot be written.
    const run = await attachedStart(
      "v1",
      { runAfterStartMs: 30_000, lockJournalOnStart: true },
      { workload: 1_000, cli: ROOMY.cli },
    )
    expect(await run.execute()).toEqual({
      kind: "unavailable",
      code: "STORAGE_FAILED",
      retryable: true,
    })
    // Nothing was concluded, so its container stays as evidence; only its spending stopped.
    const containers = Object.values((await run.fake.state()).containers)
    expect(containers).toHaveLength(1)
    expect(containers[0]?.running).toBe(false)
    await chmod(run.journalPath, 0o700)
    await rewriteOwner(run.journalPath, { pid: UNALLOCATABLE_PID })
    expect(await run.recover()).toMatchObject({
      kind: "recovered",
      receipt: { termination_reason: "outcome_unknown_after_start", exit_code: 137 },
      cleanup: "removed",
    })
    expect((await run.fake.state()).containers).toEqual({})
  }, 30_000)

  it("classifies a container it killed running after a completed attach as a transport failure", async () => {
    const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-attached-start-"))
    roots.add(root)
    // The first look finds it never started; the failed removal starts it, as a late start would.
    const fake = await createFakeDockerPi(root, IMAGES, {
      journal: join(root, "journal"),
      lateStartOn: "remove",
      removeFailures: 1,
    })
    const id = execFileSync(
      fake.executable,
      ["create", "--name", `goppi-${randomBytes(8).toString("hex")}`, "--interactive", IMAGE],
      { encoding: "utf8" },
    ).trim()
    const completed = {
      kind: "completed",
      exitCode: 1,
      stdout: capturedStream(""),
      stderr: capturedStream(""),
    } as const
    expect(await observeAttachedStart(fake.executable, id, completed, 2_000)).toMatchObject({
      kind: "ended",
      reason: "transport_failed",
      output: null,
    })
    expect(
      (await fake.calls()).map((call) =>
        call.argv[0] === "container" ? call.argv[1] : call.argv[0],
      ),
    ).toEqual(["create", "inspect", "rm", "inspect", "kill", "inspect"])
  }, 30_000)
})

describeFake("v1-v4 start event watcher (fake Docker CLI)", () => {
  it.each(VERSIONS)(
    "records a start Docker processes between the last look and the removal as started (%s)",
    async (version) => {
      // The start wait ends, the look finds the container never started, and Docker then processes
      // the start it was sent just before the removal kills it: its start event says it ran.
      const run = await attachedStart(
        version,
        { startDelayMs: 10_000, lateStartOn: "remove" },
        { workload: 4_000, cli: 3_000 },
      )
      expect(await run.execute()).toMatchObject({
        kind: "observed",
        process: { kind: "spawn_error", code: "DOCKER_TRANSPORT_FAILED" },
        receipt: {
          termination_reason: "transport_failed",
          exit_code: null,
          observed_started_at: null,
          output_available: false,
        },
        cleanup: "removed",
      })
      expect(sequence(await run.fake.calls())).toMatch(
        /^start kill inspect rm inspect (rm|inspect)$/,
      )
      expect((await run.fake.state()).containers).toEqual({})
      // A start that may have run is no start failure, so no cause says the container never started.
      expect(existsSync(join(run.journalPath, "27-unstarted-cause.json"))).toBe(false)
    },
    30_000,
  )

  it.each(VERSIONS)(
    "stops the run at once when its watcher ends before the start event (%s)",
    async (version) => {
      // The watcher fails once the start is sent, before Docker starts the container. Without it
      // the run would wait the 60 s start wait, past this test's limit; it is stopped at once.
      // With the watcher gone nothing proves Docker never started it, so it is no start failure.
      const run = await attachedStart(
        version,
        { eventsFailAt: "attach", startDelayMs: 120_000 },
        { workload: 60_000, cli: ROOMY.cli },
      )
      expect(await run.execute()).toMatchObject({
        kind: "observed",
        receipt: {
          termination_reason: "transport_failed",
          exit_code: null,
          observed_started_at: null,
          output_available: false,
        },
        cleanup: "removed",
      })
      expect(sequence(await run.fake.calls())).toMatch(
        /^start kill inspect rm inspect (rm|inspect)$/,
      )
      expect((await run.fake.state()).containers).toEqual({})
      // A start that may have run is no start failure, so no cause says the container never started.
      expect(existsSync(join(run.journalPath, "27-unstarted-cause.json"))).toBe(false)
    },
    30_000,
  )

  it("journals a watcher that ends after the start intent, before the start, as its own step", async () => {
    // The watcher replays the create event, then its `docker events` call ends once the start
    // intent is journaled and before the start is sent, so no start goes to Docker.
    const run = await attachedStart("v1", {}, { workload: 1_000, cli: 2_000 })
    injected.write = {
      artifact: "20-start-intended.json",
      after: async () => {
        const watcher = (await run.fake.calls()).find((call) => call.argv[0] === "events")
        if (watcher === undefined) throw new Error("no watcher")
        process.kill(watcher.pid, "SIGKILL")
        await new Promise((resolveWait) => setTimeout(resolveWait, 300))
      },
    }
    expect(await run.execute()).toMatchObject({
      kind: "observed",
      receipt: { termination_reason: "start_failed", observed_started_at: null },
      cleanup: "removed",
    })
    expect((await run.fake.calls()).some((call) => call.argv[0] === "start")).toBe(false)
    expect((await run.journal())?.startIntended).toBe(true)
    expect(
      JSON.parse(await readFile(join(run.journalPath, "27-unstarted-cause.json"), "utf8")),
    ).toMatchObject({
      schema: "goppi.docker_unstarted_cause.v1",
      step: "event_watch",
      reason: "watcher_reported_first",
      event: "ended",
      cli_end: expect.any(String),
      code: null,
    })
  }, 30_000)

  it("journals the watcher's failure as its step and codes, never Docker's own text", async () => {
    // Docker's stderr can name local paths or credentials; the journal keeps only the step, the
    // reason and the CLI's end, so a failing check that prints it shows none of that text.
    const canary = ["/srv/fixture-owner/.docker/config.json", "ghp_FAKE0123456789TOKEN"]
    const run = await attachedStart(
      "v1",
      {
        eventsFailAt: "subscribe",
        eventsFailStderr: `Error response from daemon: open ${canary.join(" token=")}\n`,
      },
      { workload: 1_000, cli: 2_000 },
    )
    const result = await run.execute()
    expect(result).toMatchObject({
      kind: "observed",
      receipt: { termination_reason: "start_failed", observed_started_at: null },
    })
    expect(
      JSON.parse(await readFile(join(run.journalPath, "27-unstarted-cause.json"), "utf8")),
    ).toEqual({
      schema: "goppi.docker_unstarted_cause.v1",
      step: "event_watch",
      reason: "watcher_ended_before_create",
      event: null,
      cli_end: "completed",
      exit_code: 1,
      code: null,
    })
    if (result.kind !== "observed") return
    const written = [JSON.stringify({ process: result.process, receipt: result.receipt })]
    for (const entry of await readdir(run.journalPath, { withFileTypes: true }))
      if (entry.isFile()) written.push(await readFile(join(run.journalPath, entry.name), "utf8"))
    for (const text of written) for (const secret of canary) expect(text).not.toContain(secret)
  }, 30_000)

  it.each([
    ["the cause", ["27-unstarted-cause.json"], true],
    [
      "the cause and its mark",
      ["27-unstarted-cause.json", "28-unstarted-cause-unrecorded.json"],
      false,
    ],
  ] as const)(
    "journals the observed end when writing %s fails",
    async (_case, artifacts, marked) => {
      // The cause only explains the attempt: failing to journal it neither loses the observed end
      // nor changes its verdict, and the failure is marked apart from the receipt when it can be.
      const run = await attachedStart(
        "v1",
        { eventsOmitCreate: true },
        { workload: 1_000, cli: 2_000 },
      )
      injected.write = { artifact: artifacts, error: ioFailure("write") }
      const result = await run.execute()
      expect(result).toMatchObject({
        kind: "observed",
        process: { kind: "spawn_error", code: "CONTAINER_START_FAILED" },
        receipt: { termination_reason: "start_failed", exit_code: null, observed_started_at: null },
        cleanup: "removed",
      })
      if (result.kind !== "observed") return
      expect((await run.journal())?.receipt).toEqual(result.receipt)
      const journal = await readdir(run.journalPath)
      expect(journal).toEqual(
        expect.arrayContaining(["30-terminal-observed.json", "40-receipt-persisted.json"]),
      )
      expect(journal).not.toContain("27-unstarted-cause.json")
      const mark = join(run.journalPath, "28-unstarted-cause-unrecorded.json")
      if (marked)
        expect(JSON.parse(await readFile(mark, "utf8"))).toEqual({
          schema: "goppi.docker_unstarted_cause_unrecorded.v1",
          step: "event_watch",
          reason: "create_event_not_seen",
          code: "EIO",
        })
      else expect(existsSync(mark)).toBe(false)
    },
    30_000,
  )

  it("records a started run whose watcher failed at its start as a transport failure", async () => {
    // The watcher ends as the container starts, without its start event; Docker reports the start.
    const run = await attachedStart(
      "v1",
      { eventsFailAt: "start", runAfterStartMs: 30_000 },
      { workload: 60_000, cli: ROOMY.cli },
    )
    expect(await run.execute()).toMatchObject({
      kind: "observed",
      process: { kind: "spawn_error", code: "DOCKER_TRANSPORT_FAILED" },
      receipt: {
        termination_reason: "transport_failed",
        exit_code: 137,
        observed_started_at: expect.any(String),
      },
      cleanup: "removed",
    })
    expect((await run.fake.state()).containers).toEqual({})
  }, 30_000)

  it.each([
    ...VERSIONS.map((version) => ({ version, config: { eventsOmitCreate: true } })),
    { version: "v1" as const, config: { eventsFailAt: "subscribe" as const } },
  ])(
    "sends no start when its watcher does not replay the create event ($version, $config)",
    async ({ version, config }) => {
      const run = await attachedStart(version, config, { workload: 1_000, cli: 2_000 })
      expect(await run.execute()).toMatchObject({
        kind: "observed",
        process: { kind: "spawn_error", code: "CONTAINER_START_FAILED" },
        receipt: { termination_reason: "start_failed", exit_code: null, output_available: false },
        cleanup: "removed",
      })
      const calls = await run.fake.calls()
      expect(calls.some((call) => call.argv[0] === "start")).toBe(false)
      expect(calls.filter((call) => call.argv[0] === "events")).toHaveLength(1)
      // No start was sent, so none was intended: `20` is journaled only right before a start.
      expect((await run.journal())?.startIntended).toBe(false)
      expect((await run.fake.state()).containers).toEqual({})
      // A v1 journal names the step that withheld the start; v3 and v4 keep their own records.
      const cause = join(run.journalPath, "27-unstarted-cause.json")
      if (version === "v1")
        expect(JSON.parse(await readFile(cause, "utf8"))).toEqual({
          schema: "goppi.docker_unstarted_cause.v1",
          step: "event_watch",
          ...("eventsOmitCreate" in config
            ? { reason: "create_event_not_seen", cli_end: null, exit_code: null }
            : { reason: "watcher_ended_before_create", cli_end: "completed", exit_code: 1 }),
          event: null,
          code: null,
        })
      else expect(existsSync(cause)).toBe(false)
    },
    30_000,
  )

  it.each([
    { version: "v1" as const, code: "CONTAINER_IDENTITY_MISMATCH" },
    { version: "v4" as const, code: "MOUNT_POLICY_MISMATCH" },
    { version: "v4-attempt" as const, code: "MOUNT_POLICY_MISMATCH" },
  ])(
    "retains Docker's start evidence when a created container is already running ($version)",
    async ({ version, code }) => {
      // Docker reports this attempt's container started before Goppi's look. No executor start
      // was issued, but the observed execution still makes its outcome unknown.
      const run = await attachedStart(version, { createStarted: true }, ROOMY)
      expect(await run.execute()).toEqual({ kind: "unavailable", code, retryable: false })
      const calls = await run.fake.calls()
      expect(calls.some((call) => call.argv[0] === "start")).toBe(false)
      expect(calls.some((call) => call.argv[0] === "events")).toBe(false)
      expect((await run.journal())?.startIntended).toBe(false)
      if (version !== "v1") {
        const journal = await run.journal()
        const reserved = JSON.parse(
          await readFile(join(run.journalPath, "00-reserved.json"), "utf8"),
        ) as Record<string, unknown>
        expect(reserved).toMatchObject({
          schema: "goppi.docker_attempt_reservation_bound.v2",
          journal_profile:
            version === "v4-attempt"
              ? "task_world_attempt_run_observation.v2"
              : "task_world_calibration_pre_mount_closure.v1",
        })
        expect(journal?.receipt).toMatchObject({
          termination_reason: "outcome_unknown_after_start",
          observed_started_at: expect.any(String),
          output_available: false,
        })
        if (version === "v4-attempt")
          expect(journal?.runObserved).toMatchObject({
            state: "started",
            basis: "container_state_started",
          })
        else expect(journal?.runObserved).toBeNull()
        expect((await readdir(run.journalPath)).includes("22-run-observed.json")).toBe(
          version === "v4-attempt",
        )
        expect((await run.fake.state()).containers).toEqual({})
        if (version === "v4-attempt") {
          const calls = (await run.fake.calls()).length
          expect(await run.execute()).toMatchObject({
            kind: "recorded",
            receipt: { termination_reason: "outcome_unknown_after_start" },
          })
          expect((await run.fake.calls()).length).toBe(calls)
        }
        return
      }
      expect(Object.values((await run.fake.state()).containers)).toMatchObject([
        { running: false, startedAt: expect.any(String) },
      ])
      await rewriteOwner(run.journalPath, { pid: UNALLOCATABLE_PID })
      expect(await run.recover()).toMatchObject({
        kind: "recovered",
        receipt: {
          termination_reason: "outcome_unknown_after_start",
          observed_started_at: expect.any(String),
          output_available: false,
        },
        cleanup: "removed",
      })
      expect(
        (await run.fake.calls()).some(
          (call) => call.argv[0] === "start" || call.argv[0] === "events",
        ),
      ).toBe(false)
      expect((await run.journal())?.startIntended).toBe(false)
      expect((await run.fake.state()).containers).toEqual({})
    },
    30_000,
  )

  it.each(["v4", "v4-attempt"] as const)(
    "leaves no terminal receipt when ending an externally started container is unconfirmed (%s)",
    async (version) => {
      const run = await attachedStart(
        version,
        { createStarted: true, killFailures: 2, failRemove: ["workload"] },
        ROOMY,
      )
      expect(await run.execute()).toMatchObject({
        kind: "unavailable",
        detail: "WORKLOAD_END_UNCONFIRMED",
      })
      const entries = await readdir(run.journalPath)
      expect(entries).not.toContain("30-terminal-observed.json")
      expect(entries).not.toContain("receipt.json")
      expect(entries).not.toContain("40-receipt-persisted.json")
    },
    30_000,
  )

  it.each(["v4", "v4-attempt"] as const)(
    "leaves no terminal receipt when removing an ended pre-mount container fails (%s)",
    async (version) => {
      const run = await attachedStart(
        version,
        { createStarted: true, failRemove: ["workload"] },
        ROOMY,
      )
      expect(await run.execute()).toMatchObject({ kind: "unavailable", code: "DOCKER_UNAVAILABLE" })
      const entries = await readdir(run.journalPath)
      expect(entries).not.toContain("30-terminal-observed.json")
      expect(entries).not.toContain("receipt.json")
      expect(entries).not.toContain("40-receipt-persisted.json")
    },
    30_000,
  )

  it.each(["v4", "v4-attempt"] as const)(
    "keeps an unstarted pre-mount source refusal before start (%s)",
    async (version) => {
      const run = await attachedStart(version, {}, ROOMY)
      if (run.request.schema !== "goppi.docker_process_request.v4")
        throw new Error("v4 request expected")
      const testPath = run.request.test.canonical_path
      injected.write = {
        artifact: "10-container-created.json",
        after: async () => {
          await chmod(testPath, 0o600)
          await writeFile(testPath, "changed after create")
        },
      }
      expect(await run.execute()).toEqual({
        kind: "unavailable",
        code: "TEST_SOURCE_INVALID",
        retryable: false,
      })
      const journal = await run.journal()
      expect(journal?.receipt).toMatchObject({
        termination_reason: "interrupted_before_start",
        observed_started_at: null,
        output_available: false,
      })
      expect(journal?.startIntended).toBe(false)
      expect((await run.fake.state()).containers).toEqual({})
    },
    30_000,
  )

  it.each(["v4", "v4-attempt"] as const)(
    "keeps a successful create that starts and disappears before its first look unknown (%s)",
    async (version) => {
      const run = await attachedStart(version, {}, ROOMY)
      injected.write = {
        artifact: "10-container-created.json",
        after: async () => {
          const checkpoint = JSON.parse(
            await readFile(join(run.journalPath, "10-container-created.json"), "utf8"),
          ) as { container_id: string }
          execFileSync(run.fake.executable, ["start", checkpoint.container_id])
          execFileSync(run.fake.executable, ["container", "rm", "--force", checkpoint.container_id])
        },
      }
      expect(await run.execute()).toMatchObject({ kind: "unavailable", code: "DOCKER_UNAVAILABLE" })
      const snapshot = await run.journal()
      expect(snapshot?.receipt).toMatchObject({
        termination_reason: "outcome_unknown_after_start",
        output_available: false,
      })
      expect(snapshot?.receipt?.termination_reason).not.toBe("interrupted_before_start")
      expect(snapshot?.runObserved?.state ?? null).toBe(version === "v4-attempt" ? "unknown" : null)
      expect((await run.fake.state()).containers).toEqual({})
    },
    30_000,
  )

  it.each(["v4", "v4-attempt"] as const)(
    "recovers unknown after a pre-mount start was removed before its closure write (%s)",
    async (version) => {
      const run = await attachedStart(version, { createStarted: true }, ROOMY)
      injected.write = {
        artifact: version === "v4-attempt" ? "22-run-observed.json" : "30-terminal-observed.json",
        error: ioFailure("write"),
      }
      expect(await run.execute()).toMatchObject({ kind: "unavailable", code: "STORAGE_FAILED" })
      injected.write = null
      expect((await run.fake.state()).containers).toEqual({})
      expect((await run.journal())?.receipt).toBeNull()
      await rewriteOwner(run.journalPath, { pid: UNALLOCATABLE_PID })
      expect(await run.recover()).toMatchObject({
        kind: "recorded",
        receipt: {
          termination_reason: "outcome_unknown_after_start",
          observed_started_at: null,
          output_available: false,
        },
      })
      expect((await run.journal())?.runObserved?.state ?? null).toBe(
        version === "v4-attempt" ? "unknown" : null,
      )
    },
    30_000,
  )

  it.each(["v4", "v4-attempt"] as const)(
    "ends an externally started historical pre-mount container without publishing a receipt (%s)",
    async (version) => {
      const run = await attachedStart(version, {}, ROOMY)
      injected.write = {
        artifact: "10-container-created.json",
        after: () => Promise.reject(ioFailure("fsync")),
      }
      expect(await run.execute()).toMatchObject({ kind: "unavailable", code: "STORAGE_FAILED" })
      injected.write = null
      await rewriteV4JournalAsHistorical(run.journalPath, version)
      const containerId = (await run.journal())?.container?.container_id
      if (containerId === undefined) throw new Error("historical container missing")
      execFileSync(run.fake.executable, ["start", containerId])
      await rewriteOwner(run.journalPath, { pid: UNALLOCATABLE_PID })
      const reservedPath = join(run.journalPath, "00-reserved.json")
      const historicalBytes = await readFile(reservedPath, "utf8")
      const immutableDigest = async () => {
        const hash = createHash("sha256")
        for (const name of (await readdir(run.journalPath))
          .filter((entry) => !/^recovery-\d{8}-(?:reserved|released)\.json$/u.test(entry))
          .sort()) {
          hash.update(name)
          hash.update(await readFile(join(run.journalPath, name)))
        }
        return hash.digest("hex")
      }
      const before = await immutableDigest()
      expect(await run.recover()).toMatchObject({
        kind: "unavailable",
        code: "MOUNT_POLICY_MISMATCH",
        detail: "PRE_MOUNT_START_PROFILE_UNSUPPORTED",
      })
      expect(await immutableDigest()).toBe(before)
      expect(await readFile(reservedPath, "utf8")).toBe(historicalBytes)
      const journal = await run.journal()
      expect(journal?.terminalObserved).toBeNull()
      expect(journal?.receipt).toBeNull()
      expect((await readdir(run.journalPath)).includes("22-run-observed.json")).toBe(false)
      expect(await readdir(run.journalPath)).not.toContain("recovery-pre-mount-unsupported.json")
      expect((await run.fake.state()).containers).toEqual({})
      if (run.request.schema !== "goppi.docker_process_request.v4")
        throw new Error("v4 request expected")
      const serviceRun = await runTaskWorldAcceptanceTest({
        executor: run.executor,
        projectRoot: run.projectRoot,
        request: run.request,
      })
      expect(serviceRun).toMatchObject({
        execution: {
          kind: "unavailable",
          code: "MOUNT_POLICY_MISMATCH",
          detail: "PRE_MOUNT_START_PROFILE_UNSUPPORTED",
          retryable: false,
        },
        concluded: null,
      })
    },
    30_000,
  )

  it.each(VERSIONS)(
    "refuses a look Docker answers malformed without starting the container (%s)",
    async (version) => {
      // The look is the integrity check before the start: a malformed answer is no start failure.
      const run = await attachedStart(version, { malformedLook: true }, ROOMY)
      expect(await run.execute()).toEqual({
        kind: "unavailable",
        code: "CONTAINER_IDENTITY_MISMATCH",
        retryable: false,
      })
      const calls = await run.fake.calls()
      expect(calls.some((call) => call.argv[0] === "start" || call.argv[0] === "events")).toBe(
        false,
      )
      const journal = await run.journal()
      expect(journal?.startIntended).toBe(false)
      const containers = Object.values((await run.fake.state()).containers)
      // A malformed look cannot prove ownership or that execution never started.
      if (version === "v4") {
        expect(journal?.receipt).toBeNull()
        expect(containers).toHaveLength(1)
      } else expect(containers).toMatchObject([{ running: false, startedAt: null }])
    },
    30_000,
  )

  it("vouches for no output, and stores none, when the caller aborts before the start (v4)", async () => {
    // The watcher never replays the creation, so the run waits in the handshake until the abort.
    const run = await attachedStart(
      "v4",
      { eventsOmitCreate: true },
      { workload: 1_000, cli: 20_000 },
    )
    const controller = new AbortController()
    const execution = run.execute({ signal: controller.signal })
    await until(async () => (await run.fake.calls()).some((call) => call.argv[0] === "events"))
    controller.abort()
    expect(await execution).toMatchObject({
      kind: "observed",
      process: { kind: "aborted" },
      receipt: { termination_reason: "aborted", exit_code: null, output_available: false },
      cleanup: "removed",
    })
    const attempt = join(run.projectRoot, ".goppi/docker-attempts", run.attemptId)
    // No start was sent or intended, so there are no streams `25` to keep.
    expect((await run.journal())?.startIntended).toBe(false)
    expect(await readdir(attempt)).not.toContain("25-calibration-output.json")
    expect((await run.fake.calls()).some((call) => call.argv[0] === "start")).toBe(false)
    // Its resumed input check reads no output and settles once, as the owner's own check did.
    await rm(join(attempt, "60-calibration-input-checked.json"))
    for (let call = 0; call < 2; call += 1)
      expect(await run.execute()).toMatchObject({
        kind: "recorded",
        receipt: { termination_reason: "aborted" },
        cleanup: "removed",
      })
    expect((await run.journal())?.calibrationInputCheck?.status).toBe("input_unverified")
  }, 30_000)

  it("refuses a create answer that names another container, leaving that container as it is", async () => {
    // The decoy is another client's running container, which this executor must not stop.
    const run = await attachedStart("v1", { createStarted: true }, ROOMY)
    const decoyId = execFileSync(run.fake.executable, ["create", "--name", "goppi-decoy", IMAGE], {
      encoding: "utf8",
    }).trim()
    // Docker's answer to the attempt's create names the decoy, which is not the attempt's.
    await run.fake.configure({ createStarted: false, createAnswersId: decoyId })
    expect(await run.execute()).toEqual({
      kind: "unavailable",
      code: "CONTAINER_IDENTITY_MISMATCH",
      retryable: false,
    })
    expect((await run.fake.calls()).some((call) => call.argv[0] === "start")).toBe(false)
    expect((await run.journal())?.startIntended).toBe(false)
    expect((await run.fake.state()).containers[decoyId]).toMatchObject({
      name: "goppi-decoy",
      running: true,
      startedAt: expect.any(String),
    })
    expect((await run.fake.calls()).some((call) => call.argv[0] === "kill")).toBe(false)
  }, 30_000)

  it("completes a workload that ends within its limit while its attach still returns", async () => {
    // The process ends 500 ms after its start, 2.5 s inside the 3 s limit; its attach returns 4.5 s
    // later, 2 s past it. The die event, not the attach, ends the deadline.
    const run = await attachedStart(
      "v1",
      { runAfterStartMs: 500, attachReturnDelayMs: 4_500 },
      { workload: 3_000, cli: ROOMY.cli },
    )
    expect(await run.execute()).toMatchObject({
      kind: "observed",
      process: { kind: "completed", exitCode: 0 },
      receipt: { termination_reason: "completed", exit_code: 0 },
      cleanup: "removed",
    })
  }, 30_000)

  it("lets a late start event extend the run, never shorten it", async () => {
    // The start event reaches the watcher 500 ms after the start, so the 1 s limit ends 1.5 s or
    // more after the container started.
    const run = await attachedStart(
      "v1",
      { startEventDelayMs: 500, runAfterStartMs: 30_000 },
      { workload: 1_000, cli: ROOMY.cli },
    )
    expect(await run.execute()).toMatchObject({
      kind: "observed",
      receipt: { termination_reason: "timeout", exit_code: 137 },
    })
    expect((await run.journal())?.receipt?.duration_ms).toBeGreaterThanOrEqual(1_500)
  }, 30_000)

  it("leaves an orphaned watcher alive only until Docker's clock passes its --until", async () => {
    const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-attached-start-"))
    roots.add(root)
    // The executor dies as it sends the start, which Docker never processes: no event follows.
    const fake = await createFakeDockerPi(root, IMAGES, {
      journal: join(root, "journal"),
      killCallerOnStart: true,
    })
    const id = execFileSync(
      fake.executable,
      ["create", "--name", `goppi-${randomBytes(8).toString("hex")}`, "--interactive", IMAGE],
      { encoding: "utf8" },
    ).trim()
    const operations = new URL("../../src/runtime/docker-container-ops.ts", import.meta.url).href
    // `--until` is 31 s after the creation time the executor gives. It gives one 20 s before its own
    // look, or Docker's if that is earlier. A look within 20 s of the creation leaves the watcher
    // 11 s; a later one leaves it less. The two waits before the start take at most 2 s each.
    const executor = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "--eval",
        `import { inspectContainer, runAttachedStart } from ${JSON.stringify(operations)}
const look = await inspectContainer(process.argv[1], process.argv[2], 2000)
const createdAt = new Date(Math.min(Date.parse(look.state.createdAt), Date.now() - 20_000)).toISOString()
await runAttachedStart({ executable: process.argv[1], containerId: process.argv[2], createdAt, dockerCallsBeforeStart: 1, beforeStart: async () => {}, stdin: "", outputLimitBytes: 1024, workloadTimeoutMs: 1000, cliTimeoutMs: 2000 })`,
        fake.executable,
        id,
      ],
      { stdio: "ignore" },
    )
    const watcher = await new Promise<FakeDockerPiCall | undefined>((resolveExit) => {
      executor.on("exit", async () => {
        resolveExit((await fake.calls()).find((call) => call.argv[0] === "events"))
      })
    })
    expect(watcher).toBeDefined()
    if (watcher === undefined) return
    try {
      const until = Date.parse(watcher.argv[watcher.argv.indexOf("--until") + 1] ?? "")
      expect(Number.isFinite(until)).toBe(true)
      // Its executor is gone, but the watcher runs in its own process group.
      expect(alive(watcher.pid)).toBe(true)
      while (alive(watcher.pid) && Date.now() < until + 5_000) await pauseFor(50)
      expect(alive(watcher.pid)).toBe(false)
      expect(Date.now()).toBeGreaterThanOrEqual(until)
    } finally {
      if (alive(watcher.pid)) process.kill(watcher.pid, "SIGKILL")
    }
  }, 40_000)
})

describeFake("v1-v4 recovery after a receipt or a kill (fake Docker CLI)", () => {
  it.each([...VERSIONS, "v4-attempt"] as const)(
    "answers an unsettled receipt recorded on another host from its journal alone (%s)",
    async (version) => {
      const run = await attachedStart(version, {}, ROOMY)
      const executed = await run.execute()
      expect(executed).toMatchObject({ kind: "observed", cleanup: "removed" })
      if (executed.kind !== "observed") return
      await rm(join(run.journalPath, "50-container-cleaned.json"))
      await rewriteOwner(run.journalPath, { hostname: "goppi-other-host" })
      const calls = (await run.fake.calls()).length
      const entries = await readdir(run.journalPath)
      expect(await run.recover()).toEqual({
        kind: "recorded",
        receipt: executed.receipt,
        output_available: false,
        cleanup: "pending",
      })
      expect((await run.fake.calls()).length).toBe(calls)
      expect(await readdir(run.journalPath)).toEqual(entries)
      // On the recorded host the same journal converges, even while its owner process lives.
      await rewriteOwner(run.journalPath, { hostname: hostname() })
      expect(await run.recover()).toMatchObject({ kind: "recorded", cleanup: "removed" })
      expect(await readdir(run.journalPath)).toContain("50-container-cleaned.json")
    },
    30_000,
  )

  it("does not reconcile pending v4 receipt cleanup after owner scope changes under lock", async () => {
    let run: Awaited<ReturnType<typeof attachedStart>> | undefined
    let callsAtLock: FakeDockerPiCall[] | undefined
    let entriesAtLock: string[] | undefined
    run = await attachedStart("v4-attempt", {}, ROOMY, {
      afterRecoveryReserved: async () => {
        if (run === undefined) throw new Error("recovery fixture not initialized")
        callsAtLock = await run.fake.calls()
        entriesAtLock = await readdir(run.journalPath)
        await writeFile(join(run.journalPath, "01-owner-pid-namespace.json"), "{broken\n", {
          mode: 0o600,
        })
      },
    })
    const executed = await run.execute()
    expect(executed).toMatchObject({ kind: "observed", cleanup: "removed" })
    if (executed.kind !== "observed") return
    await rm(join(run.journalPath, "50-container-cleaned.json"))
    await rewriteOwner(run.journalPath, { pid: UNALLOCATABLE_PID })

    expect(await run.recover()).toMatchObject({
      kind: "recorded",
      receipt: executed.receipt,
      cleanup: "pending",
    })
    expect(callsAtLock).toBeDefined()
    expect(entriesAtLock).toBeDefined()
    expect(await run.fake.calls()).toEqual(callsAtLock)
    expect(await readdir(run.journalPath)).toEqual(entriesAtLock)
  }, 30_000)

  it("does not settle an unbound historical running container from Docker", async () => {
    const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-attached-start-"))
    roots.add(root)
    const projectRoot = join(root, "project")
    await mkdir(projectRoot, { mode: 0o700 })
    const attemptId = `run-${randomBytes(16).toString("hex")}`
    const journalPath = join(projectRoot, ".goppi/docker-attempts", attemptId)
    const fake = await createFakeDockerPi(root, IMAGES, {
      journal: journalPath,
      failKill: ["workload"],
      failRemove: ["workload"],
    })
    // The historical owner scope is unbound: the running container and start intent cannot prove
    // that its recorded PID belongs to this process namespace.
    const store = await createDockerAttemptStore(projectRoot)
    const requestDigest = `sha256:${"e".repeat(64)}`
    const name = dockerContainerName(store.projectScopeId, attemptId)
    await store.reserve({
      attempt_id: attemptId,
      request_digest: requestDigest,
      image_repo_digest: IMAGE,
      image_id: IMAGE_ID,
      platform: "linux",
      architecture: "arm64",
      container_name: name,
      project_scope_id: store.projectScopeId,
    })
    const labels = ownedLabelArgs(
      attemptId,
      requestDigest,
      store.owner.instance_id,
      store.projectScopeId,
    )
    const id = execFileSync(
      fake.executable,
      ["create", "--name", name, ...labels, "--interactive", IMAGE],
      { encoding: "utf8" },
    ).trim()
    execFileSync(fake.executable, ["start", id])
    await store.persistContainer(attemptId, {
      schema: "goppi.docker_container_created.v1",
      container_id: id,
      container_name: name,
      image_id: IMAGE_ID,
    })
    await store.persistStartIntent(attemptId)
    await rewriteOwner(journalPath, { pid: UNALLOCATABLE_PID })
    const executor = createLocalDockerExecutor({ projectRoot, dockerExecutable: fake.executable })
    const calls = (await fake.calls()).length
    const reader = await openDockerAttemptReader(projectRoot)
    expect((await reader.inspect(attemptId))?.ownerScopeVerified).toBe(false)
    expect(await executor.recover(attemptId)).toEqual({
      kind: "unavailable",
      code: "OWNER_ALIVE",
      retryable: true,
    })
    expect((await reader.inspect(attemptId))?.terminalObserved).toBeNull()
    expect((await fake.state()).containers[id]?.running).toBe(true)
    expect((await fake.calls()).length).toBe(calls)
    await fake.configure({ failKill: [], failRemove: [] })
    expect(await executor.recover(attemptId)).toEqual({
      kind: "unavailable",
      code: "OWNER_ALIVE",
      retryable: true,
    })
    expect((await fake.state()).containers[id]?.running).toBe(true)
    expect((await fake.calls()).length).toBe(calls)
  }, 30_000)
})

describeFake("v1-v4 create from the inspected local image (fake Docker CLI)", () => {
  it.each(["v1", "v2", "v3", "v4"] as const)(
    "creates the container with Docker's pull policy never (%s)",
    async (version) => {
      const run = await attachedStart(version, {}, ROOMY)
      expect(await run.execute()).toMatchObject({
        kind: "observed",
        receipt: { termination_reason: "completed" },
      })
      const creates = (await run.fake.calls()).filter((call) => call.argv[0] === "create")
      expect(creates).toHaveLength(1)
      expect(creates[0]?.argv.slice(0, 3)).toEqual(["create", "--pull", "never"])
      expect(creates[0]?.argv.filter((argument) => argument === "--pull")).toHaveLength(1)
    },
    30_000,
  )

  it.each([
    ["v1", "transport_failed"],
    ["v2", "transport_failed"],
    ["v3", "interrupted_before_start"],
    ["v4", "interrupted_before_start"],
  ] as const)(
    "fails the create without pulling an image removed after its inspections (%s)",
    async (version, reason) => {
      // Another client removes the image after both inspections; the registry still serves it.
      const run = await attachedStart(
        version,
        { removeImageBeforeCreate: IMAGE, pullable: IMAGES },
        ROOMY,
      )
      const receipt = {
        termination_reason: reason,
        container_id: null,
        exit_code: null,
        output_available: false,
      }
      expect(await run.execute()).toMatchObject({
        kind: "observed",
        process: { kind: "spawn_error", code: "DOCKER_TRANSPORT_FAILED" },
        receipt,
        cleanup: "pending",
      })
      expect(await run.journal()).toMatchObject({
        container: null,
        startIntended: false,
        receipt,
        cleanup: "pending",
      })
      // Recovery finds no container by the attempt's name either and records the cleanup.
      expect(await run.recover()).toMatchObject({ kind: "recorded", receipt, cleanup: "removed" })
      expect((await run.journal())?.cleanup).toBe("removed")
      // The two daemon and image checks, the create and the run's look for its container, then
      // recovery's look: nothing was pulled or started.
      expect((await run.fake.state()).pulls ?? 0).toBe(0)
      expect(
        (await run.fake.calls()).map(({ argv }) =>
          argv[0] === "create" ? "create" : `${argv[0]} ${argv[1]}`,
        ),
      ).toEqual([
        "version --format",
        "image inspect",
        "version --format",
        "image inspect",
        "create",
        "container inspect",
        "container inspect",
      ])
    },
    30_000,
  )
})

describe("Docker terminal classification and receipt exit code", () => {
  it("takes only Docker's not-found answers as an absent container or volume", () => {
    const failed = (stderr: string) =>
      ({
        kind: "completed",
        exitCode: 1,
        stdout: capturedStream(""),
        stderr: capturedStream(stderr),
      }) as const
    for (const stderr of [
      "Error response from daemon: No such container: abc",
      "Error: No such object: abc",
    ])
      expect(dockerTargetAbsent(failed(stderr), "container")).toBe(true)
    expect(
      dockerTargetAbsent(failed("Error response from daemon: get sock: no such volume"), "volume"),
    ).toBe(true)
    // A permission error, an unreachable daemon, an API version mismatch or a removal already in
    // progress is never an absence.
    for (const stderr of [
      "permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock",
      "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?",
      "Error response from daemon: client version 1.52 is too new. Maximum supported API version is 1.43",
      "Error response from daemon: removal of container abc is already in progress",
    ])
      for (const target of ["container", "volume"] as const)
        expect(dockerTargetAbsent(failed(stderr), target)).toBe(false)
    // A container's absence is not a volume's, and only a failed call reports one.
    expect(dockerTargetAbsent(failed("Error: No such object: abc"), "volume")).toBe(false)
    const noSuch = "Error response from daemon: No such container: abc"
    expect(
      dockerTargetAbsent(
        {
          kind: "completed",
          exitCode: 0,
          stdout: capturedStream(""),
          stderr: capturedStream(noSuch),
        },
        "container",
      ),
    ).toBe(false)
    expect(
      dockerTargetAbsent(
        { kind: "timeout", stdout: capturedStream(""), stderr: capturedStream(noSuch) },
        "container",
      ),
    ).toBe(false)
  })

  it("concludes nothing when Docker cannot be inspected after the attach", async () => {
    const root = await mkdtemp(join(tmpdir(), "goppi-attached-start-"))
    roots.add(root)
    const terminal = await observeAttachedStart(
      join(root, "missing-docker"),
      "f".repeat(64),
      { kind: "timeout", stdout: capturedStream(""), stderr: capturedStream("") },
      1_000,
    )
    // Without an observed end of the container, no timeout may be recorded.
    expect(terminal).toEqual({ kind: "unconfirmed" })
  })

  it.each([
    {
      label: "a never-started container",
      reason: "start_failed",
      state: { startedAt: null, finishedAt: null, running: false, startError: false, exitCode: 0 },
      exitCode: null,
    },
    {
      label: "a Docker start error",
      reason: "start_failed",
      state: { startedAt: null, finishedAt: null, running: false, startError: true, exitCode: 128 },
      exitCode: 128,
    },
    {
      // Docker reports 0 while it runs; only its removal confirmed the end, so no exit was seen.
      label: "a running container",
      reason: "transport_failed",
      state: {
        startedAt: "2026-11-14T00:00:00.000Z",
        finishedAt: null,
        running: true,
        startError: false,
        exitCode: 0,
      },
      exitCode: null,
    },
    {
      label: "an immediate exit",
      reason: "completed",
      state: {
        startedAt: "2026-11-14T00:00:00.000Z",
        finishedAt: "2026-11-14T00:00:00.000Z",
        running: false,
        startError: false,
        exitCode: 0,
      },
      exitCode: 0,
    },
    {
      label: "an exited container",
      reason: "completed",
      state: {
        startedAt: "2026-11-14T00:00:00.000Z",
        finishedAt: "2026-11-14T00:00:02.000Z",
        running: false,
        startError: false,
        exitCode: 3,
      },
      exitCode: 3,
    },
  ] as const)("records exit code $exitCode for $label", ({ reason, state, exitCode }) => {
    const observed: DockerContainerState = {
      id: "f".repeat(64),
      imageId: IMAGE_ID,
      name: "goppi-receipt-table",
      labels: {},
      oomKilled: false,
      createdAt: "2026-11-13T23:59:59.000Z",
      ...state,
    }
    const receipt = createReceipt({
      request: { attempt_id: "receipt-table", image_repo_digest: IMAGE },
      requestDigest: `sha256:${"e".repeat(64)}`,
      image: { imageId: observed.imageId, platform: "linux", architecture: "arm64" },
      containerId: observed.id,
      reason,
      state: observed,
      output: null,
    })
    expect(receipt.exit_code).toBe(exitCode)
    if (state.finishedAt === null) {
      expect(receipt.observed_finished_at).toBeNull()
      expect(receipt.duration_ms).toBeNull()
      expect(receipt.duration_unavailable_reason).toBe("docker_finish_time_missing")
    } else {
      expect(receipt.observed_finished_at).toBe(state.finishedAt)
      expect(receipt.duration_unavailable_reason).toBeUndefined()
      expect(receipt.duration_ms).toBe(
        state.startedAt === null
          ? null
          : Date.parse(state.finishedAt) - Date.parse(state.startedAt),
      )
    }
  })

  it("judges a run's end for its input check by its receipt as by its process, but an OOM kill", () => {
    const reasons = [
      "completed",
      "timeout",
      "aborted",
      "output_limit",
      "stdin_error",
      "start_failed",
      "transport_failed",
      "oom",
      "killed_cause_unknown",
    ] as const
    const differences: string[] = []
    // A kill of unknown cause is concluded from exit status 137 alone.
    for (const reason of reasons)
      for (const exitCode of reason === "killed_cause_unknown" ? [137] : [0, 1, 137]) {
        const state: DockerContainerState = {
          id: "f".repeat(64),
          imageId: IMAGE_ID,
          name: "goppi-input-check-end",
          labels: {},
          oomKilled: reason === "oom",
          createdAt: "2026-11-13T23:59:59.000Z",
          startedAt: "2026-11-14T00:00:00.000Z",
          finishedAt: "2026-11-14T00:00:02.000Z",
          running: false,
          startError: false,
          exitCode,
        }
        const process = processOutcome({ kind: "completed", exitCode, ...NO_OUTPUT }, reason, state)
        const receipt = createReceipt({
          request: { attempt_id: "input-check-end", image_repo_digest: IMAGE },
          requestDigest: `sha256:${"e".repeat(64)}`,
          image: { imageId: IMAGE_ID, platform: "linux", architecture: "arm64" },
          containerId: state.id,
          reason,
          state,
          output: null,
        })
        // The rule the first owner applied to the process before the receipt became its one input.
        const byProcess =
          process.kind === "completed" && process.exitCode === 0
            ? "marker_missing"
            : "input_unverified"
        if (calibrationInputStatus(receipt, "unavailable", null) !== byProcess)
          differences.push(`${reason} exit ${exitCode}`)
      }
    // Docker can report an OOM kill of a run whose own process exited 0. Its receipt is no completed
    // run, so the check is unverified rather than a missing marker, as a resumed run judged it.
    expect(differences).toEqual(["oom exit 0"])
  })

  it("records no exit code without a container state Docker reported", () => {
    // Every run concluded without an inspection ends as a start, transport or forced stop, whose
    // process never completed, so only Docker's state carries an exit code.
    const receipt = createReceipt({
      request: { attempt_id: "receipt-table", image_repo_digest: IMAGE },
      requestDigest: `sha256:${"e".repeat(64)}`,
      image: { imageId: IMAGE_ID, platform: "linux", architecture: "arm64" },
      containerId: null,
      reason: "transport_failed",
      state: null,
      output: null,
    })
    expect(receipt.exit_code).toBeNull()
  })
})

describeFake("v4 output kept as the bytes the workload wrote (fake Docker CLI)", () => {
  const cap = 64 * 1_024
  // The fake test prints its input marker line, fixed-length JSON with two SHA-256 digests.
  const markerBytes = Buffer.byteLength(
    `${JSON.stringify({
      schema: "goppi.task_world_calibration_input_check.v1",
      workspace_inventory_digest: `sha256:${"0".repeat(64)}`,
      test_sha256: `sha256:${"0".repeat(64)}`,
      status: "matches_request",
    })}\n`,
  )
  const character = Buffer.from("가", "utf8")
  it.each([
    {
      label: "0xFF bytes within the cap",
      after: Buffer.alloc(32 * 1_024, 0xff),
      reason: "completed",
    },
    {
      label: "output that fills the cap and ends inside a character",
      after: Buffer.concat([Buffer.alloc(cap - markerBytes - 2, 0x61), character.subarray(0, 2)]),
      reason: "completed",
    },
    {
      label: "output the cap cuts inside a character",
      after: Buffer.concat([Buffer.alloc(cap - markerBytes - 1, 0x61), character]),
      reason: "output_limit",
    },
  ] as const)(
    "stores $label and records its receipt",
    async ({ after, reason }) => {
      const run = await attachedStart("v4", { calibrationVerdictHex: after.toString("hex") }, ROOMY)
      expect(await run.execute()).toMatchObject({
        kind: "observed",
        input_check: "matches_request",
        receipt: { termination_reason: reason, output_available: true },
        cleanup: "removed",
      })
      const output = await (await openDockerAttemptReader(run.projectRoot)).readCalibrationOutput(
        run.attemptId,
      )
      if (output === null) throw new Error("the receipt vouches for the output")
      const stdout = Buffer.from(output.stdout.bytes())
      const marker = stdout.subarray(0, stdout.indexOf(0x0a) + 1)
      expect(marker.byteLength).toBe(markerBytes)
      // Exactly the bytes the CLI kept, at most the cap, which are not UTF-8.
      expect(stdout.equals(Buffer.concat([marker, after]).subarray(0, cap))).toBe(true)
      expect(output.stdout.exactText()).toBeNull()
      // The receipt hashes those bytes, not their replacement-character decoding.
      const receipt = (await run.journal())?.receipt
      expect(receipt?.stdout_digest).toBe(output.stdout.digest("stdout"))
      expect(receipt?.stdout_digest).not.toBe(
        capturedStream(new TextDecoder().decode(stdout)).digest("stdout"),
      )
    },
    30_000,
  )

  it("stores the output a workload deadline stopped as its raw bytes", async () => {
    // 32 KiB of 0xFF, then the container runs on until the 1 s deadline stops it.
    const run = await attachedStart(
      "v4",
      { printOnStartHex: "ff".repeat(32 * 1_024), runAfterStartMs: 30_000 },
      { workload: 1_000, cli: ROOMY.cli },
    )
    expect(await run.execute()).toMatchObject({
      kind: "observed",
      process: { kind: "timeout" },
      receipt: { termination_reason: "timeout", output_available: true },
      cleanup: "removed",
    })
    const output = await (await openDockerAttemptReader(run.projectRoot)).readCalibrationOutput(
      run.attemptId,
    )
    if (output === null) throw new Error("the receipt vouches for the output")
    expect(outputBytes(output)).toEqual({
      stdout: Buffer.alloc(32 * 1_024, 0xff),
      stderr: Buffer.alloc(0),
    })
  }, 30_000)
})

/** The Docker calls from the one workload start on, as `start kill inspect rm`. */
function sequence(calls: readonly FakeDockerPiCall[]): string {
  return calls
    .slice(calls.findIndex((call) => call.argv[0] === "start"))
    .map((call) => (call.argv[0] === "container" ? call.argv[1] : call.argv[0]))
    .join(" ")
}

/** The Docker calls before the one workload start, as `... create inspect events`. */
function beforeStart(calls: readonly FakeDockerPiCall[]): string {
  return calls
    .slice(
      0,
      calls.findIndex((call) => call.argv[0] === "start"),
    )
    .map((call) => (call.argv[0] === "container" ? call.argv[1] : call.argv[0]))
    .join(" ")
}

/** v3/v4 cleanup looks at the container's ownership before removing it. */
function cleanupLook(version: "v1" | "v3" | "v4"): string {
  return version === "v1" ? "" : " inspect"
}

async function until(condition: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 10_000
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("condition not reached")
    await pauseFor(20)
  }
}

async function pauseFor(milliseconds: number): Promise<void> {
  await new Promise<void>((resolveTurn) => setTimeout(resolveTurn, milliseconds))
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** One v1-v4 attempt through the owner's public entry point against the fake Docker CLI. */
async function attachedStart(
  version: "v1" | "v2" | "v3" | "v4" | "v4-attempt",
  config: Omit<FakeDockerPiConfig, "journal">,
  limits: Readonly<{ workload: number; cli: number }>,
  dockerAttemptStoreTestOptions?: DockerAttemptStoreTestOptions,
) {
  const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-attached-start-"))
  roots.add(root)
  const prefix =
    version === "v1" || version === "v2"
      ? "run"
      : version === "v3"
        ? "fix"
        : version === "v4-attempt"
          ? "acc"
          : "cal"
  const attemptId = `${prefix}-${randomBytes(16).toString("hex")}`
  const projectRoot = join(root, "project")
  const workspaceRoot = join(root, "calibration")
  await mkdir(projectRoot, { mode: 0o700 })
  const fake = await createFakeDockerPi(root, IMAGES, {
    ...config,
    journal: join(projectRoot, ".goppi/docker-attempts", attemptId),
  })
  const resourceLimits = {
    workload_timeout_ms: limits.workload,
    docker_cli_timeout_ms: limits.cli,
    output_bytes: 64 * 1_024,
    memory_bytes: 128 * 1_024 * 1_024,
    cpu_count: 1,
    pids: 64,
    tmpfs_bytes: 16 * 1_024 * 1_024,
  }
  const request =
    version === "v1"
      ? v1Request(attemptId, resourceLimits)
      : version === "v2"
        ? await v2Request(projectRoot, attemptId, resourceLimits)
        : version === "v3"
          ? await v3Request(workspaceRoot, attemptId, resourceLimits)
          : await v4Request(workspaceRoot, attemptId, resourceLimits, version === "v4-attempt")
  const executor = createLocalDockerExecutor({
    projectRoot,
    workspaceRoot,
    dockerExecutable: fake.executable,
    ...(dockerAttemptStoreTestOptions === undefined ? {} : { dockerAttemptStoreTestOptions }),
  })
  return {
    attemptId,
    projectRoot,
    workspaceRoot,
    fake,
    executor,
    request,
    execute: (options?: Readonly<{ signal: AbortSignal }>) =>
      request.schema === "goppi.docker_process_request.v1" ||
      request.schema === "goppi.docker_process_request.v2"
        ? executor.execute(request, options)
        : request.schema === "goppi.docker_process_request.v3"
          ? executor.executeTaskWorld(request, options)
          : executor.executeTaskWorldCalibration(request, options),
    recover: () =>
      request.schema === "goppi.docker_process_request.v1" ||
      request.schema === "goppi.docker_process_request.v2"
        ? executor.recover(attemptId)
        : request.schema === "goppi.docker_process_request.v3"
          ? executor.recoverTaskWorld(attemptId)
          : executor.recoverTaskWorldCalibration(attemptId),
    journal: async () => (await openDockerAttemptReader(projectRoot)).inspect(attemptId),
    journalPath: join(projectRoot, ".goppi/docker-attempts", attemptId),
  }
}

/** Rewrites the reservation's recorded owner, as a journal written elsewhere or by a gone owner. */
async function rewriteOwner(
  journalPath: string,
  change: Readonly<{ pid?: number; hostname?: string }>,
): Promise<void> {
  const path = join(journalPath, "00-reserved.json")
  const previousReservationText = await readFile(path, "utf8")
  const stored = JSON.parse(previousReservationText) as Record<string, unknown>
  if (
    stored["schema"] === "goppi.docker_attempt_reservation_bound.v1" ||
    stored["schema"] === "goppi.docker_attempt_reservation_bound.v2"
  ) {
    const reservation = stored["reservation"] as Record<string, unknown>
    const owner = { ...(reservation["owner"] as object), ...change }
    const payload = {
      schema: stored["schema"],
      reservation: { ...reservation, owner },
      daemon_binding: stored["daemon_binding"],
      ...(stored["schema"] === "goppi.docker_attempt_reservation_bound.v2"
        ? { journal_profile: stored["journal_profile"] }
        : {}),
    }
    const domain =
      stored["schema"] === "goppi.docker_attempt_reservation_bound.v2"
        ? "goppi:docker-attempt-reservation-bound:v2"
        : "goppi:docker-attempt-reservation-bound:v1"
    const envelopeDigest = calculateLengthPrefixedSha256([domain, canonicalJson(payload)])
    const reservationText = `${canonicalJson({
      ...payload,
      content_digest: envelopeDigest,
    })}\n`
    await writeFile(path, reservationText)
    await rebindDockerOwnerScopeFixture(journalPath, previousReservationText)
    await rebindDockerCreateRecordsFixture(journalPath, envelopeDigest)
    const observedPath = join(journalPath, "22-run-observed.json")
    if (
      stored["schema"] === "goppi.docker_attempt_reservation_bound.v2" &&
      existsSync(observedPath)
    ) {
      const observed = JSON.parse(await readFile(observedPath, "utf8")) as Record<string, unknown>
      const observedPayload: Record<string, unknown> = {
        ...observed,
        reservation_envelope_digest: envelopeDigest,
      }
      delete observedPayload["content_digest"]
      await writeFile(
        observedPath,
        `${canonicalJson({
          ...observedPayload,
          content_digest: calculateLengthPrefixedSha256([
            "goppi:docker-run-observed:v1",
            canonicalJson(observedPayload),
          ]),
        })}\n`,
      )
    }
    return
  }
  const owner = { ...(stored["owner"] as object), ...change }
  await writeFile(path, `${canonicalJson({ ...stored, owner })}\n`)
}

async function rewriteV4JournalAsHistorical(
  journalPath: string,
  version: "v4" | "v4-attempt",
): Promise<void> {
  const path = join(journalPath, "00-reserved.json")
  const previous = await readFile(path, "utf8")
  const stored = JSON.parse(previous) as Record<string, unknown>
  const payload =
    version === "v4"
      ? {
          schema: "goppi.docker_attempt_reservation_bound.v1",
          reservation: stored["reservation"],
          daemon_binding: stored["daemon_binding"],
        }
      : {
          schema: "goppi.docker_attempt_reservation_bound.v2",
          reservation: stored["reservation"],
          daemon_binding: stored["daemon_binding"],
          journal_profile: "task_world_attempt_run_observation.v1",
        }
  const domain =
    version === "v4"
      ? "goppi:docker-attempt-reservation-bound:v1"
      : "goppi:docker-attempt-reservation-bound:v2"
  await writeFile(
    path,
    `${canonicalJson({
      ...payload,
      content_digest: calculateLengthPrefixedSha256([domain, canonicalJson(payload)]),
    })}\n`,
  )
  await rebindDockerOwnerScopeFixture(journalPath, previous)
}

function v1Request(
  attemptId: string,
  limits: DockerProcessRequestV1["limits"],
): DockerProcessRequestV1 {
  return {
    schema: "goppi.docker_process_request.v1",
    attempt_id: attemptId,
    operation: "conformance",
    image_repo_digest: IMAGE,
    executable: "/usr/local/bin/node",
    argv: ["-e", "process.stdout.write('ok')"],
    working_directory: "/tmp",
    stdin: { content: "", max_bytes: 4_096 },
    environment: {},
    network: "none",
    limits,
  }
}

/** A v2 request whose harness snapshot, exported under the project, passes the owner's check. */
async function v2Request(
  projectRoot: string,
  attemptId: string,
  limits: DockerProcessRequestV2["limits"],
): Promise<DockerProcessRequestV2> {
  await mkdir(join(projectRoot, "harness"))
  await writeFile(join(projectRoot, "harness/system-prompt.md"), "system\n")
  for (const directory of [".goppi", ".goppi/workspaces", ".goppi/workspaces/docker-run"]) {
    await mkdir(join(projectRoot, directory), { mode: 0o700 })
    await chmod(join(projectRoot, directory), 0o700)
  }
  const snapshot = await exportBaselineSnapshot(
    join(projectRoot, ".goppi/workspaces/docker-run"),
    await inventoryHarness(projectRoot, "harness"),
  )
  return {
    ...v1Request(attemptId, limits),
    schema: "goppi.docker_process_request.v2",
    harness_snapshot: snapshot.bind,
    work_tmpfs_bytes: 16 * 1_024 * 1_024,
    private_environment_names: [],
  }
}

/** A v3 request whose candidate workspace, owned by this process's user, passes the source check. */
async function v3Request(
  workspaceRoot: string,
  attemptId: string,
  limits: TaskWorldDockerRequestV3["limits"],
): Promise<TaskWorldDockerRequestV3> {
  const workspacePath = join(workspaceRoot, attemptId, "workspace")
  await mkdir(join(workspacePath, ".git"), { recursive: true, mode: 0o700 })
  await chmod(join(workspaceRoot, attemptId), 0o700)
  await writeFile(join(workspacePath, "README.md"), "before", { mode: 0o644 })
  const files = scanTaskWorldWorkspace(workspacePath).files
  const workspace = identity(workspacePath)
  return {
    schema: "goppi.docker_process_request.v3",
    operation: "task_world_fixture",
    attempt_id: attemptId,
    image_repo_digest: IMAGE,
    executable: "/usr/local/bin/node",
    argv: ["-e", "process.stdout.write('ok')"],
    working_directory: "/work",
    stdin: { content: "", max_bytes: 1 },
    environment: {},
    network: "none",
    limits,
    profile: "deterministic_two_file.v1",
    user: { uid: workspace.uid, gid: workspace.gid },
    workspace: {
      source_kind: "candidate_workspace",
      source_provenance: "caller_supplied_unverified",
      source_leaf_relative: `${attemptId}/workspace`,
      canonical_path: workspacePath,
      identity: workspace,
      materialize_receipt_digest: sha256("materialize"),
      agent_draft_digest: sha256("draft"),
      base_tree_oid: "4".repeat(40),
      exposure_digest: sha256("exposure"),
      base_inventory_digest: taskWorldBaseInventoryDigest(files),
      base_files: files,
      target: "/work",
      mode: "readwrite",
    },
  }
}

/** A v4 request whose workspace and test pass the owner's source checks. */
async function v4Request(
  workspaceRoot: string,
  attemptId: string,
  limits: TaskWorldDockerRequestV4["limits"],
  attemptAcceptance = false,
): Promise<TaskWorldDockerRequestV4> {
  const workspacePath = join(workspaceRoot, attemptId, "workspace")
  const testDirectory = join(workspaceRoot, attemptId, "test")
  const testPath = join(testDirectory, "test.mjs")
  await mkdir(join(workspacePath, ".git"), { recursive: true, mode: 0o700 })
  await chmod(workspacePath, 0o755)
  await chmod(join(workspaceRoot, attemptId), 0o700)
  await writeFile(join(workspacePath, "README.md"), "before", { mode: 0o644 })
  await mkdir(testDirectory, { mode: 0o700 })
  const testSource = "process.stdout.write('fixture')"
  await writeFile(testPath, testSource, { mode: 0o444 })
  await chmod(testPath, 0o444)
  const files = scanTaskWorldWorkspace(workspacePath).files
  const inventoryDigest = taskWorldBaseInventoryDigest(files)
  const testSha = sha256(testSource)
  const common = {
    schema: "goppi.docker_process_request.v4",
    attempt_id: attemptId,
    image_repo_digest: IMAGE,
    executable: "/usr/local/bin/node",
    argv: ["--input-type=module", "-e", taskWorldCalibrationLoaderSource(inventoryDigest, testSha)],
    working_directory: "/work",
    stdin: { content: "", max_bytes: 1 },
    environment: {},
    network: "none",
    limits,
    profile: "node_esm_json_verdict.v1",
    user: { uid: 65532, gid: 65532 },
    test: {
      source_kind: "caller_declared_private_test",
      source_leaf_relative: `${attemptId}/test/test.mjs`,
      canonical_path: testPath,
      identity: identity(testPath),
      size_bytes: Buffer.byteLength(testSource),
      sha256: testSha,
      declared_candidate_digest: sha256("candidate"),
      declared_seal_digest: sha256("seal"),
      binding_provenance: "caller_supplied_unverified",
      target: "/goppi/acceptance/test.mjs",
      mode: "readonly",
    },
  } as const
  const workspace = {
    source_provenance: "caller_supplied_locally_checked",
    source_leaf_relative: `${attemptId}/workspace`,
    canonical_path: workspacePath,
    identity: identity(workspacePath),
    task_id: `task-${"a".repeat(32)}`,
    test_id: `test-${"b".repeat(32)}`,
    inventory_digest: inventoryDigest,
    files,
    target: "/work",
    mode: "readonly",
  } as const
  return attemptAcceptance
    ? {
        ...common,
        operation: "task_world_attempt_acceptance",
        workspace: {
          ...workspace,
          source_kind: "evaluator_attempt_workspace",
          control_id: "attempt_patch",
        },
      }
    : {
        ...common,
        operation: "task_world_acceptance_calibration",
        workspace: {
          ...workspace,
          source_kind: "evaluator_calibration_workspace",
          control_id: "base",
        },
      }
}

function identity(path: string): TaskWorldWorkspaceIdentity {
  const stats = lstatSync(path, { bigint: true })
  return {
    dev: stats.dev.toString(),
    ino: stats.ino.toString(),
    uid: Number(stats.uid),
    gid: Number(stats.gid),
    mode: Number(stats.mode),
  }
}

function sha256(value: string): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`
}
