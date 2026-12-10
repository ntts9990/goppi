import { afterAll, afterEach, describe, expect, it } from "vitest"

import {
  readTaskWorldExecutionAttempt,
  readTaskWorldExecutionAttemptWithAcceptance,
} from "../../src/application/task-world/execution-attempt.js"
import {
  openTaskWorldCalibrationStore,
  type VerifiedAcceptanceRead,
} from "../../src/runtime/task-world-calibration-store.js"
import { attemptConfig, PENDING, ranAttempt } from "./attempt-evaluation-fixture.js"
import {
  cleanupExecutionFixtures,
  disposeExecutionSnapshot,
  snapshotPolicy,
} from "./execution-run-fixture.js"

afterEach(cleanupExecutionFixtures)
afterAll(disposeExecutionSnapshot)

// The fake flow needs POSIX ownership, as in the other attempt evaluation files.
const describeFlow =
  process.platform === "win32" || process.getuid?.() === 0 || process.getgid?.() === 0
    ? describe.skip
    : describe

// An evaluation hands the read of its attempt the acceptance it just verified. The read checks that
// acceptance's candidate and calibration against the attempt's policy; the task and test of the
// acceptance record itself are checked before. Live attempts take the same evaluation read.
describeFlow("the verified acceptance an evaluation hands its attempt read (fake Docker)", () => {
  it("reads the acceptance bound to the policy as the stored one, and refuses one bound elsewhere", async () => {
    const attempt = await ranAttempt(
      await snapshotPolicy(attemptConfig({ "src/state.js": PENDING })),
    )
    expect(await attempt.evaluate()).toMatchObject({
      acceptance_run: "observed_accept_local_unverified",
    })
    const alone = await readTaskWorldExecutionAttempt(attempt.project, attempt.taskId)
    const verified = await (
      await openTaskWorldCalibrationStore(attempt.project, attempt.taskId, attempt.policy.test_id)
    ).readAttemptAcceptance()
    if (verified === null) throw new Error("the evaluation stores its acceptance")
    const read = (acceptance: VerifiedAcceptanceRead) =>
      readTaskWorldExecutionAttemptWithAcceptance(attempt.project, attempt.taskId, acceptance)

    expect(await read(verified)).toEqual(alone)
    expect(alone).toMatchObject({
      gate: "attempt_recorded",
      acceptance_run: "observed_accept_local_unverified",
      evaluation_reason: "verifier_accept",
    })

    const otherTask = "task-ffffffffffffffffffffffffffffffff"
    const otherTest = "test-ffffffffffffffffffffffffffffffff"
    const result = verified.calibration.result
    if (result === null) throw new Error("the calibration that admitted the test has a result")
    for (const elsewhere of [
      { ...verified, candidate: { ...verified.candidate, task_id: otherTask } },
      { ...verified, candidate: { ...verified.candidate, test_id: otherTest } },
      {
        ...verified,
        calibration: {
          ...verified.calibration,
          result: { ...result, content_digest: `sha256:${"c".repeat(64)}` },
        },
      },
    ] as VerifiedAcceptanceRead[])
      expect(await read(elsewhere)).toMatchObject({
        gate: "attempt_recorded",
        attempt_id: attempt.policy.attempt_id,
        acceptance_run: "unknown",
        evaluation_reason: "evaluation_evidence_invalid",
      })
  }, 180_000)
})
