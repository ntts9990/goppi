import { fork } from "node:child_process"
import { readdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { ProjectError } from "../../src/project/errors.js"
import type { TaskWorldPiExecutionOptions } from "../../src/runtime/docker-contracts.js"
import { createLocalDockerExecutor } from "../../src/runtime/docker-executor.js"
import { hasDockerAttemptState, openDockerAttemptReader } from "../../src/runtime/docker-store.js"
import {
  CANDIDATE_IMAGE,
  cleanupPiFlowFixtures,
  confirm,
  expectNoDockerResidue,
  GATEWAY_IMAGE,
  podEntry,
  podFixture,
  registerPiFlowWorker,
  rewriteOwner,
  rewriteReservationEnvelope,
  runOwnerUntilKilled,
  startsOf,
  waitForMessage,
} from "./task-world-pi-flow-fixture.js"
import { UNALLOCATABLE_PID } from "./unallocatable-pid.js"

// The v5 contract requires a candidate UID/GID of at least 1 and POSIX ownership checks.
const describeFlow =
  process.platform === "win32" || process.getuid?.() === 0 || process.getgid?.() === 0
    ? describe.skip
    : describe

afterEach(async () => {
  vi.restoreAllMocks()
  await cleanupPiFlowFixtures()
})

// One of three files of the fake Docker Pi pod flow (with task-world-pi-flow-conclusion and
// task-world-pi-flow-candidate-output), kept apart so Vitest's file shards can run them at once
// (docs/LOCAL_CI.md). A test that drives a whole pod flow carries 30_000; podFixture says why.
describeFlow("v5 Pi pod flow against a fake Docker CLI (no daemon)", () => {
  it("starts the gateway only after 09 and the candidate only after 20, then concludes", async () => {
    const pod = await podFixture({
      collector: "ok",
      candidateStdout: '{"type":"agent_settled"}\n',
      candidateWrite: { path: "src/state.js", content: "export const state = 'fixed'\n" },
    })
    const executor = pod.executor()
    const result = await executor.executeTaskWorldPi(pod.request, confirm)
    expect(result).toMatchObject({
      kind: "observed",
      receipt: { termination_reason: "completed", exit_code: 0 },
      cleanup: "removed",
    })
    if (result.kind !== "observed") return
    const starts = startsOf(await pod.fake.calls())
    expect(starts.map((start) => start.kind)).toEqual(["gateway", "candidate", "collector"])
    // The v5 candidate's deadline counts from its start call: no start event is watched.
    expect((await pod.fake.calls()).some((call) => call.argv[0] === "events")).toBe(false)
    // The gateway, candidate and collector are created from their local images, never pulled.
    expect(
      (await pod.fake.calls())
        .filter((call) => call.argv[0] === "create")
        .map((call) => call.argv.slice(0, 3)),
    ).toEqual([
      ["create", "--pull", "never"],
      ["create", "--pull", "never"],
      ["create", "--pull", "never"],
    ])
    const [gateway, candidate] = starts
    expect(gateway?.journal).toContain("09-gateway-start-intended.json")
    expect(gateway?.journal).not.toContain("10-container-created.json")
    expect(candidate?.journal).toEqual(
      expect.arrayContaining(["12-precreate-checked.json", "15-mount-checked.json"]),
    )
    expect(candidate?.journal).toContain("20-start-intended.json")
    const reader = await openDockerAttemptReader(pod.projectRoot)
    const journal = await reader.inspect(pod.attemptId)
    expect(journal?.pod).toMatchObject({
      precreateCheck: { status: "matches_request", binding_check: "caller_confirmed" },
      gatewayTerminal: {
        state: "killed",
        ownership: "exact",
        end_disposition: "observed_stopped",
      },
      ledger: { status: "collected", summary: { upstream_completed: 2 } },
      gatewayCleanup: {
        disposition: "removed_now",
        ownership: "exact",
        source: "cleanup",
      },
      volumeRemoval: { state: "removed" },
    })
    expect(await reader.readTaskWorldPiObservation(pod.attemptId)).toMatchObject({
      binding_check: "caller_confirmed",
      changes: [{ path: "src/state.js", operation: "modify" }],
      scope: "within_allowed_paths",
    })
    expectNoDockerResidue(await pod.fake.state())

    expect(await executor.executeTaskWorldPi(pod.request, confirm)).toMatchObject({
      kind: "recorded",
      cleanup: "removed",
    })
    const aborted = new AbortController()
    aborted.abort()
    const binding = vi.fn(() => {
      throw new Error("must not confirm a recorded attempt")
    })
    for (const replayOptions of [
      {} as TaskWorldPiExecutionOptions,
      { signal: aborted.signal, confirmBinding: binding, gatewayEnvironment: {} },
    ])
      expect(await executor.executeTaskWorldPi(pod.request, replayOptions)).toMatchObject({
        kind: "recorded",
        receipt: result.receipt,
        cleanup: "removed",
      })
    expect(binding).not.toHaveBeenCalled()
    for (const legacy of [
      executor.recover(pod.attemptId),
      executor.recoverTaskWorld(pod.attemptId),
      executor.recoverTaskWorldCalibration(pod.attemptId),
    ])
      expect(await legacy).toEqual({
        kind: "unavailable",
        code: "INVALID_REQUEST",
        retryable: false,
      })
    expect(
      startsOf(await pod.fake.calls()).filter((start) => start.kind !== "collector"),
    ).toHaveLength(2)
  }, 30_000)

  it("keeps the candidate deadline from its start call and records an unobserved start as a start failure", async () => {
    const pod = await podFixture(
      { collector: "ok", startDelayMs: 3_000 },
      { workloadTimeoutMs: 1_000 },
    )
    const result = await pod.executor().executeTaskWorldPi(pod.request, confirm)
    expect(result).toMatchObject({
      kind: "observed",
      process: { kind: "spawn_error", code: "CONTAINER_START_FAILED" },
      output_state: "unavailable",
      output: null,
      receipt: {
        termination_reason: "start_failed",
        exit_code: null,
        observed_started_at: null,
        duration_ms: null,
        output_available: false,
      },
      cleanup: "removed",
    })
    const calls = await pod.fake.calls()
    expect(startsOf(calls).map((start) => start.kind)).toEqual([
      "gateway",
      "candidate",
      "collector",
    ])
    expect(calls.some((call) => call.argv[0] === "events")).toBe(false)
    // Each record first appears to a Docker call after it is written. The store refuses any other
    // order, including a receipt `40` before the ledger `46`, which no Docker call separates.
    const seen = (entry: string) => calls.findIndex((call) => call.journal.includes(entry))
    expect(seen("20-start-intended.json")).toBeLessThan(seen("30-terminal-observed.json"))
    expect(seen("30-terminal-observed.json")).toBeLessThan(seen("45-gateway-terminal.json"))
    expect(seen("45-gateway-terminal.json")).toBeLessThan(seen("46-gateway-ledger.json"))
    expect(seen("40-receipt-persisted.json")).toBeGreaterThanOrEqual(seen("46-gateway-ledger.json"))
    expect(seen("40-receipt-persisted.json")).toBeLessThan(seen("50-container-cleaned.json"))
    expect(seen("50-container-cleaned.json")).toBeLessThan(seen("51-gateway-cleaned.json"))
    const reader = await openDockerAttemptReader(pod.projectRoot)
    const journal = await reader.inspect(pod.attemptId)
    const reservation = journal?.reservation
    expect(
      reservation?.schema === "goppi.docker_attempt_reservation.v5" && reservation.request,
    ).toEqual(pod.request)
    expect(journal?.pod).toMatchObject({
      gatewayTerminal: { state: "killed" },
      ledger: { status: "collected" },
      volumeRemoval: { state: "removed" },
    })
    expect(await reader.readTaskWorldPiObservation(pod.attemptId)).toMatchObject({
      termination_reason: "start_failed",
    })
    expectNoDockerResidue(await pod.fake.state())
  }, 30_000)

  it("fails closed before reserving a new attempt without the binding callback", async () => {
    const pod = await podFixture({ collector: "ok" })
    const missing = {} as Parameters<
      ReturnType<typeof createLocalDockerExecutor>["executeTaskWorldPi"]
    >[1]
    expect(await pod.executor().executeTaskWorldPi(pod.request, missing)).toEqual({
      kind: "unavailable",
      code: "INVALID_REQUEST",
      retryable: false,
    })
    expect(await hasDockerAttemptState(pod.projectRoot, pod.attemptId)).toBe(false)
    expect(await pod.fake.calls()).toEqual([])
  })

  it("does not publish 00 when the pinned context changes engine during image inspection", async () => {
    const pod = await podFixture({ collector: "ok", retargetEngineOnCommand: "image" })
    expect(await pod.executor().executeTaskWorldPi(pod.request, confirm)).toEqual({
      kind: "unavailable",
      code: "DOCKER_UNAVAILABLE",
      retryable: true,
    })
    expect(await hasDockerAttemptState(pod.projectRoot, pod.attemptId)).toBe(false)
    expect((await pod.fake.calls()).filter((call) => call.argv[0] === "image")).toHaveLength(1)
  })

  it.each([14, 15])(
    "rechecks the engine at reservation admission and final 00 publication (info %i)",
    async (retargetEngineOnInfo) => {
      const pod = await podFixture({ collector: "ok", retargetEngineOnInfo })
      expect(await pod.executor().executeTaskWorldPi(pod.request, confirm)).toEqual({
        kind: "unavailable",
        code: "DOCKER_UNAVAILABLE",
        retryable: true,
      })
      expect(await hasDockerAttemptState(pod.projectRoot, pod.attemptId)).toBe(false)
      expect(await readdir(pod.journal).catch(() => [])).toEqual([])
    },
  )

  it("writes no conclusion or cleanup after an engine retarget during volume creation", async () => {
    const pod = await podFixture({ collector: "ok", retargetEngineOnCommand: "volume" })
    expect(await pod.executor().executeTaskWorldPi(pod.request, confirm)).toEqual({
      kind: "unavailable",
      code: "DOCKER_UNAVAILABLE",
      retryable: true,
    })
    expect(await readdir(pod.journal)).toEqual(["00-reserved.json", "01-owner-pid-namespace.json"])
    const snapshot = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
    expect(snapshot).toMatchObject({ receipt: null, cleanup: "pending" })
    expect(snapshot?.pod).toMatchObject({
      volume: null,
      gateway: null,
      gatewayTerminal: null,
      ledger: null,
      gatewayCleanup: null,
      volumeRemoval: null,
    })
  })

  it("writes no conclusion after an engine retarget during gateway start", async () => {
    const pod = await podFixture({ collector: "ok", retargetEngineOnCommand: "start" })
    expect(await pod.executor().executeTaskWorldPi(pod.request, confirm)).toMatchObject({
      kind: "unavailable",
      code: "STOP_UNCONFIRMED",
      retryable: true,
    })
    const entries = await readdir(pod.journal)
    expect(entries).toEqual(
      expect.arrayContaining([
        "00-reserved.json",
        "05-volume-created.json",
        "07-gateway-created.json",
        "08-gateway-checked.json",
        "09-gateway-start-intended.json",
      ]),
    )
    expect(entries).not.toEqual(
      expect.arrayContaining([
        "30-terminal-observed.json",
        "40-receipt-persisted.json",
        "45-gateway-terminal.json",
        "46-gateway-ledger.json",
        "50-container-cleaned.json",
        "51-gateway-cleaned.json",
        "52-volume-removed.json",
        "receipt.json",
      ]),
    )
    expect(
      startsOf(await pod.fake.calls()).filter((start) => start.kind === "candidate"),
    ).toHaveLength(0)
  })

  it.each([
    [
      "30-terminal-observed.json",
      ["45-gateway-terminal.json", "46-gateway-ledger.json", "receipt.json"],
    ],
    ["45-gateway-terminal.json", ["46-gateway-ledger.json", "receipt.json"]],
    ["46-gateway-ledger.json", ["receipt.json", "40-receipt-persisted.json"]],
  ] as const)(
    "rechecks the engine after %s before the next durable conclusion",
    async (trigger, absent) => {
      const pod = await podFixture({ collector: "ok", retargetEngineWhenJournalHas: trigger })
      expect(await pod.executor().executeTaskWorldPi(pod.request, confirm)).toMatchObject({
        kind: "unavailable",
        retryable: true,
      })
      const entries = await readdir(pod.journal)
      expect(entries).toContain(trigger)
      for (const artifact of absent) expect(entries).not.toContain(artifact)
      expect(entries).not.toEqual(
        expect.arrayContaining([
          "50-container-cleaned.json",
          "51-gateway-cleaned.json",
          "52-volume-removed.json",
        ]),
      )
    },
    30_000,
  )

  it("names a refused candidate create's class in its unavailable answer, never the daemon's text", async () => {
    const pod = await podFixture({
      collector: "ok",
      removeImageBeforeCreate: CANDIDATE_IMAGE,
    })

    const result = await pod.executor().executeTaskWorldPi(pod.request, confirm)

    // #365: the daemon said "No such image: goppi-pi@sha256:…"; the answer keeps only its class.
    expect(result).toEqual({
      kind: "unavailable",
      code: "DOCKER_UNAVAILABLE",
      retryable: false,
      detail: "CANDIDATE_CREATE_IMAGE_MISSING",
    })
    expect(JSON.stringify(result)).not.toContain("sha256")
    const snapshot = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
    expect(snapshot?.receipt?.termination_reason).toBe("interrupted_before_start")
  }, 30_000)

  it("keeps the refusal code as the detail while a refused gateway create's conclusion is pending", async () => {
    // The ledger collector runs from the gateway image too, so the conclusion cannot finish yet.
    const pod = await podFixture({ collector: "ok", removeImageBeforeCreate: GATEWAY_IMAGE })

    await expect(pod.executor().executeTaskWorldPi(pod.request, confirm)).resolves.toEqual({
      kind: "unavailable",
      code: "CONCLUSION_PENDING",
      retryable: true,
      detail: "DOCKER_UNAVAILABLE",
    })
    expect(
      (await pod.fake.calls()).some((call) => call.argv.includes("dev.goppi.role=candidate")),
    ).toBe(false)
  }, 30_000)

  it("recovers after a nonmatching precreate check that could not create a candidate", async () => {
    const pod = await podFixture({ collector: "ok" })
    const owner = podEntry(pod, (store) => ({
      ...store,
      persistTaskWorldPiRecord: async (attemptId, record) => {
        await store.persistTaskWorldPiRecord(attemptId, record)
        if (record.schema === "goppi.task_world_pi_precreate_checked.v1")
          throw new ProjectError("ATOMIC_WRITE_FAILED", { artifact: "after-12" })
      },
    }))
    await owner.executeTaskWorldPi(pod.request, {
      confirmBinding: () => false,
      gatewayEnvironment: {},
    })
    const before = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
    expect(before?.pod?.precreateCheck?.status).toBe("binding_unconfirmed")
    expect(before?.container).toBeNull()
    expect(before?.receipt).toBeNull()
    await rewriteOwner(pod, { pid: UNALLOCATABLE_PID })

    await expect(pod.executor().recoverTaskWorldPi(pod.attemptId)).resolves.toMatchObject({
      kind: "recovered",
      receipt: { termination_reason: "interrupted_before_start" },
      cleanup: "removed",
    })
    expect(
      (await pod.fake.calls()).some((call) => call.argv.includes("dev.goppi.role=candidate")),
    ).toBe(false)
  }, 30_000)

  it("clears an unrecorded gateway uncertainty after finding it stopped by name", async () => {
    const pod = await podFixture({ collector: "ok", killParentAfterGatewayCreate: true })
    await runOwnerUntilKilled(pod)
    const before = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
    expect(before?.pod?.gateway).toBeNull()
    const gateway = Object.entries((await pod.fake.state()).containers).find(
      ([, container]) => container.role === "gateway",
    )
    if (gateway === undefined) throw new Error("fixture gateway is missing")
    expect(gateway[1].running).toBe(false)
    const failing = podEntry(pod, (store) => ({
      ...store,
      persistTaskWorldPiRecord: async (attemptId, record) => {
        if (record.schema === "goppi.task_world_pi_gateway_created.v1")
          throw new ProjectError("ATOMIC_WRITE_FAILED", { artifact: "before-07" })
        return store.persistTaskWorldPiRecord(attemptId, record)
      },
    }))

    await expect(failing.recoverTaskWorldPi(pod.attemptId)).resolves.toEqual({
      kind: "unavailable",
      code: "CONCLUSION_PENDING",
      retryable: true,
      detail: "ATOMIC_WRITE_FAILED",
    })
    expect((await pod.fake.state()).containers[gateway[0]]?.running).toBe(false)
  }, 30_000)

  it("performs no first resource mutation when the post-00 journal re-read refuses", async () => {
    const pod = await podFixture({ collector: "ok" })
    const guarded = podEntry(pod, (store) => ({
      ...store,
      confirmFirstMutation: async () => false,
    }))
    expect(await guarded.executeTaskWorldPi(pod.request, confirm)).toEqual({
      kind: "unavailable",
      code: "ATTEMPT_IN_PROGRESS",
      retryable: true,
    })
    const calls = await pod.fake.calls()
    expect(calls.some((call) => call.argv[0] === "volume" || call.argv[0] === "create")).toBe(false)
    expect(await readdir(pod.journal)).toEqual(["00-reserved.json", "01-owner-pid-namespace.json"])
  })

  it.each([
    ["live", {}, "OWNER_ALIVE", true],
    ["foreign", { hostname: "goppi-other-host" }, "FOREIGN_OWNER", false],
  ] as const)(
    "refuses a pre-lock %s v5 owner without publishing a recovery generation",
    async (_state, ownerChange, code, retryable) => {
      const pod = await podFixture({ collector: "ok" })
      const guarded = podEntry(pod, (store) => ({
        ...store,
        confirmFirstMutation: async () => false,
      }))
      expect(await guarded.executeTaskWorldPi(pod.request, confirm)).toMatchObject({
        kind: "unavailable",
      })
      if (Object.keys(ownerChange).length > 0) await rewriteOwner(pod, ownerChange)
      const entries = await readdir(pod.journal)
      const calls = (await pod.fake.calls()).length

      await expect(pod.executor().recoverTaskWorldPi(pod.attemptId)).resolves.toEqual({
        kind: "unavailable",
        code,
        retryable,
      })
      expect(await readdir(pod.journal)).toEqual(entries)
      expect((await pod.fake.calls()).length).toBe(calls)
    },
  )

  it("rechecks exact identity when 00 changes between envelope and snapshot reads", async () => {
    const pod = await podFixture({ collector: "ok" })
    const reserved = podEntry(pod, (store) => ({
      ...store,
      confirmFirstMutation: async () => false,
    }))
    expect(await reserved.executeTaskWorldPi(pod.request, confirm)).toMatchObject({
      kind: "unavailable",
    })
    await rewriteOwner(pod, { pid: UNALLOCATABLE_PID })
    let changed = false
    const guarded = podEntry(pod, (store) => ({
      ...store,
      readReservationEnvelope: async (attemptId) => {
        const envelope = await store.readReservationEnvelope(attemptId)
        await rewriteReservationEnvelope(pod, (stored) => ({
          ...stored,
          reservation: {
            ...(stored["reservation"] as Record<string, unknown>),
            owner: {
              ...((stored["reservation"] as Record<string, unknown>)["owner"] as object),
              instance_id: "between-reads-replacement",
            },
          },
        }))
        changed = true
        return envelope
      },
    }))
    const calls = (await pod.fake.calls()).length

    await expect(guarded.recoverTaskWorldPi(pod.attemptId)).resolves.toEqual({
      kind: "unavailable",
      code: "STORAGE_FAILED",
      retryable: true,
    })
    expect(changed).toBe(true)
    expect((await pod.fake.calls()).length).toBe(calls)
    expect((await readdir(pod.journal)).sort()).toEqual([
      "00-reserved.json",
      "01-owner-pid-namespace.json",
      "recovery-00000000-released.json",
      "recovery-00000000-reserved.json",
    ])
  }, 30_000)

  it("does not contact Docker when owner scope changes after the recovery lock", async () => {
    const pod = await podFixture({ collector: "ok" })
    expect(await pod.executor().executeTaskWorldPi(pod.request, confirm)).toMatchObject({
      kind: "observed",
      cleanup: "removed",
    })
    await rm(join(pod.journal, "52-volume-removed.json"))
    await rm(join(pod.journal, "60-task-world-pi-observation.json"))
    await rewriteOwner(pod, { pid: UNALLOCATABLE_PID })
    const ownerScopePath = join(pod.journal, "01-owner-pid-namespace.json")
    const guarded = podEntry(pod, (store) => ({
      ...store,
      reserveRecovery: async (attemptId) => {
        const result = await store.reserveRecovery(attemptId)
        if (result === "reserved") await writeFile(ownerScopePath, "{broken\n", { mode: 0o600 })
        return result
      },
    }))
    const calls = (await pod.fake.calls()).length

    await expect(guarded.recoverTaskWorldPi(pod.attemptId)).resolves.toMatchObject({
      kind: "unavailable",
      code: "OWNER_ALIVE",
      retryable: true,
    })
    expect((await pod.fake.calls()).length).toBe(calls)
    const entries = await readdir(pod.journal)
    expect(entries).toContain("recovery-00000000-reserved.json")
    expect(entries).not.toContain("recovery-00000000-released.json")
  }, 30_000)

  it("keeps a missing 60 absent after a direct replacement with an unbound reservation", async () => {
    const pod = await podFixture({ collector: "ok" })
    expect(await pod.executor().executeTaskWorldPi(pod.request, confirm)).toMatchObject({
      kind: "observed",
      cleanup: "removed",
    })
    const reservationPath = join(pod.journal, "00-reserved.json")
    const stored = JSON.parse(await readFile(reservationPath, "utf8")) as Record<string, unknown>
    const reservation = stored["reservation"] as Record<string, unknown>
    await writeFile(
      reservationPath,
      `${canonicalJson({
        ...reservation,
        owner: { ...(reservation["owner"] as object), pid: UNALLOCATABLE_PID },
      })}\n`,
    )
    await rm(join(pod.journal, "60-task-world-pi-observation.json"))
    const calls = (await pod.fake.calls()).length
    const entries = await readdir(pod.journal)
    expect(await pod.executor().recoverTaskWorldPi(pod.attemptId)).toMatchObject({
      kind: "recorded",
      cleanup: "removed",
    })
    expect((await pod.fake.calls()).length).toBe(calls)
    expect(await readdir(pod.journal)).toEqual(entries)
    expect(
      await (await openDockerAttemptReader(pod.projectRoot)).readTaskWorldPiObservation(
        pod.attemptId,
      ),
    ).toBeNull()
  }, 30_000)

  it.each(["unbound", "bound_without_executable", "bound_with_session"] as const)(
    "promotes a complete terminal-only %s journal and cleans only with a bound session",
    async (mode) => {
      const pod = await podFixture({ collector: "ok" })
      expect(await pod.executor().executeTaskWorldPi(pod.request, confirm)).toMatchObject({
        kind: "observed",
        cleanup: "removed",
      })
      await makeTerminalOnly(pod, { unbound: mode === "unbound", ledger: true })
      const before = (await pod.fake.calls()).length
      const executor =
        mode === "bound_without_executable"
          ? createLocalDockerExecutor({
              projectRoot: pod.projectRoot,
              workspaceRoot: pod.workspaceRoot,
              dockerExecutable: join(pod.root, "missing-docker"),
            })
          : pod.executor()
      const entriesBeforeRecovery = await readdir(pod.journal)
      if (mode === "unbound") {
        expect(await executor.recoverTaskWorldPi(pod.attemptId)).toEqual({
          kind: "unavailable",
          code: "OWNER_ALIVE",
          retryable: true,
        })
        expect((await pod.fake.calls()).length).toBe(before)
        expect(await readdir(pod.journal)).toEqual(entriesBeforeRecovery)
        return
      }
      expect(await executor.recoverTaskWorldPi(pod.attemptId)).toMatchObject({
        kind: mode === "bound_with_session" ? "recorded" : "recovered",
        receipt: { termination_reason: "completed", exit_code: 0 },
        cleanup: mode === "bound_with_session" ? "removed" : "pending",
      })
      if (mode === "bound_with_session")
        expect((await pod.fake.calls()).length).toBeGreaterThan(before)
      else expect((await pod.fake.calls()).length).toBe(before)
      const entries = await readdir(pod.journal)
      expect(entries).toEqual(
        expect.arrayContaining([
          "30-terminal-observed.json",
          "40-receipt-persisted.json",
          "45-gateway-terminal.json",
          "46-gateway-ledger.json",
          "receipt.json",
        ]),
      )
      const cleanup = [
        "50-container-cleaned.json",
        "51-gateway-cleaned.json",
        "52-volume-removed.json",
      ]
      if (mode === "bound_with_session") expect(entries).toEqual(expect.arrayContaining(cleanup))
      else expect(entries).not.toEqual(expect.arrayContaining(cleanup))
    },
    30_000,
  )

  it("promotes the terminal receipt added under the lock even when Docker is unavailable", async () => {
    const pod = await podFixture({ collector: "ok" })
    expect(await pod.executor().executeTaskWorldPi(pod.request, confirm)).toMatchObject({
      kind: "observed",
      cleanup: "removed",
    })
    const ledgerPath = join(pod.journal, "46-gateway-ledger.json")
    const ledger = await readFile(ledgerPath)
    await makeTerminalOnly(pod, { unbound: false, ledger: false })
    expect(
      (await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId))?.pod?.ledger,
    ).toBeNull()
    const guarded = podEntry(
      pod,
      (store) => ({
        ...store,
        reserveRecovery: async (attemptId) => {
          const reserved = await store.reserveRecovery(attemptId)
          if (reserved === "reserved") await writeFile(ledgerPath, ledger, { mode: 0o600 })
          return reserved
        },
      }),
      null,
    )
    const beforeCalls = (await pod.fake.calls()).length

    await expect(guarded.recoverTaskWorldPi(pod.attemptId)).resolves.toMatchObject({
      kind: "recovered",
      receipt: { termination_reason: "completed" },
      cleanup: "pending",
    })
    expect(await readdir(pod.journal)).toContain("receipt.json")
    expect((await pod.fake.calls()).length).toBe(beforeCalls)
  }, 30_000)

  it("promotes a terminal receipt but refuses Docker cleanup after the locked Engine retargets", async () => {
    const pod = await podFixture({ collector: "ok" })
    expect(await pod.executor().executeTaskWorldPi(pod.request, confirm)).toMatchObject({
      kind: "observed",
      cleanup: "removed",
    })
    await makeTerminalOnly(pod, { unbound: false, ledger: true })
    await pod.fake.configure({
      retargetEngineWhenJournalHas: "recovery-00000000-reserved.json",
    })
    const beforeCalls = (await pod.fake.calls()).length

    await expect(pod.executor().recoverTaskWorldPi(pod.attemptId)).resolves.toEqual({
      kind: "unavailable",
      code: "DOCKER_UNAVAILABLE",
      retryable: true,
    })
    const entries = await readdir(pod.journal)
    expect(entries).toContain("receipt.json")
    expect(entries).not.toEqual(
      expect.arrayContaining(["50-container-cleaned.json", "51-gateway-cleaned.json"]),
    )
    expect((await pod.fake.calls()).length).toBe(beforeCalls)
  }, 30_000)

  it("does not promote a terminal-only journal when its owner becomes live under the lock", async () => {
    const pod = await podFixture({ collector: "ok" })
    expect(await pod.executor().executeTaskWorldPi(pod.request, confirm)).toMatchObject({
      kind: "observed",
      cleanup: "removed",
    })
    await makeTerminalOnly(pod, { unbound: false, ledger: true })
    const originalKill = process.kill
    let locked = false
    vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid !== UNALLOCATABLE_PID) return originalKill(pid, signal)
      if (locked) return true
      throw Object.assign(new Error("owner is gone"), { code: "ESRCH" })
    })
    const guarded = podEntry(pod, (store) => ({
      ...store,
      reserveRecovery: async (attemptId) => {
        const result = await store.reserveRecovery(attemptId)
        locked = result === "reserved"
        return result
      },
    }))
    const calls = (await pod.fake.calls()).length

    await expect(guarded.recoverTaskWorldPi(pod.attemptId)).resolves.toEqual({
      kind: "unavailable",
      code: "OWNER_ALIVE",
      retryable: true,
    })
    expect(locked).toBe(true)
    expect((await pod.fake.calls()).length).toBe(calls)
    expect(await readdir(pod.journal)).not.toContain("receipt.json")
  }, 30_000)

  it.each(["before_publication", "after_publication"] as const)(
    "does not enter Docker fallback when terminal receipt promotion fails %s",
    async (stage) => {
      const pod = await podFixture({ collector: "ok" })
      expect(await pod.executor().executeTaskWorldPi(pod.request, confirm)).toMatchObject({
        kind: "observed",
        cleanup: "removed",
      })
      await makeTerminalOnly(pod, { unbound: false, ledger: true })
      const beforeEntries = await readdir(pod.journal)
      const calls = (await pod.fake.calls()).length
      const failing = podEntry(pod, (store) => ({
        ...store,
        persistReceipt: async (attemptId, receipt) => {
          if (stage === "after_publication") await store.persistReceipt(attemptId, receipt)
          throw new ProjectError("ATOMIC_WRITE_FAILED", { artifact: "receipt" })
        },
      }))

      await expect(failing.recoverTaskWorldPi(pod.attemptId)).resolves.toMatchObject({
        kind: "unavailable",
        code: "STORAGE_FAILED",
        retryable: true,
      })
      expect((await pod.fake.calls()).length).toBe(calls)
      const added = (await readdir(pod.journal))
        .filter((entry) => !beforeEntries.includes(entry))
        .sort()
      expect(added).toEqual(
        stage === "before_publication"
          ? ["recovery-00000000-released.json", "recovery-00000000-reserved.json"]
          : [
              "40-receipt-persisted.json",
              "receipt.json",
              "recovery-00000000-released.json",
              "recovery-00000000-reserved.json",
            ],
      )
      if (stage === "after_publication")
        await expect(pod.executor().recoverTaskWorldPi(pod.attemptId)).resolves.toMatchObject({
          kind: "recorded",
          cleanup: "removed",
        })
    },
    30_000,
  )

  it("does not mutate an incomplete unbound terminal predecessor", async () => {
    const pod = await podFixture({ collector: "ok" })
    expect(await pod.executor().executeTaskWorldPi(pod.request, confirm)).toMatchObject({
      kind: "observed",
      cleanup: "removed",
    })
    await makeTerminalOnly(pod, { unbound: true, ledger: false })
    const calls = (await pod.fake.calls()).length
    const entries = await readdir(pod.journal)
    // An unbound journal has no daemon to ask, so the runtime refuses it before any owner check,
    // not retryably; `task recover` refuses such a journal one step earlier.
    expect(await pod.executor().recoverTaskWorldPi(pod.attemptId)).toEqual({
      kind: "unavailable",
      code: "DOCKER_UNAVAILABLE",
      retryable: false,
      detail: "DOCKER_DAEMON_BINDING_MISSING",
    })
    expect((await pod.fake.calls()).length).toBe(calls)
    expect(await readdir(pod.journal)).toEqual(entries)
  }, 30_000)

  it("refuses after reservation when the workspace changes before the volume (R1)", async () => {
    const pod = await podFixture({ collector: "ok", mutateOnImageInspect: 4 })
    expect(await pod.executor().executeTaskWorldPi(pod.request, confirm)).toEqual({
      kind: "unavailable",
      code: "WORKSPACE_SOURCE_INVALID",
      retryable: false,
    })
    const journal = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
    expect(journal?.receipt?.termination_reason).toBe("interrupted_before_start")
    expect(journal?.pod).toMatchObject({
      volume: null,
      gateway: null,
      ledger: null,
      gatewayCleanup: {
        container_id: null,
        disposition: "not_created",
        ownership: "absent",
        source: "cleanup",
      },
      volumeRemoval: { state: "not_created" },
    })
    expect(journal?.cleanup).toBe("removed")
    const calls = await pod.fake.calls()
    expect(calls.some((call) => call.argv[0] === "create" || call.argv[1] === "create")).toBe(false)
    expect(startsOf(calls)).toEqual([])
  })

  it("bounds an unanswered binding recheck and never creates the candidate", async () => {
    const pod = await podFixture({ collector: "ok" }, { dockerCliTimeoutMs: 1_000 })
    let observed: AbortSignal | undefined
    let asked = 0
    let abandoned = Number.POSITIVE_INFINITY
    const result = await pod.executor().executeTaskWorldPi(pod.request, {
      gatewayEnvironment: {},
      confirmBinding: (signal) => {
        observed = signal
        asked = performance.now()
        signal.addEventListener("abort", () => {
          abandoned = performance.now()
        })
        return new Promise<boolean>(() => undefined)
      },
    })
    expect(result).toEqual({
      kind: "unavailable",
      code: "INPUT_BINDING_MISMATCH",
      retryable: false,
    })
    expect(observed?.aborted).toBe(true)
    // The wait is bounded by the request's 1 s CLI timeout, not by this test's deadline.
    expect(abandoned - asked).toBeLessThan(5_000)
    const journal = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
    expect(journal?.pod?.precreateCheck).toEqual({
      schema: "goppi.task_world_pi_precreate_checked.v1",
      status: "binding_unconfirmed",
      binding_check: "caller_timeout",
    })
    expect(journal?.container).toBeNull()
    expect(journal?.cleanup).toBe("removed")
    const calls = await pod.fake.calls()
    expect(calls.some((call) => call.argv.includes("dev.goppi.role=candidate"))).toBe(false)
    expect(startsOf(calls).map((start) => start.kind)).toEqual(["gateway", "collector"])
  }, 30_000)

  it("stops waiting for the binding recheck when the caller aborts", async () => {
    const pod = await podFixture({ collector: "ok" })
    const controller = new AbortController()
    const result = await pod.executor().executeTaskWorldPi(pod.request, {
      signal: controller.signal,
      gatewayEnvironment: {},
      confirmBinding: () => {
        controller.abort()
        return new Promise<boolean>(() => undefined)
      },
    })
    expect(result).toEqual({ kind: "unavailable", code: "ABORTED", retryable: false })
    const journal = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
    expect(journal?.pod?.precreateCheck?.binding_check).toBe("caller_aborted")
    expect(journal?.container).toBeNull()
    expect(journal?.cleanup).toBe("removed")
  }, 30_000)

  it("seals a deterministic ledger failure and retains the volume for the operator", async () => {
    const pod = await podFixture({ collector: "unsupported" })
    const executor = pod.executor()
    expect(await executor.executeTaskWorldPi(pod.request, confirm)).toMatchObject({
      kind: "observed",
      receipt: { termination_reason: "completed" },
      cleanup: "retained_for_operator",
    })
    const journal = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
    expect(journal?.pod).toMatchObject({
      ledger: { status: "unavailable", reason: "ledger_unreadable", text: null },
      volumeRemoval: { state: "retained_for_operator" },
    })
    expect(journal?.cleanup).toBe("retained_for_operator")
    expect(Object.keys((await pod.fake.state()).volumes)).toHaveLength(1)
    const before = (await pod.fake.calls()).length
    expect(await executor.recoverTaskWorldPi(pod.attemptId)).toMatchObject({
      kind: "recorded",
      cleanup: "retained_for_operator",
    })
    // A terminal disposition is not retried: no further Docker call is made.
    expect((await pod.fake.calls()).length).toBe(before)
  }, 30_000)

  it("cleans a renamed gateway under label ownership instead of stalling", async () => {
    const pod = await podFixture({ collector: "ok", renameGatewayOnStart: true })
    expect(await pod.executor().executeTaskWorldPi(pod.request, confirm)).toMatchObject({
      kind: "observed",
      cleanup: "removed",
    })
    const journal = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
    expect(journal?.pod).toMatchObject({
      gatewayTerminal: {
        state: "killed",
        ownership: "labels_only",
        end_disposition: "observed_stopped",
      },
      gatewayCleanup: {
        disposition: "removed_now",
        ownership: "labels_only",
        source: "cleanup",
      },
    })
    expectNoDockerResidue(await pod.fake.state())
  }, 30_000)

  it("records an rm race as already missing without inheriting terminal ownership", async () => {
    const pod = await podFixture({ collector: "ok", removeRaceMissing: ["gateway"] })
    const raced = await pod.executor().executeTaskWorldPi(pod.request, confirm)
    expect(raced).toMatchObject({ kind: "observed", cleanup: "removed" })
    const journal = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
    expect(journal?.cleanup).toBe("removed")
    expect(journal?.pod?.gatewayTerminal).toMatchObject({
      end_disposition: "observed_stopped",
      ownership: "exact",
    })
    expect(journal?.pod?.gatewayCleanup).toEqual({
      schema: "goppi.task_world_pi_gateway_cleaned.v2",
      container_id: expect.any(String),
      disposition: "already_missing",
      ownership: "absent",
      source: "cleanup",
    })
  }, 30_000)

  it("keeps an owner killed at candidate creation unresolved without a durable candidate ID", async () => {
    const pod = await podFixture({ collector: "create_fail", killParentOnCandidateCreate: true })
    const requestPath = join(pod.root, "request.json")
    await writeFile(requestPath, JSON.stringify(pod.request), { mode: 0o600 })
    const worker = fork(
      new URL("../integration/task-world-pi-attempt-worker.ts", import.meta.url),
      [pod.projectRoot, pod.workspaceRoot, pod.fake.executable, requestPath],
      { execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "ignore", "ipc"] },
    )
    registerPiFlowWorker(worker)
    await waitForMessage(worker, "ready")
    worker.send({ type: "start" })
    await new Promise<void>((resolveExit) => worker.once("exit", () => resolveExit()))
    const ownerCalls = (await pod.fake.calls()).length
    const executor = pod.executor()

    // The journal cannot distinguish a create that never ran from a created-and-renamed candidate.
    expect(await executor.recoverTaskWorldPi(pod.attemptId)).toEqual({
      kind: "unavailable",
      code: "STOP_UNCONFIRMED",
      retryable: true,
      detail: "DOCKER_UNAVAILABLE",
    })
    const reader = await openDockerAttemptReader(pod.projectRoot)
    const pending = await reader.inspect(pod.attemptId)
    expect(pending?.startIntended).toBe(false)
    expect(pending?.terminalObserved).toBeNull()
    expect(pending?.pod?.gatewayTerminal).toBeNull()
    expect(pending?.pod?.ledger).toBeNull()
    expect(pending?.receipt).toBeNull()

    await pod.fake.configure({ collector: "ok" })
    expect(await executor.recoverTaskWorldPi(pod.attemptId)).toMatchObject({
      kind: "unavailable",
      code: "STOP_UNCONFIRMED",
      retryable: true,
    })
    const calls = await pod.fake.calls()
    const recoveryStarts = startsOf(calls.slice(ownerCalls))
    expect(recoveryStarts).toEqual([])
    expect(startsOf(calls).filter((start) => start.kind === "gateway")).toHaveLength(1)
    expect(startsOf(calls).filter((start) => start.kind === "candidate")).toHaveLength(0)
  }, 30_000)
})

async function makeTerminalOnly(
  pod: Awaited<ReturnType<typeof podFixture>>,
  input: Readonly<{ unbound: boolean; ledger: boolean }>,
): Promise<void> {
  for (const artifact of [
    "receipt.json",
    "40-receipt-persisted.json",
    "50-container-cleaned.json",
    "51-gateway-cleaned.json",
    "52-volume-removed.json",
    "60-task-world-pi-observation.json",
    ...(input.ledger ? [] : ["46-gateway-ledger.json"]),
  ])
    await rm(join(pod.journal, artifact))
  if (!input.unbound) {
    await rewriteOwner(pod, { pid: UNALLOCATABLE_PID })
    return
  }
  const path = join(pod.journal, "00-reserved.json")
  const previousReservationText = await readFile(path, "utf8")
  const stored = JSON.parse(previousReservationText) as Record<string, unknown>
  const reservation = stored["reservation"] as Record<string, unknown>
  await writeFile(
    path,
    `${canonicalJson({
      ...reservation,
      owner: { ...(reservation["owner"] as object), pid: UNALLOCATABLE_PID },
    })}\n`,
  )
  // Direct replacement intentionally leaves the sidecar bound to the old bytes and is read-only.
}
