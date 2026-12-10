import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { lstatSync } from "node:fs"
import { readdir, readFile, rm, writeFile } from "node:fs/promises"
import { hostname } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { ProjectError } from "../../src/project/errors.js"
import { createLocalDockerExecutor } from "../../src/runtime/docker-executor.js"
import { type DockerAttemptStore, openDockerAttemptReader } from "../../src/runtime/docker-store.js"
import type { FakeDockerPiCall, FakeDockerPiConfig } from "./fake-docker-pi.js"
import {
  CANDIDATE_IMAGE,
  cleanupPiFlowFixtures,
  confirm,
  expectNoDockerResidue,
  GATEWAY_IMAGE,
  podEntry,
  podFixture,
  rewriteOwner,
  rewriteReservationEnvelope,
  runOwnerUntilKilled,
  sha256,
  startsOf,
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

// One of three files of the fake Docker Pi pod flow (with task-world-pi-flow and
// task-world-pi-flow-candidate-output), kept apart so Vitest's file shards can run them at once
// (docs/LOCAL_CI.md). A test that drives a whole pod flow carries 30_000; podFixture says why.
describeFlow("v5 Pi pod conclusion and recovery honesty (fake Docker CLI)", () => {
  it("reports a pending conclusion after a started candidate's stop, then concludes it once its owner is gone", async () => {
    const pod = await podFixture({ collector: "create_fail" })
    expect(await pod.executor().executeTaskWorldPi(pod.request, confirm)).toEqual({
      kind: "unavailable",
      code: "CONCLUSION_PENDING",
      retryable: true,
      detail: "LEDGER_COLLECTOR_CREATE_UNAVAILABLE",
    })
    const reader = await openDockerAttemptReader(pod.projectRoot)
    const pending = await reader.inspect(pod.attemptId)
    expect(pending?.startIntended).toBe(true)
    expect(pending?.terminalObserved?.termination_reason).toBe("completed")
    expect(pending?.pod?.gatewayTerminal).toMatchObject({ state: "killed" })
    expect(pending?.pod?.ledger).toBeNull()
    expect(pending?.receipt).toBeNull()
    await rewriteOwner(pod, { pid: UNALLOCATABLE_PID })
    await pod.fake.configure({ collector: "ok" })
    expect(await pod.executor().recoverTaskWorldPi(pod.attemptId)).toMatchObject({
      kind: "recovered",
      receipt: { termination_reason: "completed", exit_code: 0 },
      cleanup: "removed",
    })
    const starts = startsOf(await pod.fake.calls())
    expect(starts.filter((start) => start.kind === "gateway")).toHaveLength(1)
    expect(starts.filter((start) => start.kind === "candidate")).toHaveLength(1)
    expectNoDockerResidue(await pod.fake.state())
  }, 30_000)

  it("reports an unconfirmed stop while the gateway may still run, in the owner and in recovery", async () => {
    // The gateway survives both its kill and its removal, so its end cannot be observed.
    const pod = await podFixture({
      collector: "ok",
      failKill: ["gateway"],
      failRemove: ["gateway"],
    })
    const unconfirmed = {
      kind: "unavailable",
      code: "STOP_UNCONFIRMED",
      retryable: true,
      detail: "GATEWAY_END_UNCONFIRMED",
    }
    expect(await pod.executor().executeTaskWorldPi(pod.request, confirm)).toEqual(unconfirmed)
    const reader = await openDockerAttemptReader(pod.projectRoot)
    const pending = await reader.inspect(pod.attemptId)
    expect(pending?.terminalObserved?.termination_reason).toBe("completed")
    expect(pending?.pod?.gatewayTerminal).toBeNull()
    expect(
      Object.values((await pod.fake.state()).containers).some(
        (container) => container.role === "gateway" && container.running,
      ),
    ).toBe(true)
    await rewriteOwner(pod, { pid: UNALLOCATABLE_PID })
    expect(await pod.executor().recoverTaskWorldPi(pod.attemptId)).toEqual(unconfirmed)
    // A recovery lock that cannot be released does not hide that the gateway may still run.
    const unreleased = podEntry(pod, (store) => ({
      ...store,
      releaseRecovery: async (attemptId) => {
        await store.releaseRecovery(attemptId)
        throw new ProjectError("ATOMIC_WRITE_FAILED", { artifact: "recovery" })
      },
    }))
    expect(await unreleased.recoverTaskWorldPi(pod.attemptId)).toEqual({
      ...unconfirmed,
      detail: "RECOVERY_RELEASE_FAILED",
    })
    const noDocker = createLocalDockerExecutor({
      projectRoot: pod.projectRoot,
      workspaceRoot: pod.workspaceRoot,
      dockerExecutable: join(pod.root, "missing-docker"),
    })
    expect(await noDocker.recoverTaskWorldPi(pod.attemptId)).toEqual({
      ...unconfirmed,
      detail: "DOCKER_EXECUTABLE_UNAVAILABLE",
    })
    await pod.fake.configure({ failKill: [], failRemove: [] })
    expect(await pod.executor().recoverTaskWorldPi(pod.attemptId)).toMatchObject({
      kind: "recovered",
      receipt: { termination_reason: "completed" },
      cleanup: "removed",
    })
    expect((await reader.inspect(pod.attemptId))?.pod?.gatewayTerminal).toMatchObject({
      state: "killed",
    })
    expectNoDockerResidue(await pod.fake.state())
  }, 30_000)

  it("reports an unconfirmed stop when a recovered candidate survives its kill and removal", async () => {
    const pod = await podFixture({
      collector: "ok",
      killParentOnCandidateStart: true,
      failKill: ["candidate"],
      failRemove: ["candidate"],
    })
    await runOwnerUntilKilled(pod)
    // The owner died with its candidate running, and its kill and removal now fail.
    expect(await pod.executor().recoverTaskWorldPi(pod.attemptId)).toEqual({
      kind: "unavailable",
      code: "STOP_UNCONFIRMED",
      retryable: true,
      detail: "CANDIDATE_END_UNCONFIRMED",
    })
    const reader = await openDockerAttemptReader(pod.projectRoot)
    const pending = await reader.inspect(pod.attemptId)
    expect(pending?.startIntended).toBe(true)
    expect(pending?.terminalObserved).toBeNull()
    await pod.fake.configure({ failKill: [], failRemove: [] })
    expect(await pod.executor().recoverTaskWorldPi(pod.attemptId)).toMatchObject({
      kind: "recovered",
      receipt: { termination_reason: "outcome_unknown_after_start", exit_code: 137 },
      cleanup: "removed",
    })
    const starts = startsOf(await pod.fake.calls())
    expect(starts.filter((start) => start.kind === "gateway")).toHaveLength(1)
    expect(starts.filter((start) => start.kind === "candidate")).toHaveLength(1)
    expectNoDockerResidue(await pod.fake.state())
  }, 30_000)

  it("leaves the pod unconcluded while a never-started candidate cannot be removed, then ends it", async () => {
    // The candidate's start call outlives its deadline before Docker starts it.
    const pod = await podFixture(
      { collector: "ok", startDelayMs: 3_000, failRemove: ["candidate"] },
      { workloadTimeoutMs: 1_000 },
    )
    expect(await pod.executor().executeTaskWorldPi(pod.request, confirm)).toEqual({
      kind: "unavailable",
      code: "STOP_UNCONFIRMED",
      retryable: true,
      detail: "CANDIDATE_END_UNCONFIRMED",
    })
    const reader = await openDockerAttemptReader(pod.projectRoot)
    const journal = await reader.inspect(pod.attemptId)
    expect(journal?.startIntended).toBe(true)
    expect(journal?.terminalObserved).toBeNull()
    expect(journal?.receipt).toBeNull()
    // Once its owner is gone, recovery removes the never-started candidate before `30`.
    await rewriteOwner(pod, { pid: UNALLOCATABLE_PID })
    await pod.fake.configure({ failRemove: [] })
    const before = (await pod.fake.calls()).length
    expect(await pod.executor().recoverTaskWorldPi(pod.attemptId)).toMatchObject({
      kind: "recovered",
      receipt: { termination_reason: "outcome_unknown_after_start", observed_started_at: null },
      cleanup: "removed",
    })
    const removal = (await pod.fake.calls()).slice(before).find((call) => call.argv[1] === "rm")
    expect(removal?.journal).not.toContain("30-terminal-observed.json")
    expectNoDockerResidue(await pod.fake.state())
  }, 30_000)

  it("keeps a refusal before the candidate start as the detail of a pending conclusion", async () => {
    const pod = await podFixture({ collector: "create_fail" })
    expect(
      await pod
        .executor()
        .executeTaskWorldPi(pod.request, { confirmBinding: () => false, gatewayEnvironment: {} }),
    ).toEqual({
      kind: "unavailable",
      code: "CONCLUSION_PENDING",
      retryable: true,
      detail: "INPUT_BINDING_MISMATCH",
    })
    const journal = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
    expect(journal?.startIntended).toBe(false)
    expect(journal?.pod?.precreateCheck?.binding_check).toBe("caller_rejected")
    expect(journal?.pod?.gatewayTerminal).toMatchObject({ state: "killed" })
    expect(journal?.receipt).toBeNull()
  }, 30_000)

  it("reports an unpublished delta and publishes the same delta once its owner is gone", async () => {
    const after = "export const state = 'fixed'\n"
    const pod = await podFixture({
      collector: "ok",
      candidateWrite: { path: "src/state.js", content: after },
    })
    const failing = () =>
      podEntry(pod, (store) => ({
        ...store,
        persistTaskWorldPiObservation: async () => {
          throw new ProjectError("ATOMIC_WRITE_FAILED", { artifact: "60" })
        },
      }))
    const unpublished = {
      kind: "unavailable",
      code: "CONCLUSION_PENDING",
      retryable: true,
      detail: "OBSERVATION_ATOMIC_WRITE_FAILED",
    }
    expect(await failing().executeTaskWorldPi(pod.request, confirm)).toEqual(unpublished)
    const reader = await openDockerAttemptReader(pod.projectRoot)
    const concluded = await reader.inspect(pod.attemptId)
    expect(concluded?.receipt?.termination_reason).toBe("completed")
    expect(concluded?.cleanup).toBe("removed")
    expect(await reader.readTaskWorldPiObservation(pod.attemptId)).toBeNull()
    expectNoDockerResidue(await pod.fake.state())
    await rewriteOwner(pod, { pid: UNALLOCATABLE_PID })
    // Recovery reports the same unpublished delta and releases its lock for the next one.
    expect(await failing().recoverTaskWorldPi(pod.attemptId)).toEqual(unpublished)
    expect(await reader.readTaskWorldPiObservation(pod.attemptId)).toBeNull()
    expect(await readdir(pod.journal)).toEqual(
      expect.arrayContaining(["recovery-00000000-released.json"]),
    )
    expect(await pod.executor().recoverTaskWorldPi(pod.attemptId)).toEqual({
      kind: "recorded",
      receipt: concluded?.receipt,
      output_available: false,
      cleanup: "removed",
    })
    expect(await reader.readTaskWorldPiObservation(pod.attemptId)).toMatchObject({
      receipt_digest: concluded?.receipt?.content_digest,
      ledger_digest: concluded?.pod?.ledger?.content_digest,
      workspace_identity: "unchanged",
      changes: [{ path: "src/state.js", operation: "modify", after: { sha256: sha256(after) } }],
      scope: "within_allowed_paths",
    })
  }, 30_000)

  it("does not retry over an existing delta that fails verification", async () => {
    const pod = await podFixture({ collector: "ok" })
    expect(await pod.executor().executeTaskWorldPi(pod.request, confirm)).toMatchObject({
      kind: "observed",
      cleanup: "removed",
    })
    const path = join(pod.journal, "60-task-world-pi-observation.json")
    const observation = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>
    await writeFile(path, `${canonicalJson({ ...observation, scope: "scope_violation" })}\n`)
    await rewriteOwner(pod, { pid: UNALLOCATABLE_PID })
    const calls = (await pod.fake.calls()).length
    const entries = await readdir(pod.journal)
    expect(await pod.executor().recoverTaskWorldPi(pod.attemptId)).toEqual({
      kind: "unavailable",
      code: "STORAGE_FAILED",
      retryable: false,
      detail: "TASK_WORLD_PI_OBSERVATION_INVALID",
    })
    expect((await pod.fake.calls()).length).toBe(calls)
    expect(await readdir(pod.journal)).toEqual(entries)
  }, 30_000)

  it("answers an unsettled receipt from its journal alone on another host or while its owner lives", async () => {
    const pod = await podFixture({ collector: "ok" })
    const observed = await pod.executor().executeTaskWorldPi(pod.request, confirm)
    expect(observed).toMatchObject({ kind: "observed", cleanup: "removed" })
    if (observed.kind !== "observed") return
    // The volume removal and the delta are missing again, so the receipt is unsettled.
    await rm(join(pod.journal, "52-volume-removed.json"))
    await rm(join(pod.journal, "60-task-world-pi-observation.json"))
    const calls = (await pod.fake.calls()).length
    const entries = await readdir(pod.journal)
    const readOnly = {
      kind: "recorded",
      receipt: observed.receipt,
      output_available: false,
      cleanup: "pending",
    }
    // This process is the recorded owner and still exists.
    expect(await pod.executor().recoverTaskWorldPi(pod.attemptId)).toEqual(readOnly)
    await rewriteOwner(pod, { hostname: "goppi-other-host" })
    expect(await pod.executor().recoverTaskWorldPi(pod.attemptId)).toEqual(readOnly)
    expect((await pod.fake.calls()).length).toBe(calls)
    expect(await readdir(pod.journal)).toEqual(entries)
    // On its own host with no process holding the owner PID, recovery settles it under its lock.
    await rewriteOwner(pod, { hostname: hostname(), pid: UNALLOCATABLE_PID })
    expect(await pod.executor().recoverTaskWorldPi(pod.attemptId)).toMatchObject({
      kind: "recorded",
      cleanup: "removed",
    })
    expect(await readdir(pod.journal)).toEqual(
      expect.arrayContaining([
        "52-volume-removed.json",
        "60-task-world-pi-observation.json",
        "recovery-00000000-reserved.json",
        "recovery-00000000-released.json",
      ]),
    )
  }, 30_000)

  it("settles an unsettled receipt in one recovery when two recoveries race", async () => {
    const pod = await podFixture({ collector: "ok" })
    expect(await pod.executor().executeTaskWorldPi(pod.request, confirm)).toMatchObject({
      kind: "observed",
      cleanup: "removed",
    })
    await rm(join(pod.journal, "52-volume-removed.json"))
    await rm(join(pod.journal, "60-task-world-pi-observation.json"))
    await rewriteOwner(pod, { pid: UNALLOCATABLE_PID })
    const before = (await pod.fake.calls()).length
    const results = await Promise.all([
      pod.executor().recoverTaskWorldPi(pod.attemptId),
      pod.executor().recoverTaskWorldPi(pod.attemptId),
    ])
    for (const result of results) expect(result).toMatchObject({ kind: "recorded" })
    // Only the recovery holding the lock asks Docker about the socket volume.
    const volumeInspections = (await pod.fake.calls())
      .slice(before)
      .filter((call) => call.argv[0] === "volume" && call.argv[1] === "inspect")
    expect(volumeInspections).toHaveLength(1)
    const journal = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
    expect(journal?.cleanup).toBe("removed")
    expect(
      await (await openDockerAttemptReader(pod.projectRoot)).readTaskWorldPiObservation(
        pod.attemptId,
      ),
    ).not.toBeNull()
  }, 30_000)

  it("carries a gateway removal proved by the terminal end into cleanup", async () => {
    const pod = await podFixture({ collector: "ok", failGatewayStart: true })
    expect(await pod.executor().executeTaskWorldPi(pod.request, confirm)).toEqual({
      kind: "unavailable",
      code: "GATEWAY_UNAVAILABLE",
      retryable: false,
    })
    const journal = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
    const gatewayId = journal?.pod?.gateway?.container_id
    expect(journal?.pod).toMatchObject({
      gatewayTerminal: {
        container_id: gatewayId,
        state: "never_started",
        ownership: "exact",
        end_disposition: "removed_now",
      },
      gatewayCleanup: {
        container_id: gatewayId,
        disposition: "removed_now",
        ownership: "exact",
        source: "terminal",
      },
    })
    // Docker may still process the failed start, so the gateway is removed before `45`.
    const removal = (await pod.fake.calls()).find(
      (call) => call.argv[1] === "rm" && call.argv.includes(gatewayId ?? ""),
    )
    expect(removal?.journal).not.toContain("45-gateway-terminal.json")
    expectNoDockerResidue(await pod.fake.state())
  }, 30_000)

  it("concludes a gateway whose kill fails once Docker confirms its removal, with no exit observed", async () => {
    const pod = await podFixture({ collector: "ok", failKill: ["gateway"] })
    expect(await pod.executor().executeTaskWorldPi(pod.request, confirm)).toMatchObject({
      kind: "observed",
      receipt: { termination_reason: "completed" },
      cleanup: "removed",
    })
    // `docker rm --force` stopped the running gateway, so no exit was observed for `45`.
    const journal = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
    expect(journal?.pod).toMatchObject({
      gatewayTerminal: {
        state: "killed",
        ownership: "exact",
        end_disposition: "removed_now",
        exit_code: null,
        observed_started_at: expect.any(String),
        observed_finished_at: null,
      },
      ledger: { status: "collected" },
      gatewayCleanup: {
        disposition: "removed_now",
        ownership: "exact",
        source: "terminal",
      },
    })
    expectNoDockerResidue(await pod.fake.state())
  }, 30_000)

  it("reports an unconfirmed stop when recovery cannot journal the candidate while the gateway runs", async () => {
    const pod = await podFixture({ collector: "ok", killParentAfterCandidateCreate: true })
    await runOwnerUntilKilled(pod)
    // The owner died with its gateway started (09, no 45); recovery cannot journal the
    // candidate it finds (10).
    const failing = podEntry(pod, (store) => ({
      ...store,
      persistContainer: async () => {
        throw new ProjectError("ATOMIC_WRITE_FAILED", { artifact: "10" })
      },
    }))
    expect(await failing.recoverTaskWorldPi(pod.attemptId)).toEqual({
      kind: "unavailable",
      code: "STOP_UNCONFIRMED",
      retryable: true,
      detail: "ATOMIC_WRITE_FAILED",
    })
    // Under its lock it stopped the gateway's spending, kept the gateway as evidence and released
    // the lock.
    const gateway = Object.values((await pod.fake.state()).containers).find(
      (container) => container.role === "gateway",
    )
    expect(gateway?.running).toBe(false)
    const reader = await openDockerAttemptReader(pod.projectRoot)
    expect((await reader.inspect(pod.attemptId))?.pod?.gatewayTerminal).toBeNull()
    expect(await readdir(pod.journal)).toEqual(
      expect.arrayContaining(["recovery-00000000-released.json"]),
    )
    expect(await pod.executor().recoverTaskWorldPi(pod.attemptId)).toMatchObject({
      kind: "recovered",
      receipt: { termination_reason: "interrupted_before_start" },
      cleanup: "removed",
    })
    expectNoDockerResidue(await pod.fake.state())
  }, 30_000)

  it("stops a newly journaled candidate by its current ID after its name changes", async () => {
    const pod = await podFixture({
      collector: "ok",
      createStarted: true,
      killParentAfterCandidateCreate: true,
    })
    await runOwnerUntilKilled(pod)
    const before = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
    expect(before?.container).toBeNull()
    const candidate = Object.entries((await pod.fake.state()).containers).find(
      ([, container]) => container.role === "candidate",
    )
    if (candidate === undefined) throw new Error("fixture candidate is missing")
    expect(candidate[1].running).toBe(true)
    const failing = podEntry(pod, (store) => ({
      ...store,
      persistContainer: async (attemptId, record) => {
        await store.persistContainer(attemptId, record)
        await rewriteFakeContainer(pod, candidate[0], (container) => {
          container.name = `renamed-${randomBytes(8).toString("hex")}`
        })
        throw new ProjectError("ATOMIC_WRITE_FAILED", { artifact: "after-10" })
      },
    }))
    const beforeCalls = (await pod.fake.calls()).length

    await expect(failing.recoverTaskWorldPi(pod.attemptId)).resolves.toMatchObject({
      kind: "unavailable",
      code: "STOP_UNCONFIRMED",
      retryable: true,
    })
    const current = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
    expect(current?.container?.container_id).toBe(candidate[0])
    const calls = (await pod.fake.calls()).slice(beforeCalls)
    expectContainerListCalls(calls, 0)
    expectEmergencyKillSequence(calls, candidate[0])
    expect((await pod.fake.state()).containers[candidate[0]]?.running).toBe(false)
  }, 30_000)

  it.each(["before_07", "after_07_and_rename"] as const)(
    "stops a running gateway from a valid 05-only journal %s",
    async (stage) => {
      const pod = await podFixture({
        collector: "ok",
        createStarted: true,
        killParentAfterGatewayCreate: true,
      })
      await runOwnerUntilKilled(pod)
      const before = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
      expect(before?.pod?.gateway).toBeNull()
      expect(before?.pod?.volume).not.toBeNull()
      const gateway = Object.entries((await pod.fake.state()).containers).find(
        ([, container]) => container.role === "gateway",
      )
      if (gateway === undefined) throw new Error("fixture gateway is missing")
      expect(gateway[1].running).toBe(true)
      const failing = podEntry(pod, (store) => ({
        ...store,
        persistTaskWorldPiRecord: async (attemptId, record) => {
          if (record.schema !== "goppi.task_world_pi_gateway_created.v1")
            return store.persistTaskWorldPiRecord(attemptId, record)
          if (stage === "after_07_and_rename") {
            await store.persistTaskWorldPiRecord(attemptId, record)
            await rewriteFakeContainer(pod, gateway[0], (container) => {
              container.name = `renamed-${randomBytes(8).toString("hex")}`
            })
          }
          throw new ProjectError("ATOMIC_WRITE_FAILED", { artifact: stage })
        },
      }))
      const beforeCalls = (await pod.fake.calls()).length

      await expect(failing.recoverTaskWorldPi(pod.attemptId)).resolves.toMatchObject({
        kind: "unavailable",
        code: "STOP_UNCONFIRMED",
        retryable: true,
      })
      const current = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
      expect(current?.pod?.gateway?.container_id ?? null).toBe(
        stage === "after_07_and_rename" ? gateway[0] : null,
      )
      const calls = (await pod.fake.calls()).slice(beforeCalls)
      expectContainerListCalls(calls, 0)
      expectEmergencyKillSequence(calls, gateway[0])
      expect((await pod.fake.state()).containers[gateway[0]]?.running).toBe(false)
    },
    30_000,
  )

  it("returns the deterministic foreign candidate mismatch after a discovered gateway stop is confirmed", async () => {
    const pod = await podFixture({ collector: "ok", killParentOnCandidateStart: true })
    await runOwnerUntilKilled(pod)
    const snapshot = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
    const gatewayId = snapshot?.pod?.gateway?.container_id
    if (gatewayId == null) throw new Error("fixture gateway is missing")
    const foreignId = await replaceJournalCandidateWithForeign(pod)
    await rewriteFakeContainer(pod, gatewayId, (container) => {
      container.name = `renamed-${randomBytes(8).toString("hex")}`
    })
    const guarded = podEntry(pod, hideGatewayLocator)
    const beforeCalls = (await pod.fake.calls()).length

    await expect(guarded.recoverTaskWorldPi(pod.attemptId)).resolves.toEqual({
      kind: "unavailable",
      code: "RESOURCE_OWNERSHIP_MISMATCH",
      retryable: false,
    })
    const calls = (await pod.fake.calls()).slice(beforeCalls)
    expectContainerListCalls(calls, 1)
    expect(calls.some((call) => call.argv[1] === "kill" && call.argv.includes(foreignId))).toBe(
      false,
    )
    expectEmergencyKillSequence(calls, gatewayId)
    expect((await pod.fake.state()).containers[gatewayId]?.running).toBe(false)
  }, 30_000)

  it.each([
    ["candidate", "stopped", "missing"],
    ["candidate", "running", "foreign_name"],
    ["gateway", "stopped", "missing"],
    ["gateway", "running", "foreign_name"],
  ] as const)(
    "discovers a renamed pre-ID %s that is %s with %s by six exact labels",
    async (role, state, nameState) => {
      const pod = await podFixture({
        collector: "ok",
        ...(role === "candidate"
          ? { killParentAfterCandidateCreate: true }
          : { killParentAfterGatewayCreate: true }),
      })
      await runOwnerUntilKilled(pod)
      const before = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
      expect(role === "candidate" ? before?.container : before?.pod?.gateway).toBeNull()
      const created = Object.entries((await pod.fake.state()).containers).find(
        ([, container]) => container.role === role,
      )
      if (created === undefined) throw new Error("fixture container is missing")
      await rewriteFakeContainer(pod, created[0], (container) => {
        container.name = `renamed-${randomBytes(8).toString("hex")}`
      })
      if (state === "running") execFileSync(pod.fake.executable, ["start", created[0]])
      expect((await pod.fake.state()).containers[created[0]]?.running).toBe(state === "running")
      if (before?.reservation.schema !== "goppi.docker_attempt_reservation.v5")
        throw new Error("fixture reservation is not v5")
      let foreignId: string | null = null
      if (nameState === "foreign_name") {
        await pod.fake.configure({ createStarted: false })
        foreignId = execFileSync(
          pod.fake.executable,
          [
            "create",
            "--name",
            role === "candidate"
              ? before.reservation.container_name
              : before.reservation.gateway.container_name,
            role === "candidate" ? CANDIDATE_IMAGE : GATEWAY_IMAGE,
          ],
          { encoding: "utf8" },
        ).trim()
      }
      const labels = (await pod.fake.state()).containers[created[0]]?.labels
      if (labels === undefined) throw new Error("fixture labels are missing")
      const decoyLabels = Object.fromEntries(
        Object.entries(labels).filter(([key]) => key !== "dev.goppi.role"),
      )
      const decoyId = createFakeContainerWithLabels(
        pod,
        `decoy-${randomBytes(8).toString("hex")}`,
        role === "candidate" ? CANDIDATE_IMAGE : GATEWAY_IMAGE,
        decoyLabels,
      )
      const beforeCalls = (await pod.fake.calls()).length

      await expect(pod.executor().recoverTaskWorldPi(pod.attemptId)).resolves.toMatchObject(
        role === "gateway" && state === "stopped"
          ? {
              kind: "unavailable",
              code: "CONCLUSION_PENDING",
              retryable: true,
              detail: "DOCKER_UNAVAILABLE",
            }
          : { kind: "unavailable", code: "STOP_UNCONFIRMED", retryable: true },
      )
      const after = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
      expect(after?.receipt).toBeNull()
      expect(after?.cleanup).toBe("pending")
      const calls = (await pod.fake.calls()).slice(beforeCalls)
      const list = expectContainerListCalls(calls, 1)[0]
      expect(list?.journal).toContain("recovery-00000000-reserved.json")
      expectExactDiscoveryList(list, labels)
      expect(calls.some((call) => call.argv[1] === "inspect" && call.argv.includes(decoyId))).toBe(
        false,
      )
      expect(calls.some((call) => call.argv[1] === "kill" && call.argv.includes(decoyId))).toBe(
        false,
      )
      if (foreignId !== null)
        expect(calls.some((call) => call.argv[1] === "kill" && call.argv.includes(foreignId))).toBe(
          false,
        )
      if (state === "running") expectEmergencyKillSequence(calls, created[0])
      else {
        expect(
          calls.filter((call) => call.argv[1] === "inspect" && call.argv.includes(created[0])),
        ).toHaveLength(1)
        expect(
          calls.some((call) => call.argv[1] === "kill" && call.argv.includes(created[0])),
        ).toBe(false)
      }
      expect((await pod.fake.state()).containers[created[0]]?.running).toBe(false)
      const entries = await readdir(pod.journal)
      expect(entries).not.toContain("receipt.json")
      expect(entries).not.toContain("50-container-cleaned.json")
      expect(entries).not.toContain("51-gateway-cleaned.json")
      if (role === "candidate") expect(entries).not.toContain("10-container-created.json")
      else expect(entries).not.toContain("07-gateway-created.json")
    },
    30_000,
  )

  it.each([
    ["dev.goppi.managed", "false"],
    ["dev.goppi.attempt", "other-attempt"],
    ["dev.goppi.request-digest", `sha256:${"f".repeat(64)}`],
    ["dev.goppi.owner-instance", "other-owner"],
    ["dev.goppi.project-scope", `sha256:${"e".repeat(64)}`],
    ["dev.goppi.role", "gateway"],
  ] as const)(
    "keeps a renamed pre-ID candidate unknown when %s changes after exact-label listing",
    async (label, value) => {
      const pod = await podFixture({ collector: "ok", killParentAfterCandidateCreate: true })
      const fixture = await prepareRenamedPreIdCandidate(pod, false)
      await pod.fake.configure({
        driftLabelAfterContainerList: { role: "candidate", key: label, value },
      })
      const beforeCalls = (await pod.fake.calls()).length

      await expect(pod.executor().recoverTaskWorldPi(pod.attemptId)).resolves.toMatchObject({
        kind: "unavailable",
        code: "STOP_UNCONFIRMED",
        retryable: true,
      })
      const calls = (await pod.fake.calls()).slice(beforeCalls)
      const list = expectContainerListCalls(calls, 1)[0]
      expectExactDiscoveryList(list, fixture.labels)
      expect(
        calls.some((call) => call.argv[1] === "inspect" && call.argv.includes(fixture.candidateId)),
      ).toBe(true)
      expect(
        calls.some((call) => call.argv[1] === "kill" && call.argv.includes(fixture.candidateId)),
      ).toBe(false)
      expect((await pod.fake.state()).containers[fixture.candidateId]?.running).toBe(false)
      expect(
        (await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId))?.receipt,
      ).toBeNull()
    },
    30_000,
  )

  it("keeps a 05-only renamed gateway unknown when exact-label discovery has no match", async () => {
    const pod = await podFixture({ collector: "ok", killParentAfterGatewayCreate: true })
    await runOwnerUntilKilled(pod)
    const gateway = Object.entries((await pod.fake.state()).containers).find(
      ([, container]) => container.role === "gateway",
    )
    if (gateway === undefined) throw new Error("fixture gateway is missing")
    await rewriteFakeContainer(pod, gateway[0], (container) => {
      container.name = `renamed-${randomBytes(8).toString("hex")}`
      container.labels["dev.goppi.request-digest"] = `sha256:${"f".repeat(64)}`
    })
    const beforeCalls = (await pod.fake.calls()).length

    await expect(pod.executor().recoverTaskWorldPi(pod.attemptId)).resolves.toEqual({
      kind: "unavailable",
      code: "STOP_UNCONFIRMED",
      retryable: true,
      detail: "DOCKER_UNAVAILABLE",
    })
    const calls = (await pod.fake.calls()).slice(beforeCalls)
    expectContainerListCalls(calls, 1)
    expect(calls.some((call) => call.argv[1] === "inspect" && call.argv.includes(gateway[0]))).toBe(
      false,
    )
    expect(calls.some((call) => call.argv[1] === "kill" && call.argv.includes(gateway[0]))).toBe(
      false,
    )
    const entries = await readdir(pod.journal)
    expect(entries).toContain("30-terminal-observed.json")
    expect(entries).not.toContain("07-gateway-created.json")
    expect(entries).not.toContain("45-gateway-terminal.json")
    expect(entries).not.toContain("receipt.json")
  }, 30_000)

  it("keeps two exact-label discovery matches ambiguous while stopping the known gateway", async () => {
    const pod = await podFixture({ collector: "ok", killParentAfterCandidateCreate: true })
    const fixture = await prepareRenamedPreIdCandidate(pod, true)
    await pod.fake.configure({ killParentAfterCandidateCreate: false })
    const duplicateId = createFakeContainerWithLabels(
      pod,
      `duplicate-${randomBytes(8).toString("hex")}`,
      CANDIDATE_IMAGE,
      fixture.labels,
    )
    const beforeCalls = (await pod.fake.calls()).length

    await expect(pod.executor().recoverTaskWorldPi(pod.attemptId)).resolves.toMatchObject({
      kind: "unavailable",
      code: "STOP_UNCONFIRMED",
      retryable: true,
    })
    const calls = (await pod.fake.calls()).slice(beforeCalls)
    expectContainerListCalls(calls, 1)
    for (const id of [fixture.candidateId, duplicateId]) {
      expect(calls.some((call) => call.argv[1] === "inspect" && call.argv.includes(id))).toBe(false)
      expect(calls.some((call) => call.argv[1] === "kill" && call.argv.includes(id))).toBe(false)
    }
    expectEmergencyKillSequence(calls, fixture.gatewayId)
    expect((await pod.fake.state()).containers[fixture.candidateId]?.running).toBe(true)
    expect((await pod.fake.state()).containers[fixture.gatewayId]?.running).toBe(false)
  }, 30_000)

  it("refuses a discovered singleton whose image differs from the pinned candidate image", async () => {
    const pod = await podFixture({ collector: "ok", killParentAfterCandidateCreate: true })
    const fixture = await prepareRenamedPreIdCandidate(pod, true)
    await rewriteFakeContainer(pod, fixture.candidateId, (container) => {
      container.imageId = `sha256:${"f".repeat(64)}`
    })
    const beforeCalls = (await pod.fake.calls()).length

    await expect(pod.executor().recoverTaskWorldPi(pod.attemptId)).resolves.toMatchObject({
      kind: "unavailable",
      code: "STOP_UNCONFIRMED",
      retryable: true,
    })
    const calls = (await pod.fake.calls()).slice(beforeCalls)
    expectContainerListCalls(calls, 1)
    expect(
      calls.some((call) => call.argv[1] === "inspect" && call.argv.includes(fixture.candidateId)),
    ).toBe(true)
    expect(
      calls.some((call) => call.argv[1] === "kill" && call.argv.includes(fixture.candidateId)),
    ).toBe(false)
    expect((await pod.fake.state()).containers[fixture.candidateId]?.running).toBe(true)
  }, 30_000)

  it.each([
    ["disappears", { disappearAfterContainerList: ["candidate"] }],
    ["reports a different ID", { driftIdAfterContainerList: ["candidate"] }],
  ] as const)(
    "keeps a singleton unknown when it %s after listing",
    async (_case, change) => {
      const pod = await podFixture({ collector: "ok", killParentAfterCandidateCreate: true })
      const fixture = await prepareRenamedPreIdCandidate(pod, true)
      await pod.fake.configure(change)
      const beforeCalls = (await pod.fake.calls()).length

      await expect(pod.executor().recoverTaskWorldPi(pod.attemptId)).resolves.toMatchObject({
        kind: "unavailable",
        code: "STOP_UNCONFIRMED",
        retryable: true,
      })
      const calls = (await pod.fake.calls()).slice(beforeCalls)
      expectContainerListCalls(calls, 1)
      expect(
        calls.some((call) => call.argv[1] === "inspect" && call.argv.includes(fixture.candidateId)),
      ).toBe(true)
      expect(
        calls.some((call) => call.argv[1] === "kill" && call.argv.includes(fixture.candidateId)),
      ).toBe(false)
      expect(
        calls.some((call) => call.argv[1] === "kill" && call.argv.includes("f".repeat(64))),
      ).toBe(false)
      const entries = await readdir(pod.journal)
      expect(entries).not.toContain("10-container-created.json")
      expect(entries).not.toContain("receipt.json")
    },
    30_000,
  )

  it("keeps a discovered stop unresolved when only the image drifts after kill", async () => {
    const pod = await podFixture({ collector: "ok", killParentAfterCandidateCreate: true })
    const fixture = await prepareRenamedPreIdCandidate(pod, true)
    await pod.fake.configure({ driftImageAfterKill: ["candidate"] })
    const beforeCalls = (await pod.fake.calls()).length

    await expect(pod.executor().recoverTaskWorldPi(pod.attemptId)).resolves.toMatchObject({
      kind: "unavailable",
      code: "STOP_UNCONFIRMED",
      retryable: true,
    })
    const calls = (await pod.fake.calls()).slice(beforeCalls)
    expectContainerListCalls(calls, 1)
    expectEmergencyKillSequence(calls, fixture.candidateId)
    const candidate = (await pod.fake.state()).containers[fixture.candidateId]
    expect(candidate).toMatchObject({ running: false, imageId: `sha256:${"f".repeat(64)}` })
    expect(
      (await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId))?.receipt,
    ).toBeNull()
  }, 30_000)

  it.each([
    ["ID", { driftIdAfterKill: ["gateway"] }],
    [
      "managed label",
      { driftLabelAfterKill: { role: "gateway", key: "dev.goppi.managed", value: "false" } },
    ],
    [
      "role label",
      { driftLabelAfterKill: { role: "gateway", key: "dev.goppi.role", value: "candidate" } },
    ],
    ["image", { driftImageAfterKill: ["gateway"] }],
  ] as const)(
    "lets discovered gateway post-kill %s uncertainty override a foreign candidate mismatch",
    async (_case, drift) => {
      const pod = await podFixture({ collector: "ok", killParentOnCandidateStart: true })
      await runOwnerUntilKilled(pod)
      const snapshot = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
      const gatewayId = snapshot?.pod?.gateway?.container_id
      if (gatewayId == null) throw new Error("fixture gateway is missing")
      const foreignId = await replaceJournalCandidateWithForeign(pod)
      await rewriteFakeContainer(pod, gatewayId, (container) => {
        container.name = `renamed-${randomBytes(8).toString("hex")}`
      })
      await pod.fake.configure(drift)
      const guarded = podEntry(pod, hideGatewayLocator)
      const beforeCalls = (await pod.fake.calls()).length

      await expect(guarded.recoverTaskWorldPi(pod.attemptId)).resolves.toEqual({
        kind: "unavailable",
        code: "STOP_UNCONFIRMED",
        retryable: true,
        detail: "RESOURCE_OWNERSHIP_MISMATCH",
      })
      const calls = (await pod.fake.calls()).slice(beforeCalls)
      expectContainerListCalls(calls, 1)
      expect(calls.some((call) => call.argv[1] === "kill" && call.argv.includes(foreignId))).toBe(
        false,
      )
      expectEmergencyKillSequence(calls, gatewayId)
      expect((await pod.fake.state()).containers[gatewayId]?.running).toBe(false)
      expect(
        (await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId))?.receipt,
      ).toBeNull()
    },
    30_000,
  )

  it.each([
    ["inspect is unavailable", { failInspectOnce: ["candidate"] }, false, true],
    ["kill is unavailable", { failKill: ["candidate"] }, true, true],
    ["post-kill inspect is unavailable", { failInspectAfterKill: ["candidate"] }, true, false],
    ["another client restarts it", { restartOnIdInspectAfterKill: ["candidate"] }, true, true],
  ] as const)(
    "keeps discovery unresolved when %s",
    async (_case, failure, killExpected, runningAfter) => {
      const pod = await podFixture({ collector: "ok", killParentAfterCandidateCreate: true })
      const fixture = await prepareRenamedPreIdCandidate(pod, true)
      await pod.fake.configure(failure)
      const beforeCalls = (await pod.fake.calls()).length

      await expect(pod.executor().recoverTaskWorldPi(pod.attemptId)).resolves.toMatchObject({
        kind: "unavailable",
        code: "STOP_UNCONFIRMED",
        retryable: true,
      })
      const calls = (await pod.fake.calls()).slice(beforeCalls)
      expectContainerListCalls(calls, 1)
      const kills = calls.filter(
        (call) => call.argv[1] === "kill" && call.argv.includes(fixture.candidateId),
      )
      expect(kills).toHaveLength(killExpected ? 1 : 0)
      if (killExpected) expectEmergencyKillSequence(calls, fixture.candidateId)
      expect((await pod.fake.state()).containers[fixture.candidateId]?.running).toBe(runningAfter)
      const entries = await readdir(pod.journal)
      expect(entries).not.toContain("10-container-created.json")
      expect(entries).not.toContain("receipt.json")
      expect(entries).not.toContain("50-container-cleaned.json")
      expect(entries).not.toContain("51-gateway-cleaned.json")
    },
    30_000,
  )

  it.each([
    ["daemon error", { containerListFailure: "nonzero" }],
    ["malformed answer", { containerListFailure: "malformed" }],
    ["oversize answer", { containerListFailure: "oversize" }],
    ["timeout", { containerListDelayMs: 35_000 }],
  ] as const)(
    "keeps %s discovery unknown without blocking the known gateway stop",
    async (_case, failure) => {
      const pod = await podFixture(
        { collector: "ok", killParentAfterCandidateCreate: true, ...failure },
        { dockerCliTimeoutMs: 1_000 },
      )
      const fixture = await prepareRenamedPreIdCandidate(pod, true)
      const beforeCalls = (await pod.fake.calls()).length

      await expect(pod.executor().recoverTaskWorldPi(pod.attemptId)).resolves.toMatchObject({
        kind: "unavailable",
        code: "STOP_UNCONFIRMED",
        retryable: true,
      })
      const calls = (await pod.fake.calls()).slice(beforeCalls)
      expectContainerListCalls(calls, 1)
      expect(
        calls.some((call) => call.argv[1] === "inspect" && call.argv.includes(fixture.candidateId)),
      ).toBe(false)
      expect(
        calls.some((call) => call.argv[1] === "kill" && call.argv.includes(fixture.candidateId)),
      ).toBe(false)
      expectEmergencyKillSequence(calls, fixture.gatewayId)
      expect((await pod.fake.state()).containers[fixture.candidateId]?.running).toBe(true)
      expect((await pod.fake.state()).containers[fixture.gatewayId]?.running).toBe(false)
    },
    50_000,
  )

  it("rejects discovery when the pinned Engine retargets during container listing", async () => {
    const pod = await podFixture({ collector: "ok", killParentAfterCandidateCreate: true })
    const fixture = await prepareRenamedPreIdCandidate(pod, true)
    await pod.fake.configure({ retargetEngineOnContainerList: true })
    const beforeCalls = (await pod.fake.calls()).length

    await expect(pod.executor().recoverTaskWorldPi(pod.attemptId)).resolves.toMatchObject({
      kind: "unavailable",
      code: "STOP_UNCONFIRMED",
      retryable: true,
    })
    const calls = (await pod.fake.calls()).slice(beforeCalls)
    expectContainerListCalls(calls, 1)
    expect(
      calls.some((call) => call.argv[1] === "inspect" && call.argv.includes(fixture.candidateId)),
    ).toBe(false)
    expect(
      calls.some((call) => call.argv[1] === "kill" && call.argv.includes(fixture.candidateId)),
    ).toBe(false)
    expect((await pod.fake.state()).containers[fixture.candidateId]?.running).toBe(true)
  }, 30_000)

  it("stops a pre-journal candidate but keeps its missing 12 and 09 records unknown", async () => {
    const pod = await podFixture({
      collector: "ok",
      createStarted: true,
      killParentAfterCandidateCreate: true,
    })
    await runOwnerUntilKilled(pod)
    const snapshot = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
    const gatewayId = snapshot?.pod?.gateway?.container_id
    if (gatewayId == null) throw new Error("fixture gateway is missing")
    const candidate = Object.entries((await pod.fake.state()).containers).find(
      ([, container]) => container.role === "candidate",
    )
    if (candidate === undefined) throw new Error("fixture candidate is missing")
    await rewriteFakeContainer(pod, candidate[0], (container) => {
      container.name = `renamed-${randomBytes(8).toString("hex")}`
    })
    execFileSync(pod.fake.executable, ["container", "kill", gatewayId])
    let inspections = 0
    const guarded = podEntry(pod, (store) => ({
      ...store,
      inspect: async (attemptId) => {
        inspections += 1
        if (inspections === 3) {
          await rm(join(pod.journal, "09-gateway-start-intended.json"))
          await rm(join(pod.journal, "12-precreate-checked.json"))
        }
        return store.inspect(attemptId)
      },
    }))
    const beforeCalls = (await pod.fake.calls()).length

    await expect(guarded.recoverTaskWorldPi(pod.attemptId)).resolves.toMatchObject({
      kind: "unavailable",
      code: "STOP_UNCONFIRMED",
      retryable: true,
    })
    expect(inspections).toBeGreaterThanOrEqual(3)
    const calls = (await pod.fake.calls()).slice(beforeCalls)
    expectContainerListCalls(calls, 1)
    expectEmergencyKillSequence(calls, candidate[0])
    expect((await pod.fake.state()).containers[candidate[0]]?.running).toBe(false)
    expect(
      (await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId))?.receipt,
    ).toBeNull()
  }, 30_000)

  it("stops a pre-journal gateway but keeps its missing 05 record unknown", async () => {
    const pod = await podFixture({
      collector: "ok",
      createStarted: true,
      killParentAfterGatewayCreate: true,
    })
    await runOwnerUntilKilled(pod)
    const gateway = Object.entries((await pod.fake.state()).containers).find(
      ([, container]) => container.role === "gateway",
    )
    if (gateway === undefined) throw new Error("fixture gateway is missing")
    await rewriteFakeContainer(pod, gateway[0], (container) => {
      container.name = `renamed-${randomBytes(8).toString("hex")}`
    })
    let postTerminalInspects = 0
    let terminalWritten = false
    const guarded = podEntry(pod, (store) => ({
      ...store,
      persistTerminalObserved: async (attemptId, receipt) => {
        await store.persistTerminalObserved(attemptId, receipt)
        terminalWritten = true
      },
      inspect: async (attemptId) => {
        if (terminalWritten && ++postTerminalInspects === 2)
          await rm(join(pod.journal, "05-volume-created.json"))
        return store.inspect(attemptId)
      },
    }))
    const beforeCalls = (await pod.fake.calls()).length

    await expect(guarded.recoverTaskWorldPi(pod.attemptId)).resolves.toMatchObject({
      kind: "unavailable",
      code: "STOP_UNCONFIRMED",
      retryable: true,
    })
    expect(postTerminalInspects).toBeGreaterThanOrEqual(2)
    const calls = (await pod.fake.calls()).slice(beforeCalls)
    expectContainerListCalls(calls, 1)
    expectEmergencyKillSequence(calls, gateway[0])
    expect((await pod.fake.state()).containers[gateway[0]]?.running).toBe(false)
    expect(
      (await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId))?.receipt,
    ).toBeNull()
  }, 30_000)

  it.each(["candidate", "gateway"] as const)(
    "refuses when pre-lock %s stop evidence disappears while reserving recovery",
    async (role) => {
      const pod = await podFixture({
        collector: "ok",
        createStarted: true,
        ...(role === "candidate"
          ? { killParentAfterCandidateCreate: true }
          : { killParentAfterGatewayCreate: true }),
      })
      await runOwnerUntilKilled(pod)
      const created = Object.entries((await pod.fake.state()).containers).find(
        ([, container]) => container.role === role,
      )
      if (created === undefined) throw new Error("fixture container is missing")
      await rewriteFakeContainer(pod, created[0], (container) => {
        container.name = `renamed-${randomBytes(8).toString("hex")}`
      })
      let reserved = false
      const guarded = podEntry(pod, (store) => ({
        ...store,
        reserveRecovery: async (attemptId) => {
          const result = await store.reserveRecovery(attemptId)
          if (result === "reserved") {
            reserved = true
            for (const artifact of role === "candidate"
              ? ["09-gateway-start-intended.json", "12-precreate-checked.json"]
              : ["05-volume-created.json"])
              await rm(join(pod.journal, artifact))
          }
          return result
        },
      }))
      const beforeCalls = (await pod.fake.calls()).length

      await expect(guarded.recoverTaskWorldPi(pod.attemptId)).resolves.toEqual({
        kind: "unavailable",
        code: "STOP_UNCONFIRMED",
        retryable: true,
        detail: "STORAGE_FAILED",
      })
      expect(reserved).toBe(true)
      expect((await pod.fake.calls()).length).toBe(beforeCalls)
      const current = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
      expect(current?.receipt).toBeNull()
      expect(current?.cleanup).toBe("pending")
      expect((await pod.fake.state()).containers[created[0]]?.running).toBe(true)
    },
    30_000,
  )

  it.each(["05-volume-created.json", "09-gateway-start-intended.json"] as const)(
    "keeps stop uncertainty when deleting %s makes the locked journal unreadable",
    async (artifact) => {
      const pod = await podFixture({ collector: "ok", killParentOnCandidateStart: true })
      await runOwnerUntilKilled(pod)
      const before = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
      expect(before?.pod?.volume).not.toBeNull()
      expect(before?.pod?.gatewayStartIntent).not.toBeNull()
      const guarded = podEntry(pod, (store) => ({
        ...store,
        reserveRecovery: async (attemptId) => {
          const result = await store.reserveRecovery(attemptId)
          if (result === "reserved") await rm(join(pod.journal, artifact))
          return result
        },
      }))
      const beforeCalls = (await pod.fake.calls()).length

      await expect(guarded.recoverTaskWorldPi(pod.attemptId)).resolves.toEqual({
        kind: "unavailable",
        code: "STOP_UNCONFIRMED",
        retryable: true,
        detail: "STORAGE_FAILED",
      })
      expect((await pod.fake.calls()).length).toBe(beforeCalls)
      const entries = await readdir(pod.journal)
      expect(entries).not.toContain("receipt.json")
      expect(entries).not.toContain("50-container-cleaned.json")
      expect(entries).toEqual(
        expect.arrayContaining([
          "recovery-00000000-reserved.json",
          "recovery-00000000-released.json",
        ]),
      )
    },
    30_000,
  )

  it("names what it could not inspect while concluding a recovered pod", async () => {
    const pod = await podFixture({ collector: "ok", killParentOnCandidateStart: true })
    await runOwnerUntilKilled(pod)
    const recover = async (change: Partial<FakeDockerPiConfig>) => {
      await pod.fake.configure({ failInspect: [], failVolumeInspect: false, ...change })
      return pod.executor().recoverTaskWorldPi(pod.attemptId)
    }
    const unconfirmed = (detail: string) => ({
      kind: "unavailable",
      code: "STOP_UNCONFIRMED",
      retryable: true,
      detail,
    })
    expect(await recover({ failInspect: ["candidate"] })).toEqual(
      unconfirmed("CANDIDATE_INSPECT_UNAVAILABLE"),
    )
    expect(await recover({ failInspect: ["gateway"] })).toEqual(
      unconfirmed("GATEWAY_INSPECT_UNAVAILABLE"),
    )
    // The gateway's stop is recorded now, so only the ledger remains.
    expect(await recover({ failVolumeInspect: true })).toEqual({
      kind: "unavailable",
      code: "CONCLUSION_PENDING",
      retryable: true,
      detail: "LEDGER_VOLUME_INSPECT_UNAVAILABLE",
    })
    expect(await recover({})).toMatchObject({
      kind: "recovered",
      receipt: { termination_reason: "outcome_unknown_after_start" },
      cleanup: "removed",
    })
    expectNoDockerResidue(await pod.fake.state())
  }, 30_000)

  it("stops the pod it started when its journal cannot be read after a failed conclusion", async () => {
    const pod = await podFixture({ collector: "ok" })
    let broken = false
    const owner = podEntry(pod, (store) => ({
      ...store,
      inspect: async (attemptId) => {
        if (broken) throw new TypeError("DOCKER_ATTEMPT_NAMESPACE_CHANGED")
        return store.inspect(attemptId)
      },
      persistTerminalObserved: async () => {
        broken = true
        throw new ProjectError("ATOMIC_WRITE_FAILED", { artifact: "30" })
      },
    }))
    const beforeCalls = (await pod.fake.calls()).length
    expect(await owner.executeTaskWorldPi(pod.request, confirm)).toEqual({
      kind: "unavailable",
      code: "STOP_UNCONFIRMED",
      retryable: true,
      detail: "ATOMIC_WRITE_FAILED",
    })
    // Without a readable journal the owner's own container IDs stop the gateway's spending.
    const gateway = Object.entries((await pod.fake.state()).containers).find(
      ([, container]) => container.role === "gateway",
    )
    expect(gateway?.[1].running).toBe(false)
    if (gateway === undefined) throw new Error("fixture gateway is missing")
    expectEmergencyKillSequence((await pod.fake.calls()).slice(beforeCalls), gateway[0])
    await rewriteOwner(pod, { pid: UNALLOCATABLE_PID })
    expect(await pod.executor().recoverTaskWorldPi(pod.attemptId)).toMatchObject({
      kind: "recovered",
      cleanup: "removed",
    })
    expectNoDockerResidue(await pod.fake.state())
  }, 30_000)

  it("does not use an owner's local gateway ID without a final ownership inspection", async () => {
    const pod = await podFixture({ collector: "ok" })
    let broken = false
    const owner = podEntry(pod, (store) => ({
      ...store,
      inspect: async (attemptId) => {
        if (broken) throw new TypeError("DOCKER_ATTEMPT_NAMESPACE_CHANGED")
        return store.inspect(attemptId)
      },
      persistTerminalObserved: async () => {
        broken = true
        await pod.fake.configure({ failInspect: ["gateway"] })
        throw new ProjectError("ATOMIC_WRITE_FAILED", { artifact: "30" })
      },
    }))
    const beforeCalls = (await pod.fake.calls()).length

    await expect(owner.executeTaskWorldPi(pod.request, confirm)).resolves.toEqual({
      kind: "unavailable",
      code: "STOP_UNCONFIRMED",
      retryable: true,
      detail: "ATOMIC_WRITE_FAILED",
    })
    const gateway = Object.entries((await pod.fake.state()).containers).find(
      ([, container]) => container.role === "gateway",
    )
    if (gateway === undefined) throw new Error("fixture gateway is missing")
    expect(gateway[1].running).toBe(true)
    const calls = (await pod.fake.calls()).slice(beforeCalls)
    expect(calls.some((call) => call.argv[1] === "kill" && call.argv.includes(gateway[0]))).toBe(
      false,
    )
  }, 30_000)

  it("does not retry a delta that fails verification in the owner, but retries one it could not read", async () => {
    const invalid = await podFixture({ collector: "ok" })
    const verifying = podEntry(invalid, (store) => ({
      ...store,
      readTaskWorldPiObservation: async (attemptId) => {
        // A `60` that fails verification is found where the owner would publish it.
        await writeFile(join(invalid.journal, "60-task-world-pi-observation.json"), "{}\n", {
          mode: 0o600,
        })
        return store.readTaskWorldPiObservation(attemptId)
      },
    }))
    expect(await verifying.executeTaskWorldPi(invalid.request, confirm)).toEqual({
      kind: "unavailable",
      code: "STORAGE_FAILED",
      retryable: false,
      detail: "TASK_WORLD_PI_OBSERVATION_INVALID",
    })
    const unreadable = await podFixture({ collector: "ok" })
    const io = Object.assign(new Error("EIO: i/o error, read"), {
      code: "EIO",
      errno: -5,
      syscall: "read",
    })
    const reading = podEntry(unreadable, (store) => ({
      ...store,
      readTaskWorldPiObservation: async () => {
        throw io
      },
    }))
    expect(await reading.executeTaskWorldPi(unreadable.request, confirm)).toEqual({
      kind: "unavailable",
      code: "CONCLUSION_PENDING",
      retryable: true,
      detail: "OBSERVATION_EIO",
    })
    // A later recovery publishes the delta the owner could not read.
    await rewriteOwner(unreadable, { pid: UNALLOCATABLE_PID })
    expect(await unreadable.executor().recoverTaskWorldPi(unreadable.attemptId)).toMatchObject({
      kind: "recorded",
      cleanup: "removed",
    })
    expect(
      await (await openDockerAttemptReader(unreadable.projectRoot)).readTaskWorldPiObservation(
        unreadable.attemptId,
      ),
    ).not.toBeNull()
  }, 30_000)

  it("changes nothing when another recovery settles the receipt before it takes the lock", async () => {
    const pod = await podFixture({ collector: "ok" })
    expect(await pod.executor().executeTaskWorldPi(pod.request, confirm)).toMatchObject({
      kind: "observed",
      cleanup: "removed",
    })
    await rm(join(pod.journal, "52-volume-removed.json"))
    await rm(join(pod.journal, "60-task-world-pi-observation.json"))
    await rewriteOwner(pod, { pid: UNALLOCATABLE_PID })
    let calls = 0
    let entries: string[] = []
    let ownerChecksAfterSettlement = 0
    let currentSettled = false
    const originalKill = process.kill
    const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid !== UNALLOCATABLE_PID) return originalKill(pid, signal)
      if (currentSettled) return true
      throw Object.assign(new Error("owner is gone"), { code: "ESRCH" })
    })
    const late = podEntry(pod, (store) => ({
      ...store,
      reserveRecovery: async (attemptId) => {
        // After this recovery found the receipt unsettled, another one settles it.
        expect(await pod.executor().recoverTaskWorldPi(attemptId)).toMatchObject({
          kind: "recorded",
          cleanup: "removed",
        })
        currentSettled = true
        ownerChecksAfterSettlement = kill.mock.calls.length
        calls = (await pod.fake.calls()).length
        entries = await readdir(pod.journal)
        return store.reserveRecovery(attemptId)
      },
    }))
    expect(await late.recoverTaskWorldPi(pod.attemptId)).toMatchObject({
      kind: "recorded",
      cleanup: "removed",
    })
    // Under its lock it finds the receipt settled: no Docker call and no journal record beyond
    // its own lock generation.
    expect((await pod.fake.calls()).length).toBe(calls)
    expect((await readdir(pod.journal)).filter((entry) => !entries.includes(entry)).sort()).toEqual(
      ["recovery-00000001-released.json", "recovery-00000001-reserved.json"],
    )
    expect(kill.mock.calls).toHaveLength(ownerChecksAfterSettlement)
  }, 30_000)

  it("returns a fully settled journal without checking owner authority or taking a lock", async () => {
    const pod = await podFixture({ collector: "ok" })
    const observed = await pod.executor().executeTaskWorldPi(pod.request, confirm)
    expect(observed).toMatchObject({ kind: "observed", cleanup: "removed" })
    const originalKill = process.kill
    const kill = vi
      .spyOn(process, "kill")
      .mockImplementation((pid, signal) => originalKill(pid, signal))
    const entries = await readdir(pod.journal)
    const calls = (await pod.fake.calls()).length

    await expect(pod.executor().recoverTaskWorldPi(pod.attemptId)).resolves.toMatchObject({
      kind: "recorded",
      cleanup: "removed",
    })
    expect(kill).not.toHaveBeenCalled()
    expect(await readdir(pod.journal)).toEqual(entries)
    expect((await pod.fake.calls()).length).toBe(calls)
    await rewriteOwner(pod, { hostname: "goppi-other-host" })
    await expect(pod.executor().recoverTaskWorldPi(pod.attemptId)).resolves.toMatchObject({
      kind: "recorded",
      cleanup: "removed",
    })
    expect(await readdir(pod.journal)).toEqual(entries)
    expect((await pod.fake.calls()).length).toBe(calls)
  }, 30_000)

  it("refuses when the original owner PID becomes live after recovery takes the lock", async () => {
    const pod = await podFixture({ collector: "ok" })
    expect(await pod.executor().executeTaskWorldPi(pod.request, confirm)).toMatchObject({
      kind: "observed",
      cleanup: "removed",
    })
    await rm(join(pod.journal, "52-volume-removed.json"))
    await rm(join(pod.journal, "60-task-world-pi-observation.json"))
    await rewriteOwner(pod, { pid: UNALLOCATABLE_PID })
    const originalKill = process.kill
    let locked = false
    const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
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
    expect(await readdir(pod.journal)).toEqual(
      expect.arrayContaining([
        "recovery-00000000-reserved.json",
        "recovery-00000000-released.json",
      ]),
    )
    expect(await readdir(pod.journal)).not.toEqual(
      expect.arrayContaining(["52-volume-removed.json", "60-task-world-pi-observation.json"]),
    )
    kill.mockRestore()
  }, 30_000)

  it("does not enter Docker fallback when the lock-held snapshot cannot be read", async () => {
    const pod = await podFixture({ collector: "ok" })
    expect(await pod.executor().executeTaskWorldPi(pod.request, confirm)).toMatchObject({
      kind: "observed",
      cleanup: "removed",
    })
    await rm(join(pod.journal, "52-volume-removed.json"))
    await rm(join(pod.journal, "60-task-world-pi-observation.json"))
    await rewriteOwner(pod, { pid: UNALLOCATABLE_PID })
    let inspections = 0
    const failing = podEntry(pod, (store) => ({
      ...store,
      inspect: async (attemptId) => {
        inspections += 1
        if (inspections > 1) throw new ProjectError("ATOMIC_WRITE_FAILED", { artifact: "snapshot" })
        return store.inspect(attemptId)
      },
    }))
    const calls = (await pod.fake.calls()).length

    await expect(failing.recoverTaskWorldPi(pod.attemptId)).resolves.toMatchObject({
      kind: "unavailable",
      code: "STORAGE_FAILED",
      retryable: true,
    })
    expect(inspections).toBe(2)
    expect((await pod.fake.calls()).length).toBe(calls)
    const entries = await readdir(pod.journal)
    expect(entries).toEqual(
      expect.arrayContaining([
        "recovery-00000000-reserved.json",
        "recovery-00000000-released.json",
      ]),
    )
    expect(entries).not.toEqual(
      expect.arrayContaining(["52-volume-removed.json", "60-task-world-pi-observation.json"]),
    )
  }, 30_000)

  it("keeps retained containers stop-unconfirmed when the locked journal becomes unreadable", async () => {
    const pod = await podFixture({ collector: "ok" })
    expect(await pod.executor().executeTaskWorldPi(pod.request, confirm)).toMatchObject({
      kind: "observed",
      cleanup: "removed",
    })
    for (const artifact of [
      "50-container-cleaned.json",
      "51-gateway-cleaned.json",
      "52-volume-removed.json",
      "60-task-world-pi-observation.json",
    ])
      await rm(join(pod.journal, artifact))
    await rewriteOwner(pod, { pid: UNALLOCATABLE_PID })
    const before = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
    expect(before?.terminalObserved).not.toBeNull()
    expect(before?.pod?.gatewayTerminal).not.toBeNull()
    expect(before?.pod?.candidateCleaned).toBe(false)
    expect(before?.pod?.gatewayCleanup).toBeNull()
    let inspections = 0
    const failing = podEntry(pod, (store) => ({
      ...store,
      inspect: async (attemptId) => {
        inspections += 1
        if (inspections > 1) throw new ProjectError("ATOMIC_WRITE_FAILED", { artifact: "snapshot" })
        return store.inspect(attemptId)
      },
    }))
    const beforeCalls = (await pod.fake.calls()).length

    await expect(failing.recoverTaskWorldPi(pod.attemptId)).resolves.toEqual({
      kind: "unavailable",
      code: "STOP_UNCONFIRMED",
      retryable: true,
      detail: "STORAGE_FAILED",
    })
    expect(inspections).toBe(2)
    expect((await pod.fake.calls()).length).toBe(beforeCalls)
    expect(await readdir(pod.journal)).not.toContain("52-volume-removed.json")
  }, 30_000)

  it("does not mistake historical candidate cleanup without a durable ID for stop proof", async () => {
    const pod = await podFixture({ collector: "ok", removeImageBeforeCreate: CANDIDATE_IMAGE })
    await pod.executor().executeTaskWorldPi(pod.request, confirm)
    const snapshot = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
    expect(snapshot?.pod?.candidateCleaned).toBe(true)
    expect(snapshot?.pod?.gatewayCleanup?.schema).toBe("goppi.task_world_pi_gateway_cleaned.v2")
    expect(snapshot?.container).toBeNull()
    expect(snapshot?.pod?.precreateCheck?.status).toBe("matches_request")
    await rm(join(pod.journal, "52-volume-removed.json"), { force: true })
    await rm(join(pod.journal, "60-task-world-pi-observation.json"), { force: true })
    await rewriteOwner(pod, { pid: UNALLOCATABLE_PID })
    let inspections = 0
    const guarded = podEntry(pod, (store) => ({
      ...store,
      inspect: async (attemptId) => {
        inspections += 1
        if (inspections > 1) throw new ProjectError("ATOMIC_WRITE_FAILED", { artifact: "snapshot" })
        return store.inspect(attemptId)
      },
    }))
    const beforeCalls = (await pod.fake.calls()).length

    await expect(guarded.recoverTaskWorldPi(pod.attemptId)).resolves.toMatchObject({
      kind: "unavailable",
      code: "STOP_UNCONFIRMED",
      retryable: true,
    })
    expect(inspections).toBe(2)
    expect((await pod.fake.calls()).length).toBe(beforeCalls)
  }, 30_000)

  it("defaults an unexpected pre-admission throw to a lock-only result", async () => {
    const pod = await podFixture({ collector: "ok" })
    expect(await pod.executor().executeTaskWorldPi(pod.request, confirm)).toMatchObject({
      kind: "observed",
      cleanup: "removed",
    })
    await rm(join(pod.journal, "52-volume-removed.json"))
    await rm(join(pod.journal, "60-task-world-pi-observation.json"))
    await rewriteOwner(pod, { pid: UNALLOCATABLE_PID })
    let inspections = 0
    const failing = podEntry(pod, (store) => ({
      ...store,
      inspect: async (attemptId) => {
        inspections += 1
        const snapshot = await store.inspect(attemptId)
        if (inspections === 1 || snapshot === null) return snapshot
        return new Proxy(snapshot, {
          get: (target, property, receiver) => {
            if (property === "receipt") throw new Error("unexpected admission failure")
            return Reflect.get(target, property, receiver) as unknown
          },
        })
      },
    }))
    const calls = (await pod.fake.calls()).length

    await expect(failing.recoverTaskWorldPi(pod.attemptId)).resolves.toMatchObject({
      kind: "unavailable",
      code: "STORAGE_FAILED",
      retryable: true,
    })
    expect(inspections).toBe(2)
    expect((await pod.fake.calls()).length).toBe(calls)
    const entries = await readdir(pod.journal)
    expect(entries).toEqual(
      expect.arrayContaining([
        "recovery-00000000-reserved.json",
        "recovery-00000000-released.json",
      ]),
    )
    expect(entries).not.toEqual(
      expect.arrayContaining(["52-volume-removed.json", "60-task-world-pi-observation.json"]),
    )
  }, 30_000)

  it("stops only reserved exact-owned containers after a foreign journal ID", async () => {
    const pod = await podFixture({ collector: "ok", killParentOnCandidateStart: true })
    await runOwnerUntilKilled(pod)
    const foreignId = await replaceJournalCandidateWithForeign(pod)
    const beforeCalls = (await pod.fake.calls()).length
    const beforeState = await pod.fake.state()
    const beforeEntries = await readdir(pod.journal)

    await expect(pod.executor().recoverTaskWorldPi(pod.attemptId)).resolves.toEqual({
      kind: "unavailable",
      code: "RESOURCE_OWNERSHIP_MISMATCH",
      retryable: false,
    })
    const afterState = await pod.fake.state()
    expect(afterState.containers[foreignId]).toEqual(beforeState.containers[foreignId])
    const recoveryCalls = (await pod.fake.calls()).slice(beforeCalls)
    expect(
      recoveryCalls.some((call) => call.argv[1] === "kill" && call.argv.includes(foreignId)),
    ).toBe(false)
    expect(
      recoveryCalls.some(
        (call) =>
          (call.argv[0] === "container" && ["kill", "rm"].includes(call.argv[1] ?? "")) ||
          (call.argv[0] === "volume" && call.argv[1] === "rm"),
      ),
    ).toBe(true)
    expect(
      recoveryCalls.some(
        (call) =>
          (call.argv[0] === "container" && call.argv[1] === "rm") ||
          (call.argv[0] === "volume" && call.argv[1] === "rm"),
      ),
    ).toBe(false)
    expect(
      (await readdir(pod.journal)).filter((entry) => !beforeEntries.includes(entry)).sort(),
    ).toEqual(["recovery-00000000-released.json", "recovery-00000000-reserved.json"])
  }, 30_000)

  it("never treats the journaled gateway ID as candidate stop authority", async () => {
    const pod = await podFixture({ collector: "ok", killParentOnCandidateStart: true })
    await runOwnerUntilKilled(pod)
    const snapshot = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
    const candidateId = snapshot?.container?.container_id
    const gatewayId = snapshot?.pod?.gateway?.container_id
    if (candidateId == null || gatewayId == null)
      throw new Error("fixture did not journal both pod roles")
    await rm(join(pod.journal, "15-mount-checked.json"))
    await rm(join(pod.journal, "20-start-intended.json"))
    const checkpointPath = join(pod.journal, "10-container-created.json")
    const checkpoint = JSON.parse(await readFile(checkpointPath, "utf8")) as Record<string, unknown>
    await writeFile(
      checkpointPath,
      `${canonicalJson({ ...checkpoint, container_id: gatewayId })}\n`,
      { mode: 0o600 },
    )
    const beforeCalls = (await pod.fake.calls()).length

    await expect(pod.executor().recoverTaskWorldPi(pod.attemptId)).resolves.toEqual({
      kind: "unavailable",
      code: "RESOURCE_OWNERSHIP_MISMATCH",
      retryable: false,
    })
    const calls = (await pod.fake.calls()).slice(beforeCalls)
    expect(
      calls.filter((call) => call.argv[1] === "kill" && call.argv.includes(gatewayId)),
    ).toHaveLength(1)
    expect(calls.some((call) => call.argv[1] === "kill" && call.argv.includes(candidateId))).toBe(
      true,
    )
    expect(
      calls.some(
        (call) =>
          (call.argv[0] === "container" && call.argv[1] === "rm") ||
          (call.argv[0] === "volume" && call.argv[1] === "rm"),
      ),
    ).toBe(false)
  }, 30_000)

  it("keeps an unknown candidate pending after a foreign journal ID, while stopping the exact gateway", async () => {
    const pod = await podFixture({ collector: "ok", killParentOnCandidateStart: true })
    await runOwnerUntilKilled(pod)
    const snapshot = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
    const candidateId = snapshot?.container?.container_id
    const gatewayId = snapshot?.pod?.gateway?.container_id
    if (candidateId == null || gatewayId == null)
      throw new Error("fixture did not journal both pod roles")
    const foreignId = await replaceJournalCandidateWithForeign(pod)
    // The foreign ID remains inspectable; only the reserved candidate name becomes unavailable.
    await pod.fake.configure({ failInspect: ["candidate"] })
    const beforeCalls = (await pod.fake.calls()).length

    await expect(pod.executor().recoverTaskWorldPi(pod.attemptId)).resolves.toEqual({
      kind: "unavailable",
      code: "STOP_UNCONFIRMED",
      retryable: true,
      detail: "RESOURCE_OWNERSHIP_MISMATCH",
    })
    const calls = (await pod.fake.calls()).slice(beforeCalls)
    expect(calls.some((call) => call.argv[1] === "kill" && call.argv.includes(foreignId))).toBe(
      false,
    )
    expect(calls.some((call) => call.argv[1] === "kill" && call.argv.includes(candidateId))).toBe(
      false,
    )
    expect(
      calls.filter((call) => call.argv[1] === "kill" && call.argv.includes(gatewayId)),
    ).toHaveLength(1)
    expect(
      calls.some(
        (call) =>
          (call.argv[0] === "container" && call.argv[1] === "rm") ||
          (call.argv[0] === "volume" && call.argv[1] === "rm"),
      ),
    ).toBe(false)
    const state = await pod.fake.state()
    expect(state.containers[candidateId]?.running).toBe(true)
    expect(state.containers[gatewayId]?.running).toBe(false)
  }, 30_000)

  it("prioritizes a gateway whose kill failed over a foreign candidate mismatch", async () => {
    const pod = await podFixture({ collector: "ok", killParentOnCandidateStart: true })
    await runOwnerUntilKilled(pod)
    const snapshot = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
    const gatewayId = snapshot?.pod?.gateway?.container_id
    if (gatewayId == null) throw new Error("fixture did not journal the gateway")
    const foreignId = await replaceJournalCandidateWithForeign(pod)
    await pod.fake.configure({ failKill: ["gateway"] })
    const beforeCalls = (await pod.fake.calls()).length

    await expect(pod.executor().recoverTaskWorldPi(pod.attemptId)).resolves.toEqual({
      kind: "unavailable",
      code: "STOP_UNCONFIRMED",
      retryable: true,
      detail: "RESOURCE_OWNERSHIP_MISMATCH",
    })
    const calls = (await pod.fake.calls()).slice(beforeCalls)
    expect(calls.some((call) => call.argv[1] === "kill" && call.argv.includes(foreignId))).toBe(
      false,
    )
    const killIndex = calls.findIndex(
      (call) => call.argv[1] === "kill" && call.argv.includes(gatewayId),
    )
    expect(killIndex).toBeGreaterThanOrEqual(0)
    expect(calls[killIndex - 1]?.argv).toEqual(
      expect.arrayContaining(["container", "inspect", gatewayId]),
    )
    expect(calls[killIndex + 1]?.argv).toEqual(
      expect.arrayContaining(["container", "inspect", gatewayId]),
    )
    expect((await pod.fake.state()).containers[gatewayId]?.running).toBe(true)
  }, 30_000)

  it("uses the reserved name after one journal-ID inspection failure, then verifies each stop", async () => {
    const pod = await podFixture({ collector: "ok", killParentOnCandidateStart: true })
    await runOwnerUntilKilled(pod)
    const snapshot = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
    const candidateId = snapshot?.container?.container_id
    const gatewayId = snapshot?.pod?.gateway?.container_id
    if (candidateId == null || gatewayId == null)
      throw new Error("fixture did not journal both pod roles")
    await pod.fake.configure({ failInspectOnce: ["candidate"] })
    const beforeCalls = (await pod.fake.calls()).length

    await expect(pod.executor().recoverTaskWorldPi(pod.attemptId)).resolves.toEqual({
      kind: "unavailable",
      code: "STOP_UNCONFIRMED",
      retryable: true,
      detail: "CANDIDATE_INSPECT_UNAVAILABLE",
    })
    const calls = (await pod.fake.calls()).slice(beforeCalls)
    expectEmergencyKillSequence(calls, candidateId)
    expectEmergencyKillSequence(calls, gatewayId)
    const state = await pod.fake.state()
    expect(state.containers[candidateId]?.running).toBe(false)
    expect(state.containers[gatewayId]?.running).toBe(false)
  }, 30_000)

  it("does not kill a foreign ID discovered after its first inspection failed", async () => {
    const pod = await podFixture({ collector: "ok", killParentOnCandidateStart: true })
    await runOwnerUntilKilled(pod)
    const snapshot = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
    const candidateId = snapshot?.container?.container_id
    if (snapshot == null || candidateId == null)
      throw new Error("fixture did not journal the candidate")
    const foreignId = await replaceJournalCandidateWithForeign(pod)
    await pod.fake.configure({ failInspectOnce: ["workload"] })
    const beforeCalls = (await pod.fake.calls()).length

    await expect(pod.executor().recoverTaskWorldPi(pod.attemptId)).resolves.toEqual({
      kind: "unavailable",
      code: "STOP_UNCONFIRMED",
      retryable: true,
      detail: "CANDIDATE_INSPECT_UNAVAILABLE",
    })
    const calls = (await pod.fake.calls()).slice(beforeCalls)
    expect(calls.some((call) => call.argv[1] === "kill" && call.argv.includes(foreignId))).toBe(
      false,
    )
    expectEmergencyKillSequence(calls, candidateId)
    expect((await pod.fake.state()).containers[candidateId]?.running).toBe(false)
  }, 30_000)

  it("resolves an emergency ID inspection failure through the same reserved-name container", async () => {
    const pod = await podFixture({ collector: "ok", killParentOnCandidateStart: true })
    await runOwnerUntilKilled(pod)
    const snapshot = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
    const candidateId = snapshot?.container?.container_id
    if (snapshot == null || candidateId == null)
      throw new Error("fixture did not journal the candidate")
    await rewriteFakeContainer(pod, candidateId, (container) => {
      container.imageId = `sha256:${"f".repeat(64)}`
    })
    const failing = podEntry(pod, (store) => ({
      ...store,
      persistTaskWorldPiRecord: async () => {
        await pod.fake.configure({ failInspectOnce: ["candidate"] })
        throw new ProjectError("ATOMIC_WRITE_FAILED", { artifact: "ownership" })
      },
    }))
    const beforeCalls = (await pod.fake.calls()).length

    await expect(failing.recoverTaskWorldPi(pod.attemptId)).resolves.toMatchObject({
      kind: "unavailable",
      code: "STOP_UNCONFIRMED",
      retryable: true,
    })
    const calls = (await pod.fake.calls()).slice(beforeCalls)
    const killAt = expectEmergencyKillSequence(calls, candidateId)
    const idInspects = calls.flatMap((call, index) =>
      call.argv[1] === "inspect" && call.argv.at(-1) === candidateId ? [index] : [],
    )
    const nameAt = calls.findIndex(
      (call) =>
        call.argv[1] === "inspect" && call.argv.at(-1) === snapshot.reservation.container_name,
    )
    expect(idInspects.length).toBeGreaterThanOrEqual(3)
    expect(nameAt).toBeGreaterThanOrEqual(0)
    expect(nameAt).toBeGreaterThan(idInspects[1] ?? Number.POSITIVE_INFINITY)
    expect(nameAt).toBeLessThan(killAt)
    expect((await pod.fake.state()).containers[candidateId]?.running).toBe(false)
  }, 30_000)

  it("leaves an emergency ID unresolved when its reserved name belongs to a foreign container", async () => {
    const pod = await podFixture({ collector: "ok", killParentOnCandidateStart: true })
    await runOwnerUntilKilled(pod)
    const snapshot = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
    const candidateId = snapshot?.container?.container_id
    if (snapshot == null || candidateId == null)
      throw new Error("fixture did not journal the candidate")
    await rewriteFakeContainer(pod, candidateId, (container) => {
      container.name = `renamed-${randomBytes(8).toString("hex")}`
    })
    const foreignId = execFileSync(
      pod.fake.executable,
      ["create", "--name", snapshot.reservation.container_name, CANDIDATE_IMAGE],
      { encoding: "utf8" },
    ).trim()
    const failing = podEntry(pod, (store) => ({
      ...store,
      persistTaskWorldPiRecord: async () => {
        await pod.fake.configure({ failInspectOnce: ["candidate"] })
        throw new ProjectError("ATOMIC_WRITE_FAILED", { artifact: "ownership" })
      },
    }))
    const beforeCalls = (await pod.fake.calls()).length

    await expect(failing.recoverTaskWorldPi(pod.attemptId)).resolves.toMatchObject({
      kind: "unavailable",
      code: "STOP_UNCONFIRMED",
      retryable: true,
    })
    const calls = (await pod.fake.calls()).slice(beforeCalls)
    const idInspects = calls.flatMap((call, index) =>
      call.argv[1] === "inspect" && call.argv.at(-1) === candidateId ? [index] : [],
    )
    const nameAt = calls.findIndex(
      (call) =>
        call.argv[1] === "inspect" && call.argv.at(-1) === snapshot.reservation.container_name,
    )
    expect(idInspects.length).toBeGreaterThanOrEqual(2)
    expect(nameAt).toBeGreaterThan(idInspects[1] ?? Number.POSITIVE_INFINITY)
    expect(calls.some((call) => call.argv[1] === "kill" && call.argv.includes(candidateId))).toBe(
      false,
    )
    expect(calls.some((call) => call.argv[1] === "kill" && call.argv.includes(foreignId))).toBe(
      false,
    )
    expect((await pod.fake.state()).containers[candidateId]?.running).toBe(true)
  }, 30_000)

  it("keeps a confirmed foreign mismatch after a transient emergency ID inspection failure resolves", async () => {
    const pod = await podFixture({ collector: "ok", killParentOnCandidateStart: true })
    await runOwnerUntilKilled(pod)
    const snapshot = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
    const candidateId = snapshot?.container?.container_id
    const gatewayId = snapshot?.pod?.gateway?.container_id
    if (candidateId == null || gatewayId == null)
      throw new Error("fixture did not journal both pod roles")
    await rewriteFakeContainer(pod, gatewayId, (container) => {
      container.labels["dev.goppi.role"] = "foreign"
    })
    const guarded = podEntry(pod, (store) => ({
      ...store,
      persistTerminalObserved: async (attemptId, receipt) => {
        await pod.fake.configure({ failInspectOnce: ["candidate"] })
        return store.persistTerminalObserved(attemptId, receipt)
      },
    }))

    await expect(guarded.recoverTaskWorldPi(pod.attemptId)).resolves.toEqual({
      kind: "unavailable",
      code: "RESOURCE_OWNERSHIP_MISMATCH",
      retryable: false,
    })
    const state = await pod.fake.state()
    expect(state.containers[candidateId]?.running).toBe(false)
    expect(state.containers[gatewayId]?.running).toBe(true)
  }, 30_000)

  it("keeps a foreign mismatch when the same foreign ID is found by its reserved name", async () => {
    const pod = await podFixture({ collector: "ok", killParentOnCandidateStart: true })
    await runOwnerUntilKilled(pod)
    const snapshot = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
    const candidateId = snapshot?.container?.container_id
    const gatewayId = snapshot?.pod?.gateway?.container_id
    if (snapshot == null || candidateId == null || gatewayId == null)
      throw new Error("fixture did not journal both pod roles")
    await rewriteFakeContainer(pod, candidateId, (container) => {
      container.labels["dev.goppi.role"] = "foreign"
    })
    await pod.fake.configure({ failInspectOrdinal: { candidate: 2 } })
    const beforeCalls = (await pod.fake.calls()).length

    await expect(pod.executor().recoverTaskWorldPi(pod.attemptId)).resolves.toEqual({
      kind: "unavailable",
      code: "RESOURCE_OWNERSHIP_MISMATCH",
      retryable: false,
    })
    const calls = (await pod.fake.calls()).slice(beforeCalls)
    const idInspects = calls.flatMap((call, index) =>
      call.argv[1] === "inspect" && call.argv.at(-1) === candidateId ? [index] : [],
    )
    const nameAt = calls.findIndex(
      (call) =>
        call.argv[1] === "inspect" && call.argv.at(-1) === snapshot.reservation.container_name,
    )
    expect(idInspects).toHaveLength(2)
    expect(nameAt).toBeGreaterThan(idInspects[1] ?? Number.POSITIVE_INFINITY)
    expect(calls.some((call) => call.argv[1] === "kill" && call.argv.includes(candidateId))).toBe(
      false,
    )
    expectEmergencyKillSequence(calls, gatewayId)
    const state = await pod.fake.state()
    expect(state.containers[candidateId]?.running).toBe(true)
    expect(state.containers[gatewayId]?.running).toBe(false)
  }, 30_000)

  it("treats a later reserved-name inspection failure as unknown after the ID was stopped", async () => {
    const pod = await podFixture({ collector: "ok", killParentOnCandidateStart: true })
    await runOwnerUntilKilled(pod)
    const snapshot = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
    const candidateId = snapshot?.container?.container_id
    const gatewayId = snapshot?.pod?.gateway?.container_id
    if (snapshot == null || candidateId == null || gatewayId == null)
      throw new Error("fixture did not journal both pod roles")
    await rewriteFakeContainer(pod, gatewayId, (container) => {
      container.labels["dev.goppi.role"] = "foreign"
    })
    const guarded = podEntry(pod, (store) => ({
      ...store,
      persistTerminalObserved: async (attemptId, receipt) => {
        await pod.fake.configure({ failInspectOrdinal: { candidate: 2 } })
        return store.persistTerminalObserved(attemptId, receipt)
      },
    }))
    const beforeCalls = (await pod.fake.calls()).length

    await expect(guarded.recoverTaskWorldPi(pod.attemptId)).resolves.toEqual({
      kind: "unavailable",
      code: "STOP_UNCONFIRMED",
      retryable: true,
      detail: "RESOURCE_OWNERSHIP_MISMATCH",
    })
    const calls = (await pod.fake.calls()).slice(beforeCalls)
    expect(
      calls.some(
        (call) =>
          call.argv[1] === "inspect" && call.argv.at(-1) === snapshot.reservation.container_name,
      ),
    ).toBe(true)
    expect(calls.some((call) => call.argv[1] === "kill" && call.argv.includes(gatewayId))).toBe(
      false,
    )
    const state = await pod.fake.state()
    expect(state.containers[candidateId]?.running).toBe(false)
    expect(state.containers[gatewayId]?.running).toBe(true)
  }, 30_000)

  it("stops a candidate restarted between its ID and reserved-name inspections", async () => {
    const pod = await podFixture({ collector: "ok", killParentOnCandidateStart: true })
    await runOwnerUntilKilled(pod)
    const snapshot = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
    const candidateId = snapshot?.container?.container_id
    const gatewayId = snapshot?.pod?.gateway?.container_id
    if (candidateId == null || gatewayId == null)
      throw new Error("fixture did not journal both pod roles")
    await rewriteFakeContainer(pod, gatewayId, (container) => {
      container.labels["dev.goppi.role"] = "foreign"
    })
    await pod.fake.configure({ restartOnNameInspectAfterKill: ["candidate"] })
    const beforeCalls = (await pod.fake.calls()).length

    await expect(pod.executor().recoverTaskWorldPi(pod.attemptId)).resolves.toEqual({
      kind: "unavailable",
      code: "RESOURCE_OWNERSHIP_MISMATCH",
      retryable: false,
    })
    const calls = (await pod.fake.calls()).slice(beforeCalls)
    const candidateKills = calls.flatMap((call, index) =>
      call.argv[1] === "kill" && call.argv[2] === candidateId ? [index] : [],
    )
    expect(candidateKills).toHaveLength(2)
    const emergencyKill = candidateKills[1]
    if (emergencyKill === undefined) throw new Error("expected a second candidate stop")
    expect(calls[emergencyKill - 1]?.argv).toEqual(
      expect.arrayContaining(["container", "inspect", candidateId]),
    )
    expect(calls[emergencyKill + 1]?.argv).toEqual(
      expect.arrayContaining(["container", "inspect", candidateId]),
    )
    expect(
      lstatSync(join(pod.root, "fake-docker-info.ndjson.restart-on-name-candidate")).isFile(),
    ).toBe(true)
    const state = await pod.fake.state()
    expect(state.containers[candidateId]?.running).toBe(false)
    expect(state.containers[gatewayId]?.running).toBe(true)
  }, 30_000)

  it("keeps a foreign-ID recovery pending when post-kill gateway inspection is unavailable", async () => {
    const pod = await podFixture({ collector: "ok", killParentOnCandidateStart: true })
    await runOwnerUntilKilled(pod)
    const snapshot = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
    const gatewayId = snapshot?.pod?.gateway?.container_id
    if (gatewayId == null) throw new Error("fixture did not journal the gateway")
    const foreignId = await replaceJournalCandidateWithForeign(pod)
    await pod.fake.configure({ failInspectAfterKill: ["gateway"] })
    const beforeCalls = (await pod.fake.calls()).length

    await expect(pod.executor().recoverTaskWorldPi(pod.attemptId)).resolves.toEqual({
      kind: "unavailable",
      code: "STOP_UNCONFIRMED",
      retryable: true,
      detail: "RESOURCE_OWNERSHIP_MISMATCH",
    })
    const calls = (await pod.fake.calls()).slice(beforeCalls)
    expect(calls.some((call) => call.argv[1] === "kill" && call.argv.includes(foreignId))).toBe(
      false,
    )
    expectEmergencyKillSequence(calls, gatewayId)
    expect((await pod.fake.state()).containers[gatewayId]?.running).toBe(false)
  }, 30_000)

  it("makes no emergency mutation when the Engine changes during final ID inspection", async () => {
    const pod = await podFixture({ collector: "ok", killParentAfterCandidateCreate: true })
    await runOwnerUntilKilled(pod)
    await pod.fake.configure({ retargetEngineOnInspectId: ["candidate"] })
    const failing = podEntry(pod, (store) => ({
      ...store,
      persistContainer: async () => {
        throw new ProjectError("ATOMIC_WRITE_FAILED", { artifact: "10" })
      },
    }))
    const beforeCalls = (await pod.fake.calls()).length

    await expect(failing.recoverTaskWorldPi(pod.attemptId)).resolves.toMatchObject({
      kind: "unavailable",
      code: "STOP_UNCONFIRMED",
      retryable: true,
    })
    const calls = (await pod.fake.calls()).slice(beforeCalls)
    expect(
      calls.some(
        (call) =>
          ["kill", "rm"].includes(call.argv[1] ?? "") ||
          (call.argv[0] === "volume" && call.argv[1] === "rm"),
      ),
    ).toBe(false)
    expect(
      Object.values((await pod.fake.state()).containers).some(
        (container) => container.role === "gateway" && container.running,
      ),
    ).toBe(true)
  }, 30_000)

  it.each([
    "dev.goppi.managed",
    "dev.goppi.attempt",
    "dev.goppi.request-digest",
    "dev.goppi.owner-instance",
    "dev.goppi.project-scope",
    "dev.goppi.role",
  ])(
    "never kills a candidate with a mismatched %s label",
    async (label) => {
      const pod = await podFixture({ collector: "ok", killParentOnCandidateStart: true })
      await runOwnerUntilKilled(pod)
      const snapshot = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
      const candidateId = snapshot?.container?.container_id
      const gatewayId = snapshot?.pod?.gateway?.container_id
      if (candidateId == null || gatewayId == null)
        throw new Error("fixture did not journal both pod roles")
      await rewriteFakeContainer(pod, candidateId, (container) => {
        container.labels[label] = "foreign"
      })
      const beforeCalls = (await pod.fake.calls()).length

      await expect(pod.executor().recoverTaskWorldPi(pod.attemptId)).resolves.toEqual({
        kind: "unavailable",
        code: "RESOURCE_OWNERSHIP_MISMATCH",
        retryable: false,
      })
      const calls = (await pod.fake.calls()).slice(beforeCalls)
      expect(calls.some((call) => call.argv[1] === "kill" && call.argv.includes(candidateId))).toBe(
        false,
      )
      expectEmergencyKillSequence(calls, gatewayId)
      const state = await pod.fake.state()
      expect(state.containers[candidateId]?.running).toBe(true)
      expect(state.containers[gatewayId]?.running).toBe(false)
    },
    30_000,
  )

  it("stops a renamed labels-only candidate after a journal write failure", async () => {
    const pod = await podFixture({ collector: "ok", killParentOnCandidateStart: true })
    await runOwnerUntilKilled(pod)
    const snapshot = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
    const candidateId = snapshot?.container?.container_id
    if (candidateId == null) throw new Error("fixture did not journal the candidate")
    await rewriteFakeContainer(pod, candidateId, (container) => {
      container.name = `renamed-${randomBytes(8).toString("hex")}`
    })
    const failing = podEntry(pod, (store) => ({
      ...store,
      persistTaskWorldPiRecord: async () => {
        throw new ProjectError("ATOMIC_WRITE_FAILED", { artifact: "ownership" })
      },
    }))
    const beforeCalls = (await pod.fake.calls()).length

    await expect(failing.recoverTaskWorldPi(pod.attemptId)).resolves.toMatchObject({
      kind: "unavailable",
      code: "STOP_UNCONFIRMED",
      retryable: true,
    })
    const calls = (await pod.fake.calls()).slice(beforeCalls)
    expectEmergencyKillSequence(calls, candidateId)
    expect((await pod.fake.state()).containers[candidateId]?.running).toBe(false)
    expect(
      calls.some(
        (call) =>
          (call.argv[0] === "container" && call.argv[1] === "rm") ||
          (call.argv[0] === "volume" && call.argv[1] === "rm"),
      ),
    ).toBe(false)
  }, 30_000)

  it("uses lock-held stop authority when the fallback journal identity changes", async () => {
    const pod = await podFixture({ collector: "ok", killParentOnCandidateStart: true })
    await runOwnerUntilKilled(pod)
    const snapshot = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
    const candidateId = snapshot?.container?.container_id
    const gatewayId = snapshot?.pod?.gateway?.container_id
    if (candidateId == null || gatewayId == null)
      throw new Error("fixture did not journal both pod roles")
    const beforeState = await pod.fake.state()
    expect(beforeState.containers[candidateId]?.running).toBe(true)
    expect(beforeState.containers[gatewayId]?.running).toBe(true)
    await rewriteFakeContainer(pod, candidateId, (container) => {
      container.name = `renamed-${randomBytes(8).toString("hex")}`
    })
    const foreignId = execFileSync(
      pod.fake.executable,
      ["create", "--name", `foreign-${randomBytes(8).toString("hex")}`, CANDIDATE_IMAGE],
      { encoding: "utf8" },
    ).trim()
    let actionFailed = false
    let inspections = 0
    const failing = podEntry(pod, (store) => ({
      ...store,
      inspect: async (attemptId) => {
        inspections += 1
        const current = await store.inspect(attemptId)
        return actionFailed && current !== null
          ? { ...current, reservationEnvelopeDigest: `sha256:${"f".repeat(64)}` }
          : current
      },
      persistTaskWorldPiRecord: async () => {
        actionFailed = true
        throw new ProjectError("ATOMIC_WRITE_FAILED", { artifact: "ownership" })
      },
    }))
    const beforeCalls = (await pod.fake.calls()).length

    await expect(failing.recoverTaskWorldPi(pod.attemptId)).resolves.toEqual({
      kind: "unavailable",
      code: "STOP_UNCONFIRMED",
      retryable: true,
      detail: "STORAGE_FAILED",
    })
    expect(actionFailed).toBe(true)
    expect(inspections).toBe(3)
    const calls = (await pod.fake.calls()).slice(beforeCalls)
    expectEmergencyKillSequence(calls, candidateId)
    expectEmergencyKillSequence(calls, gatewayId)
    expect(calls.some((call) => call.argv[1] === "kill" && call.argv.includes(foreignId))).toBe(
      false,
    )
    const afterState = await pod.fake.state()
    expect(afterState.containers[candidateId]?.running).toBe(false)
    expect(afterState.containers[gatewayId]?.running).toBe(false)
    expect(afterState.containers[foreignId]).toBeDefined()
  }, 30_000)

  it.each(["candidate", "gateway"] as const)(
    "skips an uninspectable %s but stops the other exact-owned role",
    async (uninspectable) => {
      const pod = await podFixture({ collector: "ok", killParentOnCandidateStart: true })
      await runOwnerUntilKilled(pod)
      const snapshot = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
      const candidateId = snapshot?.container?.container_id
      const gatewayId = snapshot?.pod?.gateway?.container_id
      if (candidateId == null || gatewayId == null)
        throw new Error("fixture did not journal both pod roles")
      const unavailableId = uninspectable === "candidate" ? candidateId : gatewayId
      const exactId = uninspectable === "candidate" ? gatewayId : candidateId
      await pod.fake.configure({ failInspect: [uninspectable] })
      const beforeCalls = (await pod.fake.calls()).length

      await expect(pod.executor().recoverTaskWorldPi(pod.attemptId)).resolves.toMatchObject({
        kind: "unavailable",
        code: "STOP_UNCONFIRMED",
        retryable: true,
      })
      const calls = (await pod.fake.calls()).slice(beforeCalls)
      expect(
        calls.some((call) => call.argv[1] === "kill" && call.argv.includes(unavailableId)),
      ).toBe(false)
      expect(calls.some((call) => call.argv[1] === "kill" && call.argv.includes(exactId))).toBe(
        true,
      )
      expect(
        calls.some(
          (call) =>
            (call.argv[0] === "container" && call.argv[1] === "rm") ||
            (call.argv[0] === "volume" && call.argv[1] === "rm"),
        ),
      ).toBe(false)
      const state = await pod.fake.state()
      expect(state.containers[unavailableId]?.running).toBe(true)
      expect(state.containers[exactId]?.running).toBe(false)
    },
    30_000,
  )

  it.each(["candidate", "gateway"] as const)(
    "keeps a %s stop pending until post-kill inspection confirms its end",
    async (failingRole) => {
      const pod = await podFixture({ collector: "ok", killParentOnCandidateStart: true })
      await runOwnerUntilKilled(pod)
      const snapshot = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
      const candidateId = snapshot?.container?.container_id
      const gatewayId = snapshot?.pod?.gateway?.container_id
      if (candidateId == null || gatewayId == null)
        throw new Error("fixture did not journal both pod roles")
      await rm(join(pod.journal, "10-container-created.json"))
      await rm(join(pod.journal, "15-mount-checked.json"))
      await rm(join(pod.journal, "20-start-intended.json"))
      await pod.fake.configure({ failKill: [failingRole] })
      const failing = podEntry(pod, (store) => ({
        ...store,
        persistContainer: async () => {
          throw new ProjectError("ATOMIC_WRITE_FAILED", { artifact: "10" })
        },
      }))
      const beforeCalls = (await pod.fake.calls()).length

      await expect(failing.recoverTaskWorldPi(pod.attemptId)).resolves.toMatchObject({
        kind: "unavailable",
        code: "STOP_UNCONFIRMED",
        retryable: true,
      })
      const failingId = failingRole === "candidate" ? candidateId : gatewayId
      const exactId = failingRole === "candidate" ? gatewayId : candidateId
      const calls = (await pod.fake.calls()).slice(beforeCalls)
      const killIndex = calls.findIndex(
        (call) => call.argv[1] === "kill" && call.argv.includes(failingId),
      )
      expect(killIndex).toBeGreaterThanOrEqual(0)
      expect(calls[killIndex - 1]?.argv).toEqual(
        expect.arrayContaining(["container", "inspect", failingId]),
      )
      expect(calls[killIndex + 1]?.argv).toEqual(
        expect.arrayContaining(["container", "inspect", failingId]),
      )
      expect(
        calls.some(
          (call) =>
            (call.argv[0] === "container" && call.argv[1] === "rm") ||
            (call.argv[0] === "volume" && call.argv[1] === "rm"),
        ),
      ).toBe(false)
      const state = await pod.fake.state()
      expect(state.containers[failingId]?.running).toBe(true)
      expect(state.containers[exactId]?.running).toBe(false)
    },
    30_000,
  )

  it("rejects replacement reservation and daemon binding bytes after taking the lock", async () => {
    for (const replacement of ["reservation", "binding"] as const) {
      const pod = await podFixture({ collector: "ok" })
      expect(await pod.executor().executeTaskWorldPi(pod.request, confirm)).toMatchObject({
        kind: "observed",
        cleanup: "removed",
      })
      await rm(join(pod.journal, "52-volume-removed.json"))
      await rm(join(pod.journal, "60-task-world-pi-observation.json"))
      await rewriteOwner(pod, { pid: UNALLOCATABLE_PID })
      const guarded = podEntry(pod, (store) => ({
        ...store,
        reserveRecovery: async (attemptId) => {
          const result = await store.reserveRecovery(attemptId)
          if (result === "reserved")
            await rewriteReservationEnvelope(pod, (stored) =>
              replacement === "reservation"
                ? {
                    ...stored,
                    reservation: {
                      ...(stored["reservation"] as Record<string, unknown>),
                      owner: {
                        ...((stored["reservation"] as Record<string, unknown>)["owner"] as object),
                        instance_id: `replacement-${replacement}`,
                      },
                    },
                  }
                : {
                    ...stored,
                    daemon_binding: {
                      ...(stored["daemon_binding"] as object),
                      context_name: "replacement-context",
                    },
                  },
            )
          return result
        },
      }))
      const calls = (await pod.fake.calls()).length

      await expect(guarded.recoverTaskWorldPi(pod.attemptId)).resolves.toEqual({
        kind: "unavailable",
        code: "STORAGE_FAILED",
        retryable: true,
      })
      expect((await pod.fake.calls()).length).toBe(calls)
      const entries = await readdir(pod.journal)
      expect(entries).toEqual(
        expect.arrayContaining([
          "recovery-00000000-reserved.json",
          "recovery-00000000-released.json",
        ]),
      )
      expect(entries).not.toEqual(
        expect.arrayContaining(["52-volume-removed.json", "60-task-world-pi-observation.json"]),
      )
    }
  }, 30_000)

  it("refuses at lock-time verification a current journal whose reservation changes after a concurrent settlement", async () => {
    const pod = await podFixture({ collector: "ok" })
    expect(await pod.executor().executeTaskWorldPi(pod.request, confirm)).toMatchObject({
      kind: "observed",
      cleanup: "removed",
    })
    await rm(join(pod.journal, "52-volume-removed.json"))
    await rm(join(pod.journal, "60-task-world-pi-observation.json"))
    await rewriteOwner(pod, { pid: UNALLOCATABLE_PID })
    const guarded = podEntry(pod, (store) => ({
      ...store,
      reserveRecovery: async (attemptId) => {
        expect(await pod.executor().recoverTaskWorldPi(attemptId)).toMatchObject({
          kind: "recorded",
          cleanup: "removed",
        })
        await rewriteReservationEnvelope(pod, (stored) => ({
          ...stored,
          reservation: {
            ...(stored["reservation"] as Record<string, unknown>),
            owner: {
              ...((stored["reservation"] as Record<string, unknown>)["owner"] as object),
              instance_id: "settled-replacement",
            },
          },
        }))
        return store.reserveRecovery(attemptId)
      },
    }))
    // reserveRecovery inspects first (bcfd3a0c): the rewritten 00 fails lock-time verification.

    await expect(guarded.recoverTaskWorldPi(pod.attemptId)).resolves.toEqual({
      kind: "unavailable",
      code: "STORAGE_FAILED",
      retryable: true,
      detail: "DOCKER_START_INTENT_INVALID",
    })
  }, 30_000)

  it("confirms the existing Engine session after taking the lock and before cleanup", async () => {
    const pod = await podFixture({ collector: "ok" })
    expect(await pod.executor().executeTaskWorldPi(pod.request, confirm)).toMatchObject({
      kind: "observed",
      cleanup: "removed",
    })
    await rm(join(pod.journal, "52-volume-removed.json"))
    await rm(join(pod.journal, "60-task-world-pi-observation.json"))
    await rewriteOwner(pod, { pid: UNALLOCATABLE_PID })
    const guarded = podEntry(pod, (store) => ({
      ...store,
      reserveRecovery: async (attemptId) => {
        const result = await store.reserveRecovery(attemptId)
        if (result === "reserved") await pod.fake.configure({ retargetEngineOnInfo: 1 })
        return result
      },
    }))
    const calls = (await pod.fake.calls()).length

    await expect(guarded.recoverTaskWorldPi(pod.attemptId)).resolves.toEqual({
      kind: "unavailable",
      code: "DOCKER_UNAVAILABLE",
      retryable: true,
    })
    expect((await pod.fake.calls()).length).toBe(calls)
    expect(await readdir(pod.journal)).not.toEqual(
      expect.arrayContaining(["52-volume-removed.json", "60-task-world-pi-observation.json"]),
    )
  }, 30_000)
})

