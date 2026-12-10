import { execFileSync } from "node:child_process"
import { cp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import * as acceptanceRun from "../../src/application/task-world/acceptance-run.js"
import { runTaskWorldAcceptanceTest } from "../../src/application/task-world/acceptance-run.js"
import { readTaskWorldAcceptanceSummary } from "../../src/application/task-world/acceptance-service.js"
import {
  calibrateTaskWorldAcceptance,
  readTaskWorldCalibration,
} from "../../src/application/task-world/calibration-service.js"
import { readTaskWorldTask } from "../../src/application/task-world/task-service.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import { TASK_WORLD_ISOLATED_JUDGE_PROFILE } from "../../src/contracts/task-world-acceptance.js"
import {
  sealTaskWorldCalibrationControlRecordV2,
  sealTaskWorldCalibrationResultV2,
} from "../../src/contracts/task-world-calibration.js"
import { createLocalDockerExecutor } from "../../src/runtime/docker-executor.js"
import { openDockerAttemptReader } from "../../src/runtime/docker-store.js"
import { openTaskWorldCalibrationStore } from "../../src/runtime/task-world-calibration-store.js"
import {
  calibrationInput,
  cleanupCalibrationFixtures,
  controlRecord,
  FAKE_CALIBRATION_TIMEOUT_MS,
  fakeDocker,
  readyTask,
  rewriteBoundReservation,
  STATE_ACCEPT,
} from "../task-world/calibration-service-fixture.js"
import { UNALLOCATABLE_PID } from "./unallocatable-pid.js"

const injected = vi.hoisted(() => ({
  failRepairWrite: false,
  onRepairWrite: null as null | (() => Promise<void>),
}))
vi.mock("../../src/project/immutable-artifacts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/project/immutable-artifacts.js")>()
  return {
    ...actual,
    writeImmutableProjectJson: async (
      ...args: Parameters<typeof actual.writeImmutableProjectJson>
    ) => {
      if (injected.failRepairWrite && String(args[1]).endsWith("/40-base.json")) {
        injected.failRepairWrite = false
        throw Object.assign(new Error("EIO: repair write"), { code: "EIO", syscall: "write" })
      }
      if (String(args[1]).endsWith("/40-base.json")) await injected.onRepairWrite?.()
      return actual.writeImmutableProjectJson(...args)
    },
  }
})

const describeFake = process.platform === "win32" ? describe.skip : describe
afterEach(async () => {
  vi.restoreAllMocks()
  injected.failRepairWrite = false
  injected.onRepairWrite = null
  await cleanupCalibrationFixtures()
})

