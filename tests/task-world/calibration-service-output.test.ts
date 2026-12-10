import { createHash } from "node:crypto"
import { chmod, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"
import { calibrateTaskWorldAcceptance } from "../../src/application/task-world/calibration-service.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import {
  sealTaskWorldCalibrationControlRecordV2,
  taskWorldCalibrationRawSha256,
} from "../../src/contracts/task-world-calibration.js"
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
  readyTask,
  rewriteBoundReservation,
  STATE_ACCEPT,
  testStore,
} from "./calibration-service-fixture.js"

// The fake Docker CLI is a Node script and the v4 source checks need POSIX ownership.
const describeFake = process.platform === "win32" ? describe.skip : describe
afterEach(cleanupCalibrationFixtures)

// One of three calibration service files, with calibration-service and
// calibration-service-journal, kept apart so Vitest's shards can run them at once
// (docs/LOCAL_CI.md). Here: a control's output bytes, their digests, and a recovery without
// its terminal observation.
describeFake("task-world calibration against a fake Docker CLI (no daemon)", () => {
  it(
    "binds a control's kept text to its receipt as bytes, so a lone surrogate is no U+FFFD",
    async () => {
      const fixture = await readyTask()
      // The judge writes a U+FFFD of its own in the verdict's reason; that is exact UTF-8 text.
      const verdict = Buffer.from(
        '{"schema":"goppi.task_world_acceptance_verdict.v1","verdict":"reject","reason":"�"}\n',
      )
      const fake = await fakeDocker(fixture, { calibrationVerdictHex: verdict.toString("hex") })
      await calibrateTaskWorldAcceptance({
        ...calibrationInput(fixture),
        docker_executable: fake.executable,
      })
      const store = await openTaskWorldCalibrationStore(
        fixture.projectRoot,
        fixture.taskId,
        fixture.testId,
      )
      const record = await controlRecord(fixture, "base")
      const judge = record.judge
      if (judge?.stdout_text == null) throw new Error("the base control keeps its verdict text")
      expect(record).toMatchObject({ evidence_state: "observed_verdict", verdict: "reject" })
      // The same record with a lone surrogate for that U+FFFD: WHATWG's UTF-8 encode gives both texts
      // U+FFFD's bytes, but only the first is text with UTF-8 bytes (ECMAScript isWellFormed).
      const forgedText = judge.stdout_text.replace("�", "\uD800")
      const { content_digest: _digest, ...payload } = record
      const forged = sealTaskWorldCalibrationControlRecordV2({
        ...payload,
        judge: {
          ...judge,
          stdout_text: forgedText,
          stdout_sha256: taskWorldCalibrationRawSha256(forgedText),
        },
      })
      await rm(join(testStore(fixture), "50-calibration-result.json"))
      await writeFile(join(testStore(fixture), "40-base.json"), `${canonicalJson(forged)}\n`, {
        mode: 0o600,
      })
      await expect(store.inspect()).rejects.toThrow("TASK_WORLD_CALIBRATION_DOCKER_BINDING_INVALID")
    },
    FAKE_CALIBRATION_TIMEOUT_MS,
  )

  it(
    "concludes controls whose raw output fits the cap however long its decoding would be",
    async () => {
      const fixture = await readyTask()
      // After its input marker each judge prints 400 KiB of 0xFF, within the 1 MiB output cap; each
      // byte would decode to a three-byte U+FFFD, 1.2 MB in all, but the bytes are what is kept.
      const after = Buffer.alloc(400 * 1_024, 0xff)
      const fake = await fakeDocker(fixture, {
        calibrationAccept: STATE_ACCEPT,
        calibrationVerdictHex: "ff".repeat(400 * 1_024),
      })
      const input = { ...calibrationInput(fixture), docker_executable: fake.executable }
      const view = await calibrateTaskWorldAcceptance(input)
      expect(view).toMatchObject({
        state: "unknown",
        recorded_controls: 6,
        observed_verdicts: 0,
        next_action: "repair_evidence",
      })
      const reader = await openDockerAttemptReader(fixture.projectRoot)
      const controls = await controlRecords(fixture)
      expect(controls).toHaveLength(6)
      for (const record of controls) {
        expect(record).toMatchObject({
          verdict: "unknown",
          evidence_state: "invalid_output",
          reason_code: "verifier_output_invalid",
          judge: { stdout_text: null, stdout_sha256: null },
        })
        const judgeId = record.judge?.attempt_id ?? ""
        const output = await reader.readCalibrationOutput(judgeId)
        if (output === null) throw new Error("the completed run's receipt vouches for it")
        expect(Buffer.from(output.stdout.bytes()).subarray(-after.byteLength).equals(after)).toBe(
          true,
        )
        expect((await reader.inspect(judgeId))?.receipt).toMatchObject({
          termination_reason: "completed",
          exit_code: 0,
          output_available: true,
        })
      }
      expect(await calibrateTaskWorldAcceptance(input)).toEqual(view)
    },
    FAKE_CALIBRATION_TIMEOUT_MS,
  )

  it.each([
    ["0xFF bytes in the verdict", "ffff", true],
    ["a lone continuation byte in the verdict", "80", true],
    ["a character cut at the end of the output", "e282", false],
  ])(
    "keeps the raw digest of output that is not UTF-8 (%s) and judges it invalid output",
    async (_label, invalidHex, insideVerdict) => {
      const fixture = await readyTask()
      const invalid = Buffer.from(invalidHex, "hex")
      // Each verdict would parse if its invalid bytes were replaced with U+FFFD; JSON text exchanged
      // between systems must be UTF-8 (RFC 8259, 8.1), so it is not a verdict.
      const verdict = Buffer.concat([
        Buffer.from(
          '{"schema":"goppi.task_world_acceptance_verdict.v1","verdict":"reject","reason":"',
        ),
        ...(insideVerdict ? [invalid, Buffer.from('"}\n')] : [Buffer.from('x"}\n'), invalid]),
      ])
      const fake = await fakeDocker(fixture, {
        calibrationAccept: STATE_ACCEPT,
        calibrationVerdictHex: verdict.toString("hex"),
      })
      const input = { ...calibrationInput(fixture), docker_executable: fake.executable }
      const view = await calibrateTaskWorldAcceptance(input)
      expect(view).toMatchObject({ state: "unknown", recorded_controls: 6, observed_verdicts: 0 })
      const reader = await openDockerAttemptReader(fixture.projectRoot)
      for (const record of await controlRecords(fixture)) {
        // Only exact text is kept: the stdout bytes have none, the empty stderr is exact.
        expect(record).toMatchObject({
          verdict: "unknown",
          evidence_state: "invalid_output",
          reason_code: "verifier_output_invalid",
          judge: { stdout_text: null, stdout_sha256: null, stderr_text: "" },
        })
        const judgeId = record.judge?.attempt_id ?? ""
        const output = await reader.readCalibrationOutput(judgeId)
        if (output === null) throw new Error("the completed run's receipt vouches for it")
        expect(
          Buffer.from(output.stdout.bytes()).subarray(-verdict.byteLength).equals(verdict),
        ).toBe(true)
        expect((await reader.inspect(judgeId))?.receipt).toMatchObject({
          termination_reason: "completed",
          exit_code: 0,
          output_available: true,
          stdout_digest: rawStreamDigest("stdout", output.stdout.bytes()),
          stderr_digest: rawStreamDigest("stderr", output.stderr.bytes()),
        })
      }
      expect(await calibrateTaskWorldAcceptance(input)).toEqual(view)
    },
    FAKE_CALIBRATION_TIMEOUT_MS,
  )

  it(
    "concludes a control recovered without its terminal observation instead of waiting",
    async () => {
      const fixture = await readyTask()
      const input = calibrationInput(fixture)
      // Without Docker the intent fixes the control attempt IDs and no control runs.
      await calibrateTaskWorldAcceptance(input)
      const store = await openTaskWorldCalibrationStore(
        fixture.projectRoot,
        fixture.taskId,
        fixture.testId,
      )
      const intent = (await store.inspect()).intent
      if (intent?.schema !== "goppi.task_world_calibration_intent.v2")
        throw new Error("expected an isolated-judge calibration")
      const baseId = intent.controls[0]?.exercise_attempt_id ?? ""
      const journal = join(fixture.projectRoot, ".goppi/docker-attempts", baseId)
      // The base control's exercise journal turns read-only once its start is sent, so neither its
      // output nor its receipt can be stored and its owner leaves it started and unconcluded.
      const fake = await fakeDocker(fixture, {
        journal,
        lockJournalOnStart: true,
        calibrationAccept: STATE_ACCEPT,
      })
      const run = { ...input, docker_executable: fake.executable }
      try {
        // The read-only journal also fails the owner's own reread of it.
        await expect(calibrateTaskWorldAcceptance(run)).rejects.toThrow("PATH_INVALID")
      } finally {
        await chmod(journal, 0o700)
      }
      expect(
        await openDockerAttemptReader(fixture.projectRoot).then((r) => r.inspect(baseId)),
      ).toMatchObject({ startIntended: true, receipt: null })
      // With its owner gone the next call recovers the run as `outcome_unknown_after_start`, whose
      // input can never be checked, and concludes it.
      const reservationPath = join(journal, "00-reserved.json")
      await rewriteBoundReservation(reservationPath, (reservation) => ({
        ...reservation,
        owner: { ...(reservation["owner"] as object), pid: UNALLOCATABLE_PID },
      }))
      await fake.configure({ lockJournalOnStart: false })
      const view = await calibrateTaskWorldAcceptance(run)
      expect(view).toMatchObject({ state: "unknown", recorded_controls: 6, observed_verdicts: 5 })
      const reader = await openDockerAttemptReader(fixture.projectRoot)
      expect(await reader.inspect(baseId)).toMatchObject({
        receipt: { termination_reason: "outcome_unknown_after_start", output_available: false },
        calibrationInputCheck: null,
        cleanup: "removed",
      })
      expect(
        (await store.inspect()).controls.find((record) => record.control_id === "base"),
      ).toMatchObject({
        verdict: "unknown",
        evidence_state: "operational_unknown",
        reason_code: "input_check_incomplete",
        exercise: { input_check_digest: null },
        judge: null,
      })
      expect(await calibrateTaskWorldAcceptance(run)).toEqual(view)
    },
    FAKE_CALIBRATION_TIMEOUT_MS,
  )
})

/** A receipt's framed stream digest, computed over raw bytes independently of the code. */
function rawStreamDigest(stream: "stdout" | "stderr", raw: Uint8Array): string {
  const domain = `goppi:docker-${stream}:v1`
  const hash = createHash("sha256")
  hash.update(`${Buffer.byteLength(domain)}:${domain}${raw.byteLength}:`)
  hash.update(raw)
  return `sha256:${hash.digest("hex")}`
}