function expectEmergencyKillSequence(calls: readonly FakeDockerPiCall[], id: string): number {
  const indices = calls.flatMap((call, index) =>
    call.argv[0] === "container" && call.argv[1] === "kill" && call.argv[2] === id ? [index] : [],
  )
  expect(indices).toHaveLength(1)
  const index = indices[0]
  if (index === undefined) throw new Error("expected one emergency kill")
  expect(calls[index - 1]?.argv).toEqual(expect.arrayContaining(["container", "inspect", id]))
  expect(calls[index + 1]?.argv).toEqual(expect.arrayContaining(["container", "inspect", id]))
  return index
}

function expectContainerListCalls(
  calls: readonly FakeDockerPiCall[],
  count: number,
): FakeDockerPiCall[] {
  const listed = calls.filter((call) => call.argv[0] === "container" && call.argv[1] === "ls")
  expect(listed).toHaveLength(count)
  return listed
}

function expectExactDiscoveryList(
  call: FakeDockerPiCall | undefined,
  labels: Readonly<Record<string, string>>,
): void {
  if (call === undefined) throw new Error("expected one container list call")
  const keys = [
    "dev.goppi.managed",
    "dev.goppi.attempt",
    "dev.goppi.request-digest",
    "dev.goppi.owner-instance",
    "dev.goppi.project-scope",
    "dev.goppi.role",
  ] as const
  expect(call.argv).toEqual([
    "container",
    "ls",
    "--all",
    "--no-trunc",
    "--quiet",
    ...keys.flatMap((key) => ["--filter", `label=${key}=${labels[key]}`]),
  ])
}

