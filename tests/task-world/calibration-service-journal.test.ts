import { chmod, readdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"
import { calibrateTaskWorldAcceptance } from "../../src/application/task-world/calibration-service.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import {
  sealTaskWorldCalibrationControlRecordV2,
  type TaskWorldCalibrationIntentV2,
} from "../../src/contracts/task-world-calibration.js"
import {
  type TaskWorldDockerRequestV4,
  taskWorldBaseInventoryDigest,
  taskWorldIsolatedRunLimits,
  validateTaskWorldDockerRequestV4,
} from "../../src/runtime/docker-contracts.js"
import {
  TASK_WORLD_JUDGE_SCRIPT_TARGET,
  taskWorldIsolatedLoaderSource,
} from "../../src/runtime/task-world-calibration-loader.js"
import {
  openTaskWorldCalibrationStore,
  taskWorldCalibrationControlRequestBound,
  taskWorldIsolatedControlRequestBound,
} from "../../src/runtime/task-world-calibration-store.js"
import { UNALLOCATABLE_PID } from "../runtime/unallocatable-pid.js"
import {
  calibrationInput,
  cleanupCalibrationFixtures,
  controlRecord,
  FAKE_CALIBRATION_TIMEOUT_MS,
  fakeDocker,
  forgetJudge,
  readyTask,
  rewriteBoundReservation,
  STATE_ACCEPT,
  testStore,
} from "./calibration-service-fixture.js"

// The fake Docker CLI is a Node script and the v4 source checks need POSIX ownership.
const describeFake = process.platform === "win32" ? describe.skip : describe
afterEach(cleanupCalibrationFixtures)

