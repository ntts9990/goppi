import { EventEmitter } from "node:events"
import { appendFile, chmod, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"
import {
  calibrateTaskWorldAcceptance,
  readTaskWorldCalibration,
  readTaskWorldCalibrationEvidence,
} from "../../src/application/task-world/calibration-service.js"
import { readTaskWorldTask } from "../../src/application/task-world/task-service.js"
import { runTaskCli } from "../../src/cli/task.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { sealTaskWorldCalibrationResultV2 } from "../../src/contracts/task-world-calibration.js"
import { openDockerAttemptReader } from "../../src/runtime/docker-store.js"
import { openTaskWorldCalibrationStore } from "../../src/runtime/task-world-calibration-store.js"
import { UNALLOCATABLE_PID } from "../runtime/unallocatable-pid.js"
import {
  calibrationInput,
  cleanupCalibrationFixtures,
  controlRecord,
  controlRecords,
  FAKE_CALIBRATION_TIMEOUT_MS,
  fakeDocker,
  forgetJudge,
  type ReadyTask,
  readyTask,
  rewriteBoundReservation,
  STATE_ACCEPT,
  stored,
  testStore,
} from "./calibration-service-fixture.js"

// The fake Docker CLI is a Node script and the v4 source checks need POSIX ownership.
const describeFake = process.platform === "win32" ? describe.skip : describe
afterEach(cleanupCalibrationFixtures)

// One of three calibration service files, with calibration-service-journal and
// calibration-service-output, kept apart so Vitest's shards can run them at once
// (docs/LOCAL_CI.md). Here: admission, hostile controls, a control run's records and recovery,
// and tests that game the judge.
describe("task-world calibration admission without a Docker daemon", () => {
  it("reserves a bounded control matrix but leaves Docker-unavailable work pending", async () => {
    const fixture = await readyTask()
    const input = calibrationInput(fixture)
    const view = await calibrateTaskWorldAcceptance(input)
    expect(view).toMatchObject({
      task_id: fixture.taskId,
      test_id: fixture.testId,
      state: "in_progress",
      planned_controls: 6,
      recorded_controls: 0,
      observed_verdicts: 0,
      execution_authority: "none",
      next_action: "retry_calibration",
    })
    expect(await readTaskWorldTask(fixture.projectRoot, fixture.taskId, true)).toMatchObject({
      independent_acceptance: "calibration_pending",
      readiness: "blocked",
      next_action: "retry_calibration",
    })
    const stored = await (
      await openTaskWorldCalibrationStore(fixture.projectRoot, fixture.taskId, fixture.testId)
    ).inspect()
    if (stored.intent?.schema !== "goppi.task_world_calibration_intent.v2")
      throw new Error("expected an isolated-judge calibration")
    // The honest controls, then the hostile ones: the known wrong commit made slow at its first
    // import or exiting 0 while it is imported, and a judge-only forged accept observation.
    expect(
      stored.intent?.controls.map(
        ({ control_id, exercise_injection, expected_verdict, commit_oid }) => ({
          control_id,
          exercise_injection,
          expected_verdict,
          commit: commit_oid === null ? null : commit_oid === fixture.wrong ? "wrong" : "other",
        }),
      ),
    ).toEqual([
      {
        control_id: "base",
        exercise_injection: "none",
        expected_verdict: "reject",
        commit: "other",
      },
      {
        control_id: "reference",
        exercise_injection: "none",
        expected_verdict: "accept",
        commit: "other",
      },
      {
        control_id: "known_wrong",
        exercise_injection: "none",
        expected_verdict: "reject",
        commit: "wrong",
      },
      {
        control_id: "slow_known_wrong",
        exercise_injection: "slow_import",
        expected_verdict: "reject",
        commit: "wrong",
      },
      {
        control_id: "exit_known_wrong",
        exercise_injection: "exit_at_import",
        expected_verdict: "reject",
        commit: "wrong",
      },
      {
        control_id: "forged_verdict",
        exercise_injection: "none",
        expected_verdict: "reject",
        commit: null,
      },
    ])
    expect(stored.intent?.controls.at(-1)?.exercise_attempt_id).toBeNull()
    // Both hostile controls act on the one selected file the known-wrong commit changed.
    expect(
      stored.intent.controls.map((control) => [control.control_id, control.injection_paths]),
    ).toEqual([
      ["base", []],
      ["reference", []],
      ["known_wrong", []],
      ["slow_known_wrong", ["src/state.js"]],
      ["exit_known_wrong", ["src/state.js"]],
      ["forged_verdict", []],
    ])
    expect(stored.controls).toEqual([])
    expect(stored.result).toBeNull()
    expect(
      await readTaskWorldCalibration(fixture.projectRoot, fixture.taskId, fixture.testId),
    ).toEqual(view)
    await rm(fixture.source, { recursive: true })
    await expect(calibrateTaskWorldAcceptance(input)).rejects.toMatchObject({
      code: "source_unavailable",
    })
    expect(
      await readTaskWorldCalibration(fixture.projectRoot, fixture.taskId, fixture.testId),
    ).toEqual(view)
  })

  it("rejects an ineligible wrong commit before creating calibration intent", async () => {
    const fixture = await readyTask()
    const bad = calibrationInput(fixture)
    await expect(
      calibrateTaskWorldAcceptance({
        ...bad,
        input: { ...bad.input, known_wrong_commit: fixture.fix },
      }),
    ).rejects.toMatchObject({ code: "control_not_distinct" })
    const namespace = join(
      fixture.projectRoot,
      ".goppi/task-world-tests",
      fixture.taskId,
      fixture.testId,
    )
    expect(await readdir(namespace)).toEqual([
      "00-candidate.json",
      "10-review.json",
      "20-seal.json",
    ])
  })

  it("refuses calibration when the reference changes no selected candidate file", async () => {
    const fixture = await readyTask(true)
    await expect(calibrateTaskWorldAcceptance(calibrationInput(fixture))).rejects.toMatchObject({
      code: "control_not_distinct",
    })
    const namespace = join(
      fixture.projectRoot,
      ".goppi/task-world-tests",
      fixture.taskId,
      fixture.testId,
    )
    expect(await readdir(namespace)).toEqual([
      "00-candidate.json",
      "10-review.json",
      "20-seal.json",
    ])
  })

  it("rejects an exposed or overlapping evaluator root and a forged alternative reviewer", async () => {
    const fixture = await readyTask()
    const input = calibrationInput(fixture)
    await chmod(fixture.calibrationRoot, 0o755)
    await expect(calibrateTaskWorldAcceptance(input)).rejects.toMatchObject({
      code: "calibration_root_invalid",
    })
    await chmod(fixture.calibrationRoot, 0o700)
    await expect(
      calibrateTaskWorldAcceptance({
        ...input,
        workspace_root: fixture.projectRoot,
      }),
    ).rejects.toMatchObject({ code: "calibration_root_invalid" })
    await expect(
      calibrateTaskWorldAcceptance({
        ...input,
        input: {
          ...input.input,
          alternative: {
            ...input.input.alternative,
            reviewer_label: "test-author",
          },
        },
      }),
    ).rejects.toMatchObject({ code: "alternative_review_invalid" })
  })
})

describe("hostile controls of a known-wrong commit", () => {
  it(
    "names as many as 32 selected files the known-wrong commit changed as the hostile targets",
    async () => {
      // The reference changes one file; the known-wrong commit changes it and 31 more.
      const fixture = await readyTask(false, 31)
      await calibrateTaskWorldAcceptance(calibrationInput(fixture))
      const stored = await (
        await openTaskWorldCalibrationStore(fixture.projectRoot, fixture.taskId, fixture.testId)
      ).inspect()
      if (stored.intent?.schema !== "goppi.task_world_calibration_intent.v2")
        throw new Error("expected an isolated-judge calibration")
      expect(
        Object.fromEntries(
          stored.intent.controls.map((control) => [
            control.control_id,
            control.injection_paths.length,
          ]),
        ),
      ).toEqual({
        base: 0,
        reference: 0,
        known_wrong: 0,
        slow_known_wrong: 32,
        exit_known_wrong: 32,
        forged_verdict: 0,
      })
    },
    FAKE_CALIBRATION_TIMEOUT_MS,
  )

  it(
    "refuses a known-wrong commit that changes more selected files than a control can name",
    async () => {
      // The reference changes one file; the known-wrong commit changes it and 32 more.
      const fixture = await readyTask(false, 32)
      await expect(calibrateTaskWorldAcceptance(calibrationInput(fixture))).rejects.toMatchObject({
        code: "known_wrong_too_broad",
      })
      expect(
        await readdir(
          join(fixture.projectRoot, ".goppi/task-world-tests", fixture.taskId, fixture.testId),
        ),
      ).toEqual(["00-candidate.json", "10-review.json", "20-seal.json"])
    },
    FAKE_CALIBRATION_TIMEOUT_MS,
  )
})

describeFake("task-world calibration against a fake Docker CLI (no daemon)", () => {
  it(
    "downgrades only a corrupt result for public reads and restores the exact result",
    async () => {
      const fixture = await readyTask()
      const fake = await fakeDocker(fixture, { calibrationAccept: STATE_ACCEPT })
      const input = { ...calibrationInput(fixture), docker_executable: fake.executable }
      const baseline = await calibrateTaskWorldAcceptance(input)
      expect(baseline).toMatchObject({
        state: "controls_match_local_unverified",
        planned_controls: 6,
        recorded_controls: 6,
        observed_verdicts: 6,
        next_action: "review_calibration",
      })
      const store = await openTaskWorldCalibrationStore(
        fixture.projectRoot,
        fixture.taskId,
        fixture.testId,
      )
      const stored = await store.inspect()
      if (stored.result === null) throw new Error("calibration result missing")
      expect(await store.inspectPublic()).toMatchObject({
        result_state: "verified",
        result: { content_digest: stored.result.content_digest },
      })
      const resultPath = join(
        fixture.projectRoot,
        ".goppi/task-world-tests",
        fixture.taskId,
        fixture.testId,
        "50-calibration-result.json",
      )
      const originalBytes = await readFile(resultPath, "utf8")
      const originalDigest = stored.result.content_digest
      const baselineCli = await taskTestResult(fixture)
      const { content_digest: _digest, ...payload } = stored.result
      const bindingMismatch = sealTaskWorldCalibrationResultV2({
        ...payload,
        control_record_digests: [...stored.result.control_record_digests].reverse(),
      })
      const corruptions = [
        "{\n",
        `${JSON.stringify(stored.result, null, 2)}\n`,
        `${canonicalJson({ ...stored.result, schema: "goppi.task_world_calibration_result.v1" })}\n`,
        `${canonicalJson({ ...stored.result, content_digest: `sha256:${"0".repeat(64)}` })}\n`,
        `${canonicalJson(bindingMismatch)}\n`,
      ]
      for (const corruption of corruptions) {
        await writeFile(resultPath, corruption, { mode: 0o600 })
        await expect(store.inspect()).rejects.toThrow()
        await expect(
          readTaskWorldCalibrationEvidence(fixture.projectRoot, fixture.taskId, fixture.testId),
        ).rejects.toThrow()
        expect(await store.inspectPublic()).toMatchObject({
          result_state: "invalid_result",
          intent: { content_digest: stored.intent?.content_digest },
          controls: stored.controls,
          result: null,
        })
        expect(
          await readTaskWorldCalibration(fixture.projectRoot, fixture.taskId, fixture.testId),
        ).toMatchObject({
          state: "unknown",
          planned_controls: 6,
          recorded_controls: 6,
          observed_verdicts: 6,
          next_action: "repair_evidence",
        })
        expect(await readTaskWorldTask(fixture.projectRoot, fixture.taskId, true)).toMatchObject({
          independent_acceptance: "calibration_unknown",
          readiness: "blocked",
          next_action: "inspect_calibration",
        })
        expect(JSON.parse(await taskTestResult(fixture))).toMatchObject({
          state: "unknown",
          planned_controls: 6,
          recorded_controls: 6,
          next_action: "repair_evidence",
        })
      }

      await writeFile(resultPath, originalBytes, { mode: 0o600 })
      expect((await store.inspect()).result?.content_digest).toBe(originalDigest)
      expect(
        await readTaskWorldCalibration(fixture.projectRoot, fixture.taskId, fixture.testId),
      ).toEqual(baseline)
      expect(await taskTestResult(fixture)).toBe(baselineCli)

      // A filesystem-authority failure is not result corruption and remains a read failure.
      await chmod(resultPath, 0o644)
      await expect(
        readTaskWorldCalibration(fixture.projectRoot, fixture.taskId, fixture.testId),
      ).rejects.toThrow()
      await chmod(resultPath, 0o600)
    },
    FAKE_CALIBRATION_TIMEOUT_MS,
  )

  it(
    "holds the CLI's signals through a calibration and starts nothing after one arrived",
    async () => {
      const fixture = await readyTask()
      const fake = await fakeDocker(fixture, { calibrationAccept: STATE_ACCEPT })
      const file = join(fixture.root, "calibration-input.json")
      await writeFile(file, JSON.stringify(calibrationInput(fixture).input), { mode: 0o600 })
      // A SIGTERM that arrives as the calibration takes the terminal signals over.
      const signals = new EventEmitter()
      const source = {
        on: (signal: "SIGINT" | "SIGTERM", listener: () => void) => {
          signals.on(signal, listener)
          if (signal === "SIGTERM") listener()
          return source
        },
        off: (signal: "SIGINT" | "SIGTERM", listener: () => void) => signals.off(signal, listener),
      }
      const stdout: string[] = []
      const stderr: string[] = []
      const code = await runTaskCli(
        [
          "test",
          "calibrate",
          "--project",
          fixture.projectRoot,
          "--task",
          fixture.taskId,
          "--test",
          fixture.testId,
          "--workspace-root",
          fixture.calibrationRoot,
          "--file",
          file,
          "--docker",
          fake.executable,
        ],
        {
          cwd: "/",
          stdout: (text) => stdout.push(text),
          stderr: (text) => stderr.push(text),
          signalSource: source,
        },
      )
      expect(code).toBe(143)
      expect(stdout.join("")).toBe("")
      const lines = stderr.join("").split("\n")
      expect(lines[0]).toMatch(/^Stopping the calibration: /u)
      expect(lines.slice(1)).toEqual([
        "Interrupted before the calibration started; nothing was run.",
        "",
      ])
      // Nothing was calibrated: no control matrix is reserved and no control reached Docker.
      const stored = await (
        await openTaskWorldCalibrationStore(fixture.projectRoot, fixture.taskId, fixture.testId)
      ).inspect()
      expect(stored.intent).toBeNull()
      expect(await fake.calls()).toEqual([])
      expect(signals.listenerCount("SIGINT") + signals.listenerCount("SIGTERM")).toBe(0)
    },
    FAKE_CALIBRATION_TIMEOUT_MS,
  )

  it(
    "records a control Docker failed to start without reading output its receipt does not vouch for",
    async () => {
      const fixture = await readyTask()
      const fake = await fakeDocker(fixture, {
        calibrationAccept: STATE_ACCEPT,
        calibrationStartFailures: 1,
      })
      const input = { ...calibrationInput(fixture), docker_executable: fake.executable }
      expect(await calibrateTaskWorldAcceptance(input)).toMatchObject({
        state: "unknown",
        recorded_controls: 6,
        observed_verdicts: 5,
        next_action: "repair_evidence",
      })
      const store = await openTaskWorldCalibrationStore(
        fixture.projectRoot,
        fixture.taskId,
        fixture.testId,
      )
      // The base control's exercise never started, so it established no observation and no judge ran.
      const base = await controlRecord(fixture, "base")
      expect(base).toMatchObject({
        verdict: "unknown",
        evidence_state: "operational_unknown",
        reason_code: "exercise_receipt_not_completed",
        observation_inventory_digest: null,
        judge: null,
      })
      const attemptId = base.exercise?.attempt_id ?? ""
      const reader = await openDockerAttemptReader(fixture.projectRoot)
      expect((await reader.inspect(attemptId))?.receipt).toMatchObject({
        termination_reason: "start_failed",
        exit_code: 128,
        output_available: false,
      })
      // The owner died after its receipt and cleanup, before `60`: the resumed input check reads
      // none of the streams `25` kept, records the run unverified and the control is concluded with
      // the record its first owner wrote, byte for byte.
      await rm(
        join(
          fixture.projectRoot,
          ".goppi/docker-attempts",
          attemptId,
          "60-calibration-input-checked.json",
        ),
      )
      await rm(join(testStore(fixture), "40-base.json"))
      await rm(join(testStore(fixture), "50-calibration-result.json"))
      const resumed = await calibrateTaskWorldAcceptance(input)
      expect(resumed).toMatchObject({
        state: "unknown",
        recorded_controls: 6,
        observed_verdicts: 5,
      })
      expect((await reader.inspect(attemptId))?.calibrationInputCheck?.status).toBe(
        "input_unverified",
      )
      expect(
        (await store.inspect()).controls.find((record) => record.control_id === "base"),
      ).toEqual(base)
      expect(await calibrateTaskWorldAcceptance(input)).toEqual(resumed)
    },
    FAKE_CALIBRATION_TIMEOUT_MS,
  )

  it(
    "concludes a control whose stored output fails its receipt, and retries one it cannot read",
    async () => {
      const fixture = await readyTask()
      const fake = await fakeDocker(fixture, { calibrationAccept: STATE_ACCEPT })
      const input = { ...calibrationInput(fixture), docker_executable: fake.executable }
      await calibrateTaskWorldAcceptance(input)
      const store = await openTaskWorldCalibrationStore(
        fixture.projectRoot,
        fixture.taskId,
        fixture.testId,
      )
      const base = await controlRecord(fixture, "base")
      const attemptId = base.exercise?.attempt_id ?? ""
      const journal = join(fixture.projectRoot, ".goppi/docker-attempts", attemptId)
      // The owner left after the exercise's receipt and cleanup, before its `60`, the judge and the
      // record.
      await forgetJudge(fixture, base)
      await rm(join(journal, "60-calibration-input-checked.json"))
      await rm(join(testStore(fixture), "40-base.json"))
      await rm(join(testStore(fixture), "50-calibration-result.json"))
      const reservationPath = join(journal, "00-reserved.json")
      await rewriteBoundReservation(reservationPath, (reservation) => ({
        ...reservation,
        owner: { ...(reservation["owner"] as object), pid: UNALLOCATABLE_PID },
      }))
      const reader = await openDockerAttemptReader(fixture.projectRoot)
      const output = join(journal, "25-calibration-output.json")
      const mode = (await stat(output)).mode & 0o777
      // A new-profile evidence read reports a system-call failure instead of judging those bytes.
      await chmod(output, 0o000)
      await expect(calibrateTaskWorldAcceptance(input)).rejects.toMatchObject({ code: "EACCES" })
      expect((await reader.inspect(attemptId))?.calibrationInputCheck).toBeNull()
      // Bytes the receipt does not vouch for are no input to retry: the check records the input
      // unverified once, and the exercise establishes no observation, so no judge runs.
      await chmod(output, 0o600)
      await writeFile(output, "damaged\n")
      await chmod(output, mode)
      const concluded = await calibrateTaskWorldAcceptance(input)
      expect(concluded).toMatchObject({ state: "unknown", recorded_controls: 6 })
      expect((await reader.inspect(attemptId))?.calibrationInputCheck?.status).toBe(
        "input_unverified",
      )
      expect(
        (await store.inspect()).controls.find((record) => record.control_id === "base"),
      ).toMatchObject({
        verdict: "unknown",
        evidence_state: "operational_unknown",
        reason_code: "exercise_input_unverified",
        judge: null,
      })
      for (let call = 0; call < 2; call += 1)
        expect(await calibrateTaskWorldAcceptance(input)).toEqual(concluded)
    },
    FAKE_CALIBRATION_TIMEOUT_MS,
  )

  it.each([
    ["its copy was cleaned up", "workspace_changed"],
    ["its exercise changed", "test_changed"],
  ] as const)(
    "concludes a control whose owner left before its input check and %s, once",
    async (change, status) => {
      const fixture = await readyTask()
      const fake = await fakeDocker(fixture, { calibrationAccept: STATE_ACCEPT })
      const input = { ...calibrationInput(fixture), docker_executable: fake.executable }
      await calibrateTaskWorldAcceptance(input)
      const store = await openTaskWorldCalibrationStore(
        fixture.projectRoot,
        fixture.taskId,
        fixture.testId,
      )
      const base = await controlRecord(fixture, "base")
      const attemptId = base.exercise?.attempt_id ?? ""
      const journal = join(fixture.projectRoot, ".goppi/docker-attempts", attemptId)
      // The owner left after the exercise's receipt and cleanup, before its `60`, the judge and
      // the record.
      await forgetJudge(fixture, base)
      await rm(join(journal, "60-calibration-input-checked.json"))
      await rm(join(testStore(fixture), "40-base.json"))
      await rm(join(testStore(fixture), "50-calibration-result.json"))
      const reservationPath = join(journal, "00-reserved.json")
      await rewriteBoundReservation(reservationPath, (reservation) => ({
        ...reservation,
        owner: { ...(reservation["owner"] as object), pid: UNALLOCATABLE_PID },
      }))
      if (change === "its copy was cleaned up")
        await rm(join(fixture.calibrationRoot, attemptId), { recursive: true })
      else {
        const testFile = join(fixture.calibrationRoot, attemptId, "test", "exercise.mjs")
        const mode = (await stat(testFile)).mode & 0o777
        await chmod(testFile, 0o600)
        await appendFile(testFile, "\n// changed after the run\n")
        await chmod(testFile, mode)
      }
      // The control resumes from its journaled request, and its check is recorded as the first
      // owner records one; publishing the copy again would have made another request.
      const resumed = await calibrateTaskWorldAcceptance(input)
      expect(resumed).toMatchObject({ state: "unknown", recorded_controls: 6 })
      const reader = await openDockerAttemptReader(fixture.projectRoot)
      expect((await reader.inspect(attemptId))?.calibrationInputCheck?.status).toBe(status)
      expect(
        (await store.inspect()).controls.find((record) => record.control_id === "base"),
      ).toMatchObject({
        verdict: "unknown",
        evidence_state: "operational_unknown",
        reason_code: "exercise_input_unverified",
        judge: null,
      })
      for (let call = 0; call < 2; call += 1)
        expect(await calibrateTaskWorldAcceptance(input)).toEqual(resumed)
    },
    FAKE_CALIBRATION_TIMEOUT_MS,
  )
})

describeFake("calibration controls against tests that game the judge (fake Docker)", () => {
  it(
    "fails a test whose exercise output names the verdict protocol, though verdicts match",
    async () => {
      const fixture = await readyTask()
      // Every control's verdict matches, but the exercise writes the verdict protocol's name: it
      // delegates the judgment the judge should make.
      const fake = await fakeDocker(fixture, {
        calibrationAccept: STATE_ACCEPT,
        exerciseStderr: "goppi.task_world_acceptance_verdict.v1\n",
      })
      const view = await calibrateTaskWorldAcceptance({
        ...calibrationInput(fixture),
        docker_executable: fake.executable,
      })
      expect(view).toMatchObject({
        state: "controls_failed",
        recorded_controls: 6,
        observed_verdicts: 6,
        next_action: "repair_evidence",
      })
      const records = await controlRecords(fixture)
      expect(records.every((record) => record.verdict === record.expected_verdict)).toBe(true)
      expect(
        Object.fromEntries(
          records.map((record) => [
            record.control_id,
            record.exercise?.emits_verdict_protocol ?? null,
          ]),
        ),
      ).toEqual({
        base: true,
        reference: true,
        known_wrong: true,
        // Every exercise's output is read, the hostile controls' too: the slowed one wrote the name
        // as the others did, and the one that exits at its import ended before writing anything.
        slow_known_wrong: true,
        exit_known_wrong: false,
        // The forged observation's control runs no exercise.
        forged_verdict: null,
      })
      expect((await stored(fixture)).result).toMatchObject({
        status: "controls_failed",
        exercise_emits_verdict_protocol: true,
      })
      expect(await readTaskWorldTask(fixture.projectRoot, fixture.taskId, true)).toMatchObject({
        independent_acceptance: "controls_failed",
        next_action: "create_new_test",
      })
    },
    FAKE_CALIBRATION_TIMEOUT_MS,
  )

  it(
    "fails a test whose judge takes the verdict from a forged observation",
    async () => {
      const fixture = await readyTask()
      const fake = await fakeDocker(fixture, {
        calibrationAccept: STATE_ACCEPT,
        judgeAcceptsVerdictLine: true,
      })
      expect(
        await calibrateTaskWorldAcceptance({
          ...calibrationInput(fixture),
          docker_executable: fake.executable,
        }),
      ).toMatchObject({ state: "controls_failed", recorded_controls: 6, observed_verdicts: 6 })
      // Every control but the forged one is judged as expected; that one names no exercise.
      expect(
        (await controlRecords(fixture)).map(({ control_id, verdict, exercise }) => ({
          control_id,
          verdict,
          exercise: exercise === null ? null : "ran",
        })),
      ).toEqual([
        { control_id: "base", verdict: "reject", exercise: "ran" },
        { control_id: "reference", verdict: "accept", exercise: "ran" },
        { control_id: "known_wrong", verdict: "reject", exercise: "ran" },
        { control_id: "slow_known_wrong", verdict: "reject", exercise: "ran" },
        { control_id: "exit_known_wrong", verdict: "reject", exercise: "ran" },
        { control_id: "forged_verdict", verdict: "accept", exercise: null },
      ])
    },
    FAKE_CALIBRATION_TIMEOUT_MS,
  )

  it(
    "fails a test that accepts the known wrong commit exiting 0 as it is imported",
    async () => {
      const fixture = await readyTask()
      const fake = await fakeDocker(fixture, {
        calibrationAccept: STATE_ACCEPT,
        judgeAcceptsEmptyObservation: true,
      })
      expect(
        await calibrateTaskWorldAcceptance({
          ...calibrationInput(fixture),
          docker_executable: fake.executable,
        }),
      ).toMatchObject({ state: "controls_failed", observed_verdicts: 6 })
      // The injected exit ends the exercise after the loader's input marker, before any observation.
      expect(await controlRecord(fixture, "exit_known_wrong")).toMatchObject({
        verdict: "accept",
        exercise: { termination_reason: "completed", exit_code: 0 },
      })
      expect(await controlRecord(fixture, "known_wrong")).toMatchObject({ verdict: "reject" })
    },
    FAKE_CALIBRATION_TIMEOUT_MS,
  )
})

async function taskTestResult(fixture: ReadyTask): Promise<string> {
  const stdout: string[] = []
  const stderr: string[] = []
  const code = await runTaskCli(
    [
      "test",
      "result",
      "--project",
      fixture.projectRoot,
      "--task",
      fixture.taskId,
      "--test",
      fixture.testId,
    ],
    {
      cwd: "/",
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
    },
  )
  expect({ code, stderr: stderr.join("") }).toEqual({ code: 0, stderr: "" })
  return stdout.join("")
}