function createFakeContainerWithLabels(
  pod: Readonly<{ fake: { executable: string } }>,
  name: string,
  image: string,
  labels: Readonly<Record<string, string>>,
): string {
  return execFileSync(
    pod.fake.executable,
    [
      "create",
      "--name",
      name,
      ...Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]),
      image,
    ],
    { encoding: "utf8" },
  ).trim()
}

async function prepareRenamedPreIdCandidate(
  pod: Awaited<ReturnType<typeof podFixture>>,
  running: boolean,
): Promise<{
  candidateId: string
  gatewayId: string
  labels: Readonly<Record<string, string>>
}> {
  await runOwnerUntilKilled(pod)
  const snapshot = await (await openDockerAttemptReader(pod.projectRoot)).inspect(pod.attemptId)
  const gatewayId = snapshot?.pod?.gateway?.container_id
  if (gatewayId == null) throw new Error("fixture gateway is missing")
  const candidate = Object.entries((await pod.fake.state()).containers).find(
    ([, container]) => container.role === "candidate",
  )
  if (candidate === undefined) throw new Error("fixture candidate is missing")
  await rewriteFakeContainer(pod, candidate[0], (container) => {
    container.name = `renamed-${randomBytes(8).toString("hex")}`
  })
  if (running) execFileSync(pod.fake.executable, ["start", candidate[0]])
  const labels = (await pod.fake.state()).containers[candidate[0]]?.labels
  if (labels === undefined) throw new Error("fixture labels are missing")
  return { candidateId: candidate[0], gatewayId, labels }
}