// One of three calibration service files, with calibration-service and
// calibration-service-output, kept apart so Vitest's shards can run them at once
// (docs/LOCAL_CI.md). Here: what a journaled control may resume and what its record binds.
describeFake("task-world calibration against a fake Docker CLI (no daemon)", () => {
  it(
    "refuses to resume a journaled control whose request is not this control's, before running it",
    async () => {
      const fixture = await readyTask()
      const fake = await fakeDocker(fixture, { calibrationAccept: STATE_ACCEPT })
      const input = { ...calibrationInput(fixture), docker_executable: fake.executable }
      await calibrateTaskWorldAcceptance(input)
      const base = await controlRecord(fixture, "base")
      const attemptId = base.exercise?.attempt_id ?? ""
      await forgetJudge(fixture, base)
      await rm(join(testStore(fixture), "40-base.json"))
      await rm(join(testStore(fixture), "50-calibration-result.json"))
      // The base control's exercise journal holds only a reservation, now a valid one for the
      // reference control's exercise: resuming it would run another control's input under the base
      // control.
      const journal = join(fixture.projectRoot, ".goppi/docker-attempts", attemptId)
      for (const name of await readdir(journal))
        if (name !== "00-reserved.json" && name !== "01-owner-pid-namespace.json")
          await rm(join(journal, name), { recursive: true })
      const reservationPath = join(journal, "00-reserved.json")
      await rewriteBoundReservation(reservationPath, (reservation) => {
        const request = reservation["request"] as TaskWorldDockerRequestV4
        const other = {
          ...request,
          workspace: { ...request.workspace, control_id: "reference" as const },
        }
        const validated = validateTaskWorldDockerRequestV4(other)
        if (!validated.ok) throw new Error(validated.code)
        return { ...reservation, request: other, request_digest: validated.requestDigest }
      })
      const calls = (await fake.calls()).length
      await expect(calibrateTaskWorldAcceptance(input)).rejects.toMatchObject({
        code: "calibration_evidence_invalid",
      })
      expect((await fake.calls()).length).toBe(calls)
    },
    FAKE_CALIBRATION_TIMEOUT_MS,
  )

  it(
    "refuses to resume a journaled judge over another observation, before running or recording it",
    async () => {
      const fixture = await readyTask()
      const fake = await fakeDocker(fixture, { calibrationAccept: STATE_ACCEPT })
      const input = { ...calibrationInput(fixture), docker_executable: fake.executable }
      await calibrateTaskWorldAcceptance(input)
      const base = await controlRecord(fixture, "base")
      await rm(join(testStore(fixture), "40-base.json"))
      await rm(join(testStore(fixture), "50-calibration-result.json"))
      // The base control's judge journal holds only a reservation, left by an owner that is gone:
      // a valid judge request, but over an observation whose stdout is not its exercise's.
      const journal = join(
        fixture.projectRoot,
        ".goppi/docker-attempts",
        base.judge?.attempt_id ?? "",
      )
      for (const name of await readdir(journal))
        if (name !== "00-reserved.json" && name !== "01-owner-pid-namespace.json")
          await rm(join(journal, name), { recursive: true })
      await rewriteBoundReservation(join(journal, "00-reserved.json"), (reservation) => {
        const request = reservation["request"] as TaskWorldDockerRequestV4
        const files = request.workspace.files.map((file) =>
          file.path === "stdout" ? { ...file, sha256: `sha256:${"7".repeat(64)}` } : file,
        )
        const inventory = taskWorldBaseInventoryDigest(files)
        const other = {
          ...request,
          argv: [
            ...request.argv.slice(0, 2),
            taskWorldIsolatedLoaderSource({
              workspaceInventoryDigest: inventory,
              scriptSha256: request.test.sha256,
              scriptTarget: TASK_WORLD_JUDGE_SCRIPT_TARGET,
              injection: "none",
            }),
          ],
          workspace: { ...request.workspace, files, inventory_digest: inventory },
        }
        const validated = validateTaskWorldDockerRequestV4(other)
        if (!validated.ok) throw new Error(validated.code)
        return {
          ...reservation,
          owner: { ...(reservation["owner"] as object), pid: UNALLOCATABLE_PID },
          request: other,
          request_digest: validated.requestDigest,
        }
      })
      const calls = (await fake.calls()).length
      await expect(calibrateTaskWorldAcceptance(input)).rejects.toMatchObject({
        code: "calibration_evidence_invalid",
      })
      expect((await fake.calls()).length).toBe(calls)
      // Nothing was recorded, so the store still reads.
      const store = await openTaskWorldCalibrationStore(
        fixture.projectRoot,
        fixture.taskId,
        fixture.testId,
      )
      expect((await store.inspect()).controls.map((record) => record.control_id)).not.toContain(
        "base",
      )
    },
    FAKE_CALIBRATION_TIMEOUT_MS,
  )

  it(
    "refuses to write a judge-less control record whose exercise established an observation",
    async () => {
      const fixture = await readyTask()
      const fake = await fakeDocker(fixture, { calibrationAccept: STATE_ACCEPT })
      await calibrateTaskWorldAcceptance({
        ...calibrationInput(fixture),
        docker_executable: fake.executable,
      })
      const store = await openTaskWorldCalibrationStore(
        fixture.projectRoot,
        fixture.taskId,
        fixture.testId,
      )
      const base = await controlRecord(fixture, "base")
      // With no judge journal left, only the exercise's run shows the observation the record denies.
      await forgetJudge(fixture, base)
      await rm(join(testStore(fixture), "50-calibration-result.json"))
      await rm(join(testStore(fixture), "40-base.json"))
      const { content_digest: _digest, ...payload } = base
      const omitted = sealTaskWorldCalibrationControlRecordV2({
        ...payload,
        observation_inventory_digest: null,
        judge: null,
        verdict: "unknown",
        evidence_state: "operational_unknown",
        reason_code: "exercise_output_unavailable",
      })
      // The store checks a record as it would read it before writing it.
      await expect(store.publishControl(omitted)).rejects.toThrow(
        "TASK_WORLD_CALIBRATION_DOCKER_BINDING_INVALID",
      )
      expect(await readdir(testStore(fixture))).not.toContain("40-base.json")
      await writeFile(join(testStore(fixture), "40-base.json"), `${canonicalJson(omitted)}\n`, {
        mode: 0o600,
      })
      await expect(store.inspect()).rejects.toThrow("TASK_WORLD_CALIBRATION_DOCKER_BINDING_INVALID")
    },
    FAKE_CALIBRATION_TIMEOUT_MS,
  )

  it(
    "checks a record against a calibration read handed in only when a store returned it for the test",
    async () => {
      const fixture = await readyTask()
      const fake = await fakeDocker(fixture, { calibrationAccept: STATE_ACCEPT })
      await calibrateTaskWorldAcceptance({
        ...calibrationInput(fixture),
        docker_executable: fake.executable,
      })
      const store = await openTaskWorldCalibrationStore(
        fixture.projectRoot,
        fixture.taskId,
        fixture.testId,
      )
      const read = await store.inspect()
      if (read.result?.schema !== "goppi.task_world_calibration_result.v2")
        throw new Error("calibration result missing")
      // Published again against the read handed in, a record is `existing`, and the publication
      // returns the calibration as it then stands.
      const base = await controlRecord(fixture, "base")
      expect(await store.publishControl(base, read)).toEqual(read)
      expect(await store.publishControl(base, await store.inspectPublic())).toEqual(read)
      expect(await store.publishResult(read.result)).toEqual(read)
      // A copy, or another test's read, is no read this test's store returned.
      const otherTest = `test-${(fixture.testId.endsWith("0") ? "1" : "0").repeat(32)}`
      const elsewhere = await (
        await openTaskWorldCalibrationStore(fixture.projectRoot, fixture.taskId, otherTest)
      ).inspect()
      for (const foreign of [{ ...read }, elsewhere]) {
        await expect(store.publishControl(base, foreign)).rejects.toThrow(
          "TASK_WORLD_CALIBRATION_EVIDENCE_INVALID",
        )
      }
      // A read handed in may predate the control's runs. Its intent is read again before the write:
      // with the intent since removed, the whole calibration refuses as a new read would, and the
      // record is not written beside the other controls left without their intent.
      for (const name of [
        "50-calibration-result.json",
        "40-base.json",
        "30-calibration-intent.json",
      ])
        await rm(join(testStore(fixture), name))
      await expect(store.publishControl(base, read)).rejects.toThrow(
        "TASK_WORLD_CALIBRATION_ORPHAN_RECORD",
      )
      expect(await readdir(testStore(fixture))).not.toContain("40-base.json")
    },
    FAKE_CALIBRATION_TIMEOUT_MS,
  )

  it(
    "throws a stored-output read that may clear instead of judging a record by it",
    async () => {
      const fixture = await readyTask()
      const fake = await fakeDocker(fixture, { calibrationAccept: STATE_ACCEPT })
      await calibrateTaskWorldAcceptance({
        ...calibrationInput(fixture),
        docker_executable: fake.executable,
      })
      const base = await controlRecord(fixture, "base")
      const output = join(
        fixture.projectRoot,
        ".goppi/docker-attempts",
        base.exercise?.attempt_id ?? "",
        "25-calibration-output.json",
      )
      // An output the reader cannot open now may open later: no verdict on the record follows.
      await chmod(output, 0o000)
      try {
        const store = await openTaskWorldCalibrationStore(
          fixture.projectRoot,
          fixture.taskId,
          fixture.testId,
        )
        await expect(store.inspect()).rejects.toMatchObject({ code: "EACCES" })
      } finally {
        await chmod(output, 0o600)
      }
    },
    FAKE_CALIBRATION_TIMEOUT_MS,
  )

  it(
    "refuses a control record that leaves out a judge its journal shows ran",
    async () => {
      const fixture = await readyTask()
      const fake = await fakeDocker(fixture, { calibrationAccept: STATE_ACCEPT })
      await calibrateTaskWorldAcceptance({
        ...calibrationInput(fixture),
        docker_executable: fake.executable,
      })
      const store = await openTaskWorldCalibrationStore(
        fixture.projectRoot,
        fixture.taskId,
        fixture.testId,
      )
      const base = await controlRecord(fixture, "base")
      // The same exercise named as one that established no observation, though its judge ran.
      const { content_digest: _digest, ...payload } = base
      const omitted = sealTaskWorldCalibrationControlRecordV2({
        ...payload,
        observation_inventory_digest: null,
        judge: null,
        verdict: "unknown",
        evidence_state: "operational_unknown",
        reason_code: "exercise_output_unavailable",
      })
      await rm(join(testStore(fixture), "50-calibration-result.json"))
      await writeFile(join(testStore(fixture), "40-base.json"), `${canonicalJson(omitted)}\n`, {
        mode: 0o600,
      })
      await expect(store.inspect()).rejects.toThrow("TASK_WORLD_CALIBRATION_DOCKER_BINDING_INVALID")
    },
    FAKE_CALIBRATION_TIMEOUT_MS,
  )

  it(
    "refuses a control record whose exercise output names no protocol flag though it was read",
    async () => {
      const fixture = await readyTask()
      const fake = await fakeDocker(fixture, { calibrationAccept: STATE_ACCEPT })
      await calibrateTaskWorldAcceptance({
        ...calibrationInput(fixture),
        docker_executable: fake.executable,
      })
      const store = await openTaskWorldCalibrationStore(
        fixture.projectRoot,
        fixture.taskId,
        fixture.testId,
      )
      const base = await controlRecord(fixture, "base")
      if (base.exercise === null) throw new Error("the base control runs an exercise")
      // A null flag would leave the record out of the protocol rule: only output that could not be
      // read may have one.
      const { content_digest: _digest, ...payload } = base
      const unflagged = sealTaskWorldCalibrationControlRecordV2({
        ...payload,
        exercise: { ...base.exercise, emits_verdict_protocol: null },
      })
      await rm(join(testStore(fixture), "50-calibration-result.json"))
      await writeFile(join(testStore(fixture), "40-base.json"), `${canonicalJson(unflagged)}\n`, {
        mode: 0o600,
      })
      await expect(store.inspect()).rejects.toThrow("TASK_WORLD_CALIBRATION_DOCKER_BINDING_INVALID")
    },
    FAKE_CALIBRATION_TIMEOUT_MS,
  )

  it("binds a retired-profile journaled request to a control only by every field its record binds", () => {
    const intent = {
      task_id: `task-${"a".repeat(32)}`,
      test_id: `test-${"b".repeat(32)}`,
      candidate_digest: `sha256:${"c".repeat(64)}`,
      seal_digest: `sha256:${"d".repeat(64)}`,
      image_repo_digest: `node@sha256:${"e".repeat(64)}`,
      test_script_sha256: `sha256:${"f".repeat(64)}`,
    } as unknown as Parameters<typeof taskWorldCalibrationControlRequestBound>[1]
    const request = (change: Readonly<Record<string, string>> = {}) =>
      ({
        image_repo_digest: change["image"] ?? `node@sha256:${"e".repeat(64)}`,
        workspace: {
          task_id: change["task"] ?? `task-${"a".repeat(32)}`,
          test_id: change["test"] ?? `test-${"b".repeat(32)}`,
          control_id: change["control"] ?? "base",
        },
        test: {
          declared_candidate_digest: change["candidate"] ?? `sha256:${"c".repeat(64)}`,
          declared_seal_digest: change["seal"] ?? `sha256:${"d".repeat(64)}`,
          sha256: change["script"] ?? `sha256:${"f".repeat(64)}`,
        },
      }) as unknown as TaskWorldDockerRequestV4
    expect(taskWorldCalibrationControlRequestBound(request(), intent, "base")).toBe(true)
    const changes = {
      task: `task-${"1".repeat(32)}`,
      test: `test-${"1".repeat(32)}`,
      control: "reference",
      candidate: `sha256:${"1".repeat(64)}`,
      seal: `sha256:${"1".repeat(64)}`,
      image: `node@sha256:${"1".repeat(64)}`,
      script: `sha256:${"1".repeat(64)}`,
    }
    for (const [field, value] of Object.entries(changes))
      expect(
        taskWorldCalibrationControlRequestBound(request({ [field]: value }), intent, "base"),
        field,
      ).toBe(false)
  })

  it("binds an isolated-judge request to a control's phase only by every field the record binds", () => {
    const candidate = {
      timeout_ms: 10_000,
      limits: {
        memory_bytes: 512 * 1024 * 1024,
        cpu_count: 1,
        pids: 64,
        tmpfs_bytes: 64 * 1024 * 1024,
        output_bytes: 1024 * 1024,
        docker_cli_timeout_ms: 30_000,
      },
    }
    const intent = {
      task_id: `task-${"a".repeat(32)}`,
      test_id: `test-${"b".repeat(32)}`,
      candidate_digest: `sha256:${"c".repeat(64)}`,
      seal_digest: `sha256:${"d".repeat(64)}`,
      image_repo_digest: `node@sha256:${"e".repeat(64)}`,
      exercise_script_sha256: `sha256:${"f".repeat(64)}`,
      judge_script_sha256: `sha256:${"9".repeat(64)}`,
    } as unknown as TaskWorldCalibrationIntentV2
    const control = {
      control_id: "slow_known_wrong",
      exercise_attempt_id: `cal-${"1".repeat(32)}`,
      judge_attempt_id: `cal-${"2".repeat(32)}`,
      exercise_injection: "slow_import",
      injection_paths: ["src/state.js"],
    } as unknown as TaskWorldCalibrationIntentV2["controls"][number]
    const request = (phase: "exercise" | "judge", change: Readonly<Record<string, unknown>> = {}) =>
      ({
        profile: change["profile"] ?? "node_esm_isolated_judge.v1",
        operation: change["operation"] ?? "task_world_acceptance_calibration",
        phase: change["phase"] ?? phase,
        attempt_id:
          change["attempt"] ??
          (phase === "exercise" ? control.exercise_attempt_id : control.judge_attempt_id),
        image_repo_digest: change["image"] ?? intent.image_repo_digest,
        exercise_injection: change["injection"] ?? (phase === "exercise" ? "slow_import" : "none"),
        exercise_injection_paths: change["paths"] ?? (phase === "exercise" ? ["src/state.js"] : []),
        limits:
          change["limits"] ??
          taskWorldIsolatedRunLimits(candidate, phase === "exercise" ? "slow_import" : "none"),
        workspace: {
          task_id: change["task"] ?? intent.task_id,
          test_id: change["test"] ?? intent.test_id,
          control_id: change["control"] ?? control.control_id,
        },
        test: {
          declared_candidate_digest: change["candidate"] ?? intent.candidate_digest,
          declared_seal_digest: change["seal"] ?? intent.seal_digest,
          sha256:
            change["script"] ??
            (phase === "exercise" ? intent.exercise_script_sha256 : intent.judge_script_sha256),
        },
      }) as unknown as TaskWorldDockerRequestV4
    for (const phase of ["exercise", "judge"] as const) {
      expect(
        taskWorldIsolatedControlRequestBound(request(phase), intent, control, phase, candidate),
      ).toBe(true)
      const changes = {
        profile: "node_esm_json_verdict.v1",
        operation: "task_world_attempt_acceptance",
        phase: phase === "exercise" ? "judge" : "exercise",
        attempt: `cal-${"3".repeat(32)}`,
        image: `node@sha256:${"1".repeat(64)}`,
        injection: phase === "exercise" ? "none" : "slow_import",
        // The injection acts on the control's own files, and a judge's on none.
        paths: phase === "exercise" ? ["src/other.js"] : ["src/state.js"],
        limits: taskWorldIsolatedRunLimits(
          candidate,
          phase === "exercise" ? "none" : "slow_import",
        ),
        task: `task-${"1".repeat(32)}`,
        test: `test-${"1".repeat(32)}`,
        control: "known_wrong",
        candidate: `sha256:${"1".repeat(64)}`,
        seal: `sha256:${"1".repeat(64)}`,
        // The other phase's script: a judge never runs the exercise, nor the reverse.
        script: phase === "exercise" ? intent.judge_script_sha256 : intent.exercise_script_sha256,
      }
      for (const [field, value] of Object.entries(changes))
        expect(
          taskWorldIsolatedControlRequestBound(
            request(phase, { [field]: value }),
            intent,
            control,
            phase,
            candidate,
          ),
          `${phase} ${field}`,
        ).toBe(false)
    }
  })
})