describeFake("isolated calibration pre-mount start evidence", () => {
  it(
    "does not seal a retryable historical-shaped executor result",
    async () => {
      const fixture = await readyTask()
      const fake = await fakeDocker(fixture, { calibrationAccept: STATE_ACCEPT })
      vi.spyOn(acceptanceRun, "runTaskWorldAcceptanceTest").mockResolvedValue({
        execution: {
          kind: "unavailable",
          code: "MOUNT_POLICY_MISMATCH",
          detail: "PRE_MOUNT_START_PROFILE_UNSUPPORTED",
          retryable: true,
        },
        concluded: null,
        journaled: false,
      })
      const view = await calibrateTaskWorldAcceptance({
        ...calibrationInput(fixture),
        docker_executable: fake.executable,
      })
      expect(view).toMatchObject({ state: "in_progress", next_action: "retry_calibration" })
      expect(acceptanceRun.runTaskWorldAcceptanceTest).toHaveBeenCalled()
      const slot = join(
        fixture.projectRoot,
        ".goppi/task-world-tests",
        fixture.taskId,
        fixture.testId,
        "40-base.json",
      )
      await expect(readFile(slot)).rejects.toMatchObject({ code: "ENOENT" })
    },
    FAKE_CALIBRATION_TIMEOUT_MS,
  )

  it(
    "keeps Docker's external start operationally unknown without running a judge",
    async () => {
      const fixture = await readyTask()
      const fake = await fakeDocker(fixture, {
        calibrationAccept: STATE_ACCEPT,
        createStarted: true,
      })
      const view = await calibrateTaskWorldAcceptance({
        ...calibrationInput(fixture),
        docker_executable: fake.executable,
      })
      expect(view).toMatchObject({
        state: "unknown",
        observed_verdicts: 0,
        next_action: "repair_evidence",
      })
      expect(view.next_action).not.toBe("retry_calibration")
      const base = await controlRecord(fixture, "base")
      expect(base).toMatchObject({
        verdict: "unknown",
        evidence_state: "operational_unknown",
        judge: null,
      })
      const attemptId = base.exercise?.attempt_id
      if (attemptId === undefined) throw new Error("base exercise attempt missing")
      const journal = join(fixture.projectRoot, ".goppi/docker-attempts", attemptId)
      const reserved = JSON.parse(
        await readFile(join(journal, "00-reserved.json"), "utf8"),
      ) as Record<string, unknown>
      expect(reserved).toMatchObject({
        schema: "goppi.docker_attempt_reservation_bound.v2",
        journal_profile: "task_world_calibration_pre_mount_closure.v1",
      })
      await expect(
        (await openDockerAttemptReader(fixture.projectRoot)).inspect(attemptId),
      ).resolves.toMatchObject({
        startIntended: false,
        runObserved: null,
        receipt: {
          termination_reason: "outcome_unknown_after_start",
          observed_started_at: expect.any(String),
          output_available: false,
        },
      })
      expect(await readdir(journal)).not.toContain("22-run-observed.json")
      expect((await fake.calls()).filter((call) => call.argv[0] === "start")).toHaveLength(0)
    },
    FAKE_CALIBRATION_TIMEOUT_MS,
  )

  it(
    "routes an unfinished historical external start to repair without a judge or terminal",
    async () => {
      const fixture = await readyTask()
      const fake = await fakeDocker(fixture, {
        calibrationAccept: STATE_ACCEPT,
        failInspect: ["workload"],
      })
      const input = { ...calibrationInput(fixture), docker_executable: fake.executable }
      expect(await calibrateTaskWorldAcceptance(input)).toMatchObject({
        state: "in_progress",
        next_action: "retry_calibration",
      })
      const stored = await (
        await openTaskWorldCalibrationStore(fixture.projectRoot, fixture.taskId, fixture.testId)
      ).inspect()
      if (stored.intent?.schema !== "goppi.task_world_calibration_intent.v2")
        throw new Error("v2 calibration intent missing")
      const attemptId = stored.intent.controls[0]?.exercise_attempt_id
      if (attemptId === undefined || attemptId === null) throw new Error("exercise missing")
      const journal = join(fixture.projectRoot, ".goppi/docker-attempts", attemptId)
      const snapshot = await (await openDockerAttemptReader(fixture.projectRoot)).inspect(attemptId)
      const containerId = snapshot?.container?.container_id
      if (containerId === undefined) throw new Error("container missing")
      await rewriteBoundReservation(
        join(journal, "00-reserved.json"),
        (reservation) => ({
          ...reservation,
          owner: { ...(reservation["owner"] as object), pid: UNALLOCATABLE_PID },
        }),
        true,
      )
      execFileSync(fake.executable, ["start", containerId])
      await fake.configure({ failInspect: [] })
      injected.failRepairWrite = true
      await expect(calibrateTaskWorldAcceptance(input)).rejects.toMatchObject({ code: "EIO" })
      expect(
        await readTaskWorldCalibration(fixture.projectRoot, fixture.taskId, fixture.testId),
      ).toMatchObject({
        next_action: "retry_calibration",
      })
      injected.onRepairWrite = async () => {
        expect((await fake.state()).containers).toEqual({})
      }
      const view = await calibrateTaskWorldAcceptance(input)
      expect(view).toMatchObject({
        state: "in_progress",
        recorded_controls: 0,
        observed_verdicts: 0,
        next_action: "repair_evidence",
      })
      const repairPath = join(
        fixture.projectRoot,
        ".goppi/task-world-tests",
        fixture.taskId,
        fixture.testId,
        "40-base.json",
      )
      const repairBytes = await readFile(repairPath, "utf8")
      expect(JSON.parse(repairBytes)).toMatchObject({
        schema: "goppi.task_world_calibration_repair_required.v1",
        code: "MOUNT_POLICY_MISMATCH",
        detail: "PRE_MOUNT_START_PROFILE_UNSUPPORTED",
        retryable: false,
        docker_snapshot_digest: expect.any(String),
      })
      const calls = (await fake.calls()).length
      expect(
        await readTaskWorldCalibration(fixture.projectRoot, fixture.taskId, fixture.testId),
      ).toMatchObject({ recorded_controls: 0, next_action: "repair_evidence" })
      expect(
        await readTaskWorldAcceptanceSummary(fixture.projectRoot, fixture.taskId, fixture.testId),
      ).toMatchObject({ state: "calibration_repair_required", next_action: "repair_evidence" })
      expect(await readTaskWorldTask(fixture.projectRoot, fixture.taskId)).toMatchObject({
        independent_acceptance: "calibration_repair_required",
        next_action: "repair_evidence",
      })
      expect(await calibrateTaskWorldAcceptance(input)).toMatchObject({
        next_action: "repair_evidence",
      })
      expect((await fake.calls()).length).toBe(calls)
      expect(await readFile(repairPath, "utf8")).toBe(repairBytes)
      const marker = JSON.parse(repairBytes) as Record<string, unknown>
      for (const field of [
        "intent_digest",
        "request_digest",
        "docker_snapshot_digest",
        "reservation_record_sha256",
        "owner_scope_record_sha256",
        "container_record_sha256",
      ]) {
        const { content_digest: _digest, ...payload } = marker
        const forged = { ...payload, [field]: `sha256:${"f".repeat(64)}` }
        await writeFile(
          repairPath,
          `${canonicalJson({
            ...forged,
            content_digest: calculateLengthPrefixedSha256([
              "goppi:task-world-calibration-repair-required:v1",
              canonicalJson(forged),
            ]),
          })}\n`,
        )
        await expect(
          readTaskWorldCalibration(fixture.projectRoot, fixture.taskId, fixture.testId),
        ).rejects.toThrow("TASK_WORLD_CALIBRATION_REPAIR_BINDING_INVALID")
        await writeFile(repairPath, repairBytes)
      }
      for (const artifact of [
        "00-reserved.json",
        "01-owner-pid-namespace.json",
        "10-container-created.json",
      ]) {
        const path = join(journal, artifact)
        const bytes = await readFile(path, "utf8")
        await writeFile(path, "{}\n")
        await expect(
          readTaskWorldCalibration(fixture.projectRoot, fixture.taskId, fixture.testId),
        ).rejects.toThrow()
        await writeFile(path, bytes)
      }
      for (const artifact of [
        "41-reference.json",
        "50-calibration-result.json",
        "60-attempt-acceptance.json",
      ]) {
        const path = join(
          fixture.projectRoot,
          ".goppi/task-world-tests",
          fixture.taskId,
          fixture.testId,
          artifact,
        )
        await writeFile(path, "{}\n")
        await expect(
          readTaskWorldCalibration(fixture.projectRoot, fixture.taskId, fixture.testId),
        ).rejects.toThrow()
        await rm(path)
      }
      const final = await (await openDockerAttemptReader(fixture.projectRoot)).inspect(attemptId)
      expect(final?.receipt).toBeNull()
      expect(final?.terminalObserved).toBeNull()
      if (
        final?.reservation.schema !== "goppi.docker_attempt_reservation.v4" ||
        final.reservation.request.profile !== TASK_WORLD_ISOLATED_JUDGE_PROFILE
      )
        throw new Error("isolated historical reservation missing")
      injected.failRepairWrite = true
      const reopened = await openTaskWorldCalibrationStore(
        fixture.projectRoot,
        fixture.taskId,
        fixture.testId,
      )
      const repair = {
        kind: "repair_required" as const,
        request: final.reservation.request,
        execution: {
          kind: "unavailable" as const,
          code: "MOUNT_POLICY_MISMATCH" as const,
          detail: "PRE_MOUNT_START_PROFILE_UNSUPPORTED" as const,
          retryable: false as const,
        },
      }
      expect((await reopened.publishRepairRequired(repair)).repairRequired).toMatchObject({
        content_digest: marker["content_digest"],
      })
      expect(injected.failRepairWrite).toBe(true)
      injected.failRepairWrite = false
      await expect(
        reopened.publishRepairRequired({
          ...repair,
          execution: { ...repair.execution, retryable: true },
        } as unknown as typeof repair),
      ).rejects.toThrow("TASK_WORLD_CALIBRATION_REPAIR_BINDING_INVALID")
      const executor = createLocalDockerExecutor({
        projectRoot: fixture.projectRoot,
        dockerExecutable: fake.executable,
      })
      const execute = vi
        .fn()
        .mockResolvedValueOnce({
          kind: "unavailable",
          code: "ATTEMPT_IN_PROGRESS",
          retryable: true,
        })
        .mockResolvedValueOnce({
          kind: "unavailable",
          code: "MOUNT_POLICY_MISMATCH",
          detail: "PRE_MOUNT_START_PROFILE_UNSUPPORTED",
          retryable: true,
        })
      const retryableRun = await runTaskWorldAcceptanceTest({
        projectRoot: fixture.projectRoot,
        request: final.reservation.request,
        executor: {
          ...executor,
          executeTaskWorldCalibration: execute,
          recoverTaskWorldCalibration: vi.fn().mockResolvedValue({
            kind: "unavailable",
            code: "MOUNT_POLICY_MISMATCH",
            detail: "PRE_MOUNT_START_PROFILE_UNSUPPORTED",
            retryable: true,
          }),
        },
      })
      expect(execute).toHaveBeenCalledTimes(2)
      expect(retryableRun).toMatchObject({
        execution: { kind: "unavailable", retryable: true },
        concluded: null,
      })
      const first = stored.intent.controls.find(
        (control) => control.control_id === "forged_verdict",
      )
      if (first === undefined) throw new Error("forged-verdict control missing")
      const regular = sealTaskWorldCalibrationControlRecordV2({
        schema: "goppi.task_world_calibration_control.v2",
        task_id: fixture.taskId,
        test_id: fixture.testId,
        intent_digest: stored.intent.content_digest,
        control_id: first.control_id,
        commit_oid: first.commit_oid,
        tree_oid: first.tree_oid,
        exercise: null,
        observation_inventory_digest: null,
        judge: null,
        verdict: "unknown",
        evidence_state: "operational_unknown",
        reason_code: "mount_policy_mismatch",
        verdict_integrity: "candidate_code_outside_judge_container",
        producer_authenticity: "project_local_not_established",
      })
      await expect(reopened.publishControl(regular)).rejects.toThrow(
        "TASK_WORLD_CALIBRATION_INTENT_MISSING",
      )
      const blockedResult = sealTaskWorldCalibrationResultV2({
        schema: "goppi.task_world_calibration_result.v2",
        task_id: fixture.taskId,
        test_id: fixture.testId,
        intent_digest: stored.intent.content_digest,
        control_record_digests: stored.intent.controls.map(() => `sha256:${"f".repeat(64)}`),
        status: "unknown",
        alternative_status: "not_available_declared",
        exercise_emits_verdict_protocol: false,
        reviewer_identity: "not_authenticated",
        execution_authority: "none",
      })
      await expect(reopened.publishResult(blockedResult)).rejects.toThrow(
        "TASK_WORLD_CALIBRATION_INTENT_MISSING",
      )
      const evidenceBefore = await (
        await openDockerAttemptReader(fixture.projectRoot)
      ).inspectEvidence(attemptId)
      expect(marker["docker_snapshot_digest"]).toBe(evidenceBefore.snapshot_digest)
      const backup = `${journal}.original`
      await rename(journal, backup)
      try {
        await cp(backup, journal, { recursive: true })
        const evidenceAfter = await (
          await openDockerAttemptReader(fixture.projectRoot)
        ).inspectEvidence(attemptId)
        expect(evidenceAfter.snapshot_digest).not.toBe(evidenceBefore.snapshot_digest)
        expect(evidenceAfter.namespace_identity).not.toEqual(evidenceBefore.namespace_identity)
        expect(evidenceAfter.record_digests).toEqual(evidenceBefore.record_digests)
        await expect(
          readTaskWorldCalibration(fixture.projectRoot, fixture.taskId, fixture.testId),
        ).rejects.toThrow("TASK_WORLD_CALIBRATION_REPAIR_BINDING_INVALID")
      } finally {
        await rm(journal, { recursive: true, force: true })
        await rename(backup, journal)
      }
      expect((await fake.state()).containers).toEqual({})
    },
    FAKE_CALIBRATION_TIMEOUT_MS,
  )
})