async function rewriteFakeContainer(
  pod: Readonly<{ root: string }>,
  id: string,
  change: (container: { name: string; imageId: string; labels: Record<string, string> }) => void,
): Promise<void> {
  const path = join(pod.root, "fake-docker-state.json")
  const state = JSON.parse(await readFile(path, "utf8")) as {
    containers: Record<string, { name: string; imageId: string; labels: Record<string, string> }>
  }
  const container = state.containers[id]
  if (container === undefined) throw new Error("fixture container is missing")
  change(container)
  await writeFile(path, JSON.stringify(state))
}

async function replaceJournalCandidateWithForeign(
  pod: Readonly<{ journal: string; fake: { executable: string } }>,
): Promise<string> {
  await rm(join(pod.journal, "15-mount-checked.json"))
  await rm(join(pod.journal, "20-start-intended.json"))
  const checkpointPath = join(pod.journal, "10-container-created.json")
  const checkpoint = JSON.parse(await readFile(checkpointPath, "utf8")) as Record<string, unknown>
  const foreignId = execFileSync(
    pod.fake.executable,
    ["create", "--name", `foreign-${randomBytes(8).toString("hex")}`, CANDIDATE_IMAGE],
    { encoding: "utf8" },
  ).trim()
  await writeFile(
    checkpointPath,
    `${canonicalJson({ ...checkpoint, container_id: foreignId })}\n`,
    {
      mode: 0o600,
    },
  )
  return foreignId
}

function hideGatewayLocator(store: DockerAttemptStore): DockerAttemptStore {
  return {
    ...store,
    inspect: async (attemptId) => {
      const snapshot = await store.inspect(attemptId)
      return snapshot?.pod === undefined || snapshot.pod === null
        ? snapshot
        : { ...snapshot, pod: { ...snapshot.pod, gateway: null } }
    },
  }
}
