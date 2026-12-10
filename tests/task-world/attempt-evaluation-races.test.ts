import { existsSync } from "node:fs"

import { afterAll, afterEach, describe, expect, it, vi } from "vitest"
import {
  sealTaskWorldAttemptAcceptanceV2,
  type TaskWorldAttemptAcceptance,
  type TaskWorldAttemptAcceptanceV2,
} from "../../src/contracts/task-world-attempt-evaluation.js"
import { createLocalDockerExecutor } from "../../src/runtime/docker-executor.js"
import { openDockerAttemptReader } from "../../src/runtime/docker-store.js"
import { openTaskWorldCalibrationStore } from "../../src/runtime/task-world-calibration-store.js"
import {
  acceptanceCreatesById,
  attemptConfig,
  type Evaluation,
  PENDING,
  ranAttempt,
} from "./attempt-evaluation-fixture.js"
import {
  cleanupExecutionFixtures,
  disposeExecutionSnapshot,
  snapshotPolicy,
} from "./execution-run-fixture.js"

// Each injection acts only while a test sets it; otherwise every call reaches the real module.
const injected = vi.hoisted(() => ({
  /** A PID this host reports a process for, as when it is reused; null asks the process table. */
  heldPid: null as number | null,
  /** Runs once before the next acceptance record write, as a concurrent evaluation would. */
  beforePublish: null as ((record: TaskWorldAttemptAcceptance) => Promise<void>) | null,
}))

// Recovery and the view judge an owner alive by `kill(pid, 0)` alone, so a held PID is injected
// there: replacing the exported judgment would miss the runtime's own calls inside its module.
const kill = process.kill.bind(process)
vi.spyOn(process, "kill").mockImplementation((pid, signal) =>
  signal === 0 && pid === injected.heldPid ? true : kill(pid, signal),
)

vi.mock("../../src/runtime/task-world-calibration-store.js", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../../src/runtime/task-world-calibration-store.js")>()
  return {
    ...original,
    openTaskWorldCalibrationStore: async (
      ...input: Parameters<typeof original.openTaskWorldCalibrationStore>
    ) => {
      const store = await original.openTaskWorldCalibrationStore(...input)
      return Object.freeze({
        ...store,
        publishAttemptAcceptanceVerified: async (record: TaskWorldAttemptAcceptance) => {
          const before = injected.beforePublish
          injected.beforePublish = null
          await before?.(record)
          return store.publishAttemptAcceptanceVerified(record)
        },
      })
    },
  }
})

// The v5 request needs a nonzero candidate UID and GID; the fake flow needs POSIX ownership.
const describeFlow =
  process.platform === "win32" || process.getuid?.() === 0 || process.getgid?.() === 0
    ? describe.skip
    : describe

afterEach(async () => {
  injected.heldPid = null
  injected.beforePublish = null
  await cleanupExecutionFixtures()
})
afterAll(disposeExecutionSnapshot)

describeFlow("acceptance runs with an injected owner or concurrent writer (fake Docker)", () => {
  it("keeps a run in progress while a process with its owner's PID exists, then records its recovery", async () => {
    const attempt = await ranAttempt(
      await snapshotPolicy({
        ...attemptConfig({ "src/state.js": PENDING }),
        killParentOnAcceptanceStart: true,
      }),
    )
    expect(await attempt.evaluateInWorker()).toBe("killed")
    await attempt.fake.configure({ killParentOnAcceptanceStart: false })
    const owner = await killedOwner(attempt)
    // A process holding the dead owner's PID (a reused PID) blocks recovery: no receipt is written
    // and its container is not stopped.
    injected.heldPid = owner.pid
    const blocked = await attempt.evaluate()
    expect(blocked).toMatchObject({
      patch_receipt: "sealed",
      acceptance_run: "in_progress",
      refusals: [],
      next_action: "evaluate_attempt",
    })
    const attemptId = blocked.evaluation_attempt_id ?? ""
    expect(attemptId).toBe(owner.attemptId)
    const reader = await openDockerAttemptReader(attempt.project)
    expect(await reader.inspect(attemptId)).toMatchObject({ terminalObserved: null, receipt: null })
    expect(
      Object.values((await attempt.fake.state()).containers).filter(
        (container) => container.running,
      ),
    ).toHaveLength(1)
    // A process that saw the owner gone recovered the run: a receipt and cleanup, and no input
    // check, which a run recovered without its terminal observation can never get.
    injected.heldPid = null
    expect(
      await createLocalDockerExecutor({
        projectRoot: attempt.project,
        workspaceRoot: attempt.fixture.calibrationRoot,
        dockerExecutable: attempt.fake.executable,
      }).recoverTaskWorldCalibration(attemptId),
    ).toEqual({ kind: "unavailable", code: "INPUT_CHECK_INCOMPLETE", retryable: false })
    const journal = await reader.inspect(attemptId)
    expect(journal).toMatchObject({ cleanup: "removed", calibrationInputCheck: null })
    expect(journal?.receipt?.termination_reason).toBe("outcome_unknown_after_start")
    // The recovery concluded the run by the rule every v4 caller shares; a process now holding the
    // owner's PID changes nothing.
    injected.heldPid = owner.pid
    expect(await attempt.evaluate()).toMatchObject({
      acceptance_run: "unknown",
      reason_code: "input_check_incomplete",
      next_action: "inspect_attempt_result",
    })
    // The exercise's outcome is unknown, so it established no observation and no judge ran.
    expect(await attempt.record()).toMatchObject({
      verdict: "unknown",
      evidence_state: "operational_unknown",
      reason_code: "input_check_incomplete",
      exercise: { termination_reason: "outcome_unknown_after_start", input_check_digest: null },
      judge: null,
    })
    expect(acceptanceCreatesById(await attempt.fake.calls())).toEqual([1])
  }, 180_000)

  it("adopts a concurrent record of the same runs and verdict whatever reason it names", async () => {
    // A judge whose output lacks the loader's marker: an unknown verdict from started runs.
    const attempt = await ranAttempt(
      await snapshotPolicy({
        ...attemptConfig({ "src/state.js": PENDING }),
        acceptanceRawStdoutHex: Buffer.from("no marker").toString("hex"),
      }),
    )
    writeFirst(attempt, { reason_code: "input_check_incomplete" })
    const result = await attempt.evaluate()
    expect(result).toMatchObject({
      patch_receipt: "sealed",
      acceptance_run: "unknown",
      reason_code: "input_check_incomplete",
      refusals: [],
      next_action: "inspect_attempt_result",
    })
    expect(await attempt.record()).toMatchObject({
      verdict: "unknown",
      evidence_state: "operational_unknown",
      reason_code: "input_check_incomplete",
    })
    expect(await attempt.evaluate()).toEqual(result)
    expect(acceptanceCreatesById(await attempt.fake.calls())).toEqual([1, 1])
  }, 180_000)

  it("refuses a concurrent record of the same runs with another verdict as a conflict", async () => {
    const attempt = await ranAttempt(
      await snapshotPolicy(attemptConfig({ "src/state.js": PENDING })),
    )
    writeFirst(attempt, {
      verdict: "unknown",
      evidence_state: "operational_unknown",
      reason_code: "input_check_incomplete",
    })
    expect(await attempt.evaluate()).toMatchObject({
      patch_receipt: "sealed",
      acceptance_run: "unknown",
      refusals: ["evaluation_evidence_invalid"],
    })
    expect(await attempt.record()).toMatchObject({
      verdict: "unknown",
      reason_code: "input_check_incomplete",
    })
  }, 180_000)

  it("reports a record write that stored nothing and records the run on the next call", async () => {
    const attempt = await ranAttempt(
      await snapshotPolicy(attemptConfig({ "src/state.js": PENDING })),
    )
    injected.beforePublish = async () => {
      throw new Error("INJECTED_RECORD_WRITE_FAILURE")
    }
    const first = await attempt.evaluate()
    expect(first).toMatchObject({
      patch_receipt: "sealed",
      acceptance_run: "in_progress",
      refusals: ["evaluation_record_unavailable"],
      next_action: "evaluate_attempt",
    })
    expect(existsSync(attempt.acceptancePath)).toBe(false)
    expect(await attempt.evaluate()).toMatchObject({
      evaluation_attempt_id: first.evaluation_attempt_id,
      acceptance_run: "observed_accept_local_unverified",
      refusals: [],
    })
    expect(acceptanceCreatesById(await attempt.fake.calls())).toEqual([1, 1])
  }, 180_000)
})

/** The `acc-` attempt a killed evaluation worker owned, and the owner PID its journal records. */
async function killedOwner(
  attempt: Evaluation,
): Promise<Readonly<{ attemptId: string; pid: number }>> {
  const label = (await attempt.fake.calls())
    .flatMap((call) => call.argv)
    .find((argument) => argument.startsWith("dev.goppi.attempt=acc-"))
  const attemptId = label?.slice("dev.goppi.attempt=".length) ?? ""
  const journal = await (await openDockerAttemptReader(attempt.project)).inspect(attemptId)
  if (journal === null) throw new Error("the killed worker journaled no acceptance attempt")
  return { attemptId, pid: journal.reservation.owner.pid }
}

/**
 * Before the evaluation's own write, stores its record with `change` applied, as a concurrent
 * evaluation of the same run would.
 */
function writeFirst(attempt: Evaluation, change: Partial<TaskWorldAttemptAcceptanceV2>): void {
  injected.beforePublish = async (record) => {
    const { content_digest: _digest, ...fields } = record
    await (
      await openTaskWorldCalibrationStore(attempt.project, attempt.taskId, attempt.fixture.testId)
    ).publishAttemptAcceptance(sealTaskWorldAttemptAcceptanceV2({ ...fields, ...change }))
  }
}
