import { existsSync } from "node:fs"
import { chmod, readFile, rm, stat, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

import { afterAll, afterEach, describe, expect, it, vi } from "vitest"
import {
  judgeTaskWorldExerciseRun,
  runTaskWorldAcceptanceTest,
  taskWorldAcceptanceOutputFromEvidence,
} from "../../src/application/task-world/acceptance-run.js"
import { evaluateTaskWorldPiAttempt } from "../../src/application/task-world/attempt-evaluation.js"
import {
  publishTaskWorldIsolatedTestInput,
  readTaskWorldSelectedBaseFiles,
} from "../../src/application/task-world/calibration-materialize.js"
import { readTaskWorldTask } from "../../src/application/task-world/task-service.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import {
  sealTaskWorldAttemptAcceptanceV2,
  type TaskWorldAttemptAcceptance,
  type TaskWorldAttemptAcceptanceV2,
} from "../../src/contracts/task-world-attempt-evaluation.js"
import { validateTaskWorldDockerRequestV4 } from "../../src/runtime/docker-contracts.js"
import { createLocalDockerExecutor } from "../../src/runtime/docker-executor.js"
import { openDockerAttemptReader } from "../../src/runtime/docker-store.js"
import { openTaskWorldAcceptanceStore } from "../../src/runtime/task-world-acceptance-store.js"
import { openTaskWorldTaskStore } from "../../src/runtime/task-world-task-store.js"
import { rebindDockerOwnerScopeFixture } from "../runtime/docker-owner-scope-fixture.js"
import { UNALLOCATABLE_PID } from "../runtime/unallocatable-pid.js"
import {
  acceptanceCreates,
  acceptanceCreatesById,
  attemptConfig,
  PENDING,
  ranAttempt,
} from "./attempt-evaluation-fixture.js"
import {
  cleanupExecutionFixtures,
  disposeExecutionSnapshot,
  expectOneTaskResult,
  snapshotPolicy,
  snapshotTask,
} from "./execution-run-fixture.js"

// The provider credentials this build's one profile's gateway holds, none, unless a test stands
// in a later profile whose gateway holds a provider key.
const profile = vi.hoisted(() => ({ gatewayCredentials: null as readonly string[] | null }))
vi.mock("../../src/runtime/docker-contracts.js", async (importOriginal) => {
  const contracts = await importOriginal<typeof import("../../src/runtime/docker-contracts.js")>()
  return {
    ...contracts,
    taskWorldPiGatewayCredentialNames: (name: string) =>
      profile.gatewayCredentials ?? contracts.taskWorldPiGatewayCredentialNames(name),
  }
})

// The v5 request needs a nonzero candidate UID and GID; the fake flow needs POSIX ownership.
const describeFlow =
  process.platform === "win32" || process.getuid?.() === 0 || process.getgid?.() === 0
    ? describe.skip
    : describe

afterEach(async () => {
  profile.gatewayCredentials = null
  await cleanupExecutionFixtures()
})
afterAll(disposeExecutionSnapshot)

// One of five fake Docker attempt evaluation files, with attempt-evaluation,
// attempt-evaluation-refusals, attempt-evaluation-unreadable and
// attempt-evaluation-candidate-output, kept apart so Vitest's shards can run them at once
// (docs/LOCAL_CI.md).

describeFlow("ending every acceptance run of a sealed patch (fake Docker)", () => {
  // `readyTask` begins calibration before the first exercise creates docker-attempts; the later
  // control verification must open its journal reader after that namespace appears.
  it("retries a run whose start was not observed, one generation per call", async () => {
    const attempt = await ranAttempt(
      await snapshotPolicy({
        ...attemptConfig({ "src/state.js": PENDING }),
        acceptanceStartFailures: 1,
      }),
    )
    const first = await attempt.evaluate()
    expect(first, JSON.stringify(first)).toMatchObject({
      patch_receipt: "sealed",
      acceptance_run: "not_run",
      reason_code: "evaluation_infrastructure_unobserved",
      refusals: [],
      next_action: "evaluate_attempt",
    })
    expect(acceptanceCreates(await attempt.fake.calls())).toBe(1)
    if (first.evaluation_attempt_id === null) throw new Error("acceptance attempt id missing")
    const firstJournal = await (await openDockerAttemptReader(attempt.project)).inspect(
      first.evaluation_attempt_id,
    )
    expect(firstJournal).toMatchObject({
      journalProfile: "task_world_attempt_run_observation.v2",
      runObserved: {
        state: "closed_without_start",
        basis: "start_failed_and_absent",
      },
    })
    expect(await readTaskWorldTask(attempt.project, attempt.taskId)).toMatchObject({
      acceptance_run: "not_run",
      next_action: "evaluate_attempt",
    })
    const second = await attempt.evaluate()
    expect(second).toMatchObject({
      acceptance_run: "observed_accept_local_unverified",
      next_action: "inspect_attempt_result",
    })
    expect(second.evaluation_attempt_id).not.toBe(first.evaluation_attempt_id)
    expect(await attempt.record()).toMatchObject({ generation: 1, judge_try: 0, verdict: "accept" })
    // The unobserved exercise, then the next generation's exercise and its judge.
    expect(acceptanceCreatesById(await attempt.fake.calls())).toEqual([1, 1, 1])
  }, 180_000)

  it("refuses a record the earlier reading published over a generation whose start record says unknown", async () => {
    const attempt = await ranAttempt(
      await snapshotPolicy({
        ...attemptConfig({ "src/state.js": PENDING }),
        acceptanceStartFailures: 1,
      }),
    )
    // The first generation never started and the second concluded, so the record names the second.
    const first = await attempt.evaluate()
    if (first.evaluation_attempt_id === null) throw new Error("acceptance attempt id missing")
    await attempt.evaluate()
    expect(await attempt.record()).toMatchObject({ generation: 1, verdict: "accept" })
    // Had the first generation's start been one its executor could not classify, the record would
    // say `unknown`; the earlier reading of the new profile counted that run unobserved, started the
    // second generation and published exactly this record over it.
    await rewriteRunObserved(
      join(attempt.project, ".goppi/docker-attempts", first.evaluation_attempt_id),
      {
        state: "unknown",
        basis: "start_status_unresolved",
      },
    )
    // The start record now makes the first generation a concluded run, so the record no longer
    // belongs to the journal: it is refused as evidence, never trusted as the second generation's.
    expect(await readTaskWorldTask(attempt.project, attempt.taskId)).toMatchObject({
      acceptance_run: "unknown",
      next_action: "preserve_evidence",
    })
    expect(await attempt.evaluate()).toMatchObject({
      acceptance_run: "unknown",
      reason_code: "evaluation_evidence_invalid",
      refusals: ["evaluation_evidence_invalid"],
      next_action: "preserve_evidence",
    })
    expect(await attempt.record()).toMatchObject({ generation: 1 })
  }, 180_000)

  it("tries a judge whose start was not observed again on the same observation", async () => {
    const attempt = await ranAttempt(
      await snapshotPolicy({
        ...attemptConfig({ "src/state.js": PENDING }),
        acceptanceJudgeStartFailures: 1,
      }),
    )
    const first = await attempt.evaluate()
    // The exercise concluded and the judge's start was not observed: no verdict yet, and the
    // next call resumes the same generation and tries another judge start on the same observation.
    expect(first, JSON.stringify(first)).toMatchObject({
      patch_receipt: "sealed",
      acceptance_run: "in_progress",
      reason_code: "evaluation_infrastructure_unobserved",
      executor_code: null,
      refusals: [],
      next_action: "evaluate_attempt",
    })
    expect(existsSync(attempt.acceptancePath)).toBe(false)
    expect(await readTaskWorldTask(attempt.project, attempt.taskId)).toMatchObject({
      patch_receipt: "sealed",
      acceptance_run: "in_progress",
      next_action: "evaluate_attempt",
    })
    expect((await expectOneTaskResult(attempt.project, attempt.taskId)).attempt).toMatchObject({
      evaluation_attempt_id: first.evaluation_attempt_id,
      reason_code: "evaluation_infrastructure_unobserved",
    })
    const second = await attempt.evaluate()
    expect(second).toMatchObject({
      acceptance_run: "observed_accept_local_unverified",
      reason_code: "verifier_accept",
      evaluation_attempt_id: first.evaluation_attempt_id,
    })
    const record = judged(await attempt.record())
    expect(record).toMatchObject({ generation: 0, judge_try: 1, verdict: "accept" })
    // One exercise, never rerun, and two judges on its one observation.
    expect(acceptanceCreatesById(await attempt.fake.calls())).toEqual([1, 1, 1])
  }, 180_000)

  it("records an exhausted unknown after three judges whose start was never observed", async () => {
    const attempt = await ranAttempt(
      await snapshotPolicy({
        ...attemptConfig({ "src/state.js": PENDING }),
        acceptanceJudgeStartFailures: 3,
      }),
    )
    for (let call = 0; call < 2; call += 1)
      expect(await attempt.evaluate()).toMatchObject({
        patch_receipt: "sealed",
        acceptance_run: "in_progress",
        reason_code: "evaluation_infrastructure_unobserved",
        executor_code: null,
        refusals: [],
        next_action: "evaluate_attempt",
      })
    const last = await attempt.evaluate()
    expect(last).toMatchObject({
      acceptance_run: "unknown",
      reason_code: "evaluation_attempts_exhausted",
      next_action: "inspect_attempt_result",
    })
    expect(judged(await attempt.record())).toMatchObject({
      generation: 0,
      judge_try: 2,
      verdict: "unknown",
      evidence_state: "operational_unknown",
      reason_code: "evaluation_attempts_exhausted",
      exercise: { termination_reason: "completed", exit_code: 0 },
      judge: { termination_reason: "start_failed" },
    })
    expect(await attempt.evaluate()).toEqual(last)
    expect(acceptanceCreatesById(await attempt.fake.calls())).toEqual([1, 1, 1, 1])
  }, 180_000)

  it("records an exhausted unknown after three runs whose start was never observed", async () => {
    const attempt = await ranAttempt(
      await snapshotPolicy({
        ...attemptConfig({ "src/state.js": PENDING }),
        acceptanceStartFailures: 3,
      }),
    )
    for (let call = 0; call < 2; call += 1)
      expect(await attempt.evaluate()).toMatchObject({
        acceptance_run: "not_run",
        reason_code: "evaluation_infrastructure_unobserved",
      })
    const last = await attempt.evaluate()
    expect(last).toMatchObject({
      patch_receipt: "sealed",
      acceptance_run: "unknown",
      reason_code: "evaluation_attempts_exhausted",
      next_action: "inspect_attempt_result",
    })
    expect(await attempt.record()).toMatchObject({
      generation: 2,
      verdict: "unknown",
      evidence_state: "operational_unknown",
      reason_code: "evaluation_attempts_exhausted",
      exercise: { termination_reason: "start_failed" },
      judge: null,
    })
    expect(await attempt.evaluate()).toEqual(last)
    expect(acceptanceCreatesById(await attempt.fake.calls())).toEqual([1, 1, 1])
    expect((await expectOneTaskResult(attempt.project, attempt.taskId)).attempt).toMatchObject({
      evaluation_attempt_id: last.evaluation_attempt_id,
      reason_code: "evaluation_attempts_exhausted",
    })
  }, 180_000)

  it("concludes a run whose evaluator died while it ran as unknown, never a second run", async () => {
    const ready = await snapshotPolicy({
      ...attemptConfig({ "src/state.js": PENDING }),
      killParentOnAcceptanceStart: true,
    })
    const attempt = await ranAttempt(ready)
    expect(await attempt.evaluateInWorker()).toBe("killed")
    expect(await readTaskWorldTask(attempt.project, attempt.taskId)).toMatchObject({
      acceptance_run: "in_progress",
      next_action: "evaluate_attempt",
    })
    await attempt.fake.configure({ killParentOnAcceptanceStart: false })
    const result = await attempt.evaluate()
    expect(result, JSON.stringify(result)).toMatchObject({
      patch_receipt: "sealed",
      acceptance_run: "unknown",
      next_action: "inspect_attempt_result",
    })
    // The conclusion its owner's death once reached through a PID check, now by the shared rule.
    // No observation is established, so no judge runs.
    expect(await attempt.record()).toMatchObject({
      generation: 0,
      verdict: "unknown",
      evidence_state: "operational_unknown",
      reason_code: "input_check_incomplete",
      exercise: { termination_reason: "outcome_unknown_after_start", input_check_digest: null },
      observation_inventory_digest: null,
      judge: null,
    })
    expect(await attempt.evaluate()).toEqual(result)
    expect(acceptanceCreatesById(await attempt.fake.calls())).toEqual([1])
    if (result.evaluation_attempt_id === null) throw new Error("acceptance attempt id missing")
    const journal = await (await openDockerAttemptReader(attempt.project)).inspect(
      result.evaluation_attempt_id,
    )
    expect(journal).toMatchObject({
      journalProfile: "task_world_attempt_run_observation.v2",
      runObserved: { state: "started" },
    })
  }, 180_000)

  it("concludes in its first run output whose raw bytes fit the cap though decoding expands them", async () => {
    // 400 KiB of invalid UTF-8 is within the 1 MiB output cap; it is kept as bytes, not text.
    const attempt = await ranAttempt(
      await snapshotPolicy({
        ...attemptConfig({ "src/state.js": PENDING }),
        acceptanceRawStdoutHex: "ff".repeat(400 * 1024),
      }),
    )
    // The first owner stores the output and concludes the run while it is still alive.
    const result = await attempt.evaluateInWorker()
    expect(result, JSON.stringify(result)).toMatchObject({
      patch_receipt: "sealed",
      acceptance_run: "unknown",
      reason_code: "journal_input_check_missing",
      next_action: "inspect_attempt_result",
    })
    // Judged by the existing rules: the judge's output lacks the loader's input marker.
    expect(await attempt.record()).toMatchObject({
      generation: 0,
      verdict: "unknown",
      evidence_state: "operational_unknown",
      reason_code: "journal_input_check_missing",
      judge: {
        termination_reason: "completed",
        exit_code: 0,
        stdout_text: null,
        stdout_sha256: null,
      },
    })
    expect(await attempt.evaluate()).toMatchObject({
      acceptance_run: "unknown",
      reason_code: "journal_input_check_missing",
    })
    expect(acceptanceCreatesById(await attempt.fake.calls())).toEqual([1, 1])
  }, 180_000)

  it.each([
    // After its input marker the test prints 400 KiB of 0xFF, within the 1 MiB output cap.
    ["400 KiB of 0xFF", "ff".repeat(400 * 1024)],
    // A verdict that would parse were its invalid byte replaced with U+FFFD.
    [
      "an accept with an invalid byte",
      Buffer.concat([
        Buffer.from(
          '{"schema":"goppi.task_world_acceptance_verdict.v1","verdict":"accept","reason":"',
        ),
        Buffer.of(0xff),
        Buffer.from('"}\n'),
      ]).toString("hex"),
    ],
  ])(
    "judges a marked verdict line that is not UTF-8 (%s) as invalid output",
    async (_label, hex) => {
      const attempt = await ranAttempt(
        await snapshotPolicy({
          ...attemptConfig({ "src/state.js": PENDING }),
          acceptanceVerdictHex: hex,
        }),
      )
      const result = await attempt.evaluate()
      expect(result, JSON.stringify(result)).toMatchObject({
        patch_receipt: "sealed",
        acceptance_run: "unknown",
        reason_code: "verifier_output_invalid",
        next_action: "inspect_attempt_result",
      })
      const record = judged(await attempt.record())
      expect(record).toMatchObject({
        generation: 0,
        verdict: "unknown",
        evidence_state: "invalid_output",
        reason_code: "verifier_output_invalid",
        judge: { termination_reason: "completed", exit_code: 0 },
      })
      // JSON text exchanged between systems is UTF-8 (RFC 8259, 8.1); the bytes have no text.
      expect(record.judge?.input_check_digest).not.toBeNull()
      expect(record.judge).toMatchObject({
        stdout_text: null,
        stdout_sha256: null,
        stderr_text: "",
      })
      expect(acceptanceCreatesById(await attempt.fake.calls())).toEqual([1, 1])
    },
    180_000,
  )

  it("keeps every view and evaluation when output no judgment reads is damaged", async () => {
    // The first start is not observed; the second run prints a verdict that is not UTF-8, which is
    // judged invalid output and recorded without its text.
    const attempt = await ranAttempt(
      await snapshotPolicy({
        ...attemptConfig({ "src/state.js": PENDING }),
        acceptanceStartFailures: 1,
        acceptanceVerdictHex: "ff",
      }),
    )
    expect(await attempt.evaluate()).toMatchObject({ acceptance_run: "not_run" })
    const evaluated = await attempt.evaluate()
    const record = judged(await attempt.record())
    expect(record).toMatchObject({ generation: 1, evidence_state: "invalid_output" })
    const view = await readTaskWorldTask(attempt.project, attempt.taskId)
    const damage = async (attemptId: string) => {
      await writeFile(
        join(attempt.project, ".goppi/docker-attempts", attemptId, "25-calibration-output.json"),
        "damaged\n",
      )
      await expect(
        (await openDockerAttemptReader(attempt.project)).readCalibrationOutput(attemptId),
      ).rejects.toThrow()
    }
    // The judge's stored output is damaged. Its state is its receipt's, its record keeps no text to
    // bind to it, and the earlier generation's start was never observed, so no judgment reads it.
    await damage(record.judge?.attempt_id ?? "")
    expect(await readTaskWorldTask(attempt.project, attempt.taskId)).toEqual(view)
    expect(await attempt.evaluate()).toEqual(evaluated)
    expect(acceptanceCreatesById(await attempt.fake.calls())).toEqual([1, 1, 1])
    // The exercise's stored output is what the judge's observation derives from, so once it is
    // damaged the record can no longer show what the judge read.
    await damage(record.attempt_id)
    expect(await readTaskWorldTask(attempt.project, attempt.taskId)).toMatchObject({
      acceptance_run: "unknown",
      next_action: "preserve_evidence",
    })
  }, 180_000)

  it("concludes a run whose owner left before its input check and whose copy is gone, once", async () => {
    const attempt = await ranAttempt(
      await snapshotPolicy(attemptConfig({ "src/state.js": PENDING })),
    )
    const first = await attempt.evaluate()
    const attemptId = first.evaluation_attempt_id ?? ""
    const journal = join(attempt.project, ".goppi/docker-attempts", attemptId)
    // The owner left after the exercise's receipt and cleanup, before its `60`, any judge and the
    // record, and the evaluator-only copy its input check reads was cleaned up since.
    await forgetJudge(attempt, judged(await attempt.record()))
    await rm(join(journal, "60-calibration-input-checked.json"))
    await rm(attempt.acceptancePath)
    await rm(join(attempt.fixture.calibrationRoot, attemptId), { recursive: true })
    const reservationPath = join(journal, "00-reserved.json")
    await rewriteBoundReservation(reservationPath, (reservation) => ({
      ...reservation,
      owner: { ...(reservation["owner"] as object), pid: UNALLOCATABLE_PID },
    }))
    const resumed = await attempt.evaluate()
    expect(resumed, JSON.stringify(resumed)).toMatchObject({
      patch_receipt: "sealed",
      acceptance_run: "unknown",
      next_action: "inspect_attempt_result",
    })
    // The resumed check is recorded as the first owner records one: the copy it checks is gone.
    expect(
      (await (await openDockerAttemptReader(attempt.project)).inspect(attemptId))
        ?.calibrationInputCheck?.status,
    ).toBe("workspace_changed")
    // An exercise whose input is unverified established no observation, so no judge runs.
    expect(await attempt.record()).toMatchObject({
      generation: 0,
      verdict: "unknown",
      evidence_state: "operational_unknown",
      reason_code: "exercise_input_unverified",
      exercise: { termination_reason: "completed" },
      judge: null,
    })
    for (let call = 0; call < 2; call += 1) expect(await attempt.evaluate()).toEqual(resumed)
    // The exercise and the judge of the first call; nothing ran since.
    expect(acceptanceCreatesById(await attempt.fake.calls())).toEqual([1, 1])
  }, 180_000)

  it("concludes a run whose owner left before its input check and whose stored output fails its receipt", async () => {
    const attempt = await ranAttempt(
      await snapshotPolicy(attemptConfig({ "src/state.js": PENDING })),
    )
    const first = await attempt.evaluate()
    const attemptId = first.evaluation_attempt_id ?? ""
    const journal = join(attempt.project, ".goppi/docker-attempts", attemptId)
    // The owner left after the exercise's receipt and cleanup, before its `60`, any judge and the
    // record, and the stored output was damaged since: bytes its receipt does not vouch for, which
    // no retry repairs.
    await forgetJudge(attempt, judged(await attempt.record()))
    await rm(join(journal, "60-calibration-input-checked.json"))
    await rm(attempt.acceptancePath)
    const reservationPath = join(journal, "00-reserved.json")
    await rewriteBoundReservation(reservationPath, (reservation) => ({
      ...reservation,
      owner: { ...(reservation["owner"] as object), pid: UNALLOCATABLE_PID },
    }))
    const output = join(journal, "25-calibration-output.json")
    const mode = (await stat(output)).mode & 0o777
    await chmod(output, 0o600)
    await writeFile(output, "damaged\n")
    await chmod(output, mode)
    const resumed = await attempt.evaluate()
    expect(resumed, JSON.stringify(resumed)).toMatchObject({
      patch_receipt: "sealed",
      acceptance_run: "unknown",
      next_action: "inspect_attempt_result",
    })
    expect(
      (await (await openDockerAttemptReader(attempt.project)).inspect(attemptId))
        ?.calibrationInputCheck?.status,
    ).toBe("input_unverified")
    expect(await attempt.record()).toMatchObject({
      generation: 0,
      verdict: "unknown",
      evidence_state: "operational_unknown",
      reason_code: "exercise_input_unverified",
      judge: null,
    })
    for (let call = 0; call < 2; call += 1) expect(await attempt.evaluate()).toEqual(resumed)
    expect(acceptanceCreatesById(await attempt.fake.calls())).toEqual([1, 1])
  }, 180_000)

  it("restores a lost record from the journaled request without another container", async () => {
    const attempt = await ranAttempt(
      await snapshotPolicy(attemptConfig({ "src/state.js": PENDING })),
    )
    const first = await attempt.evaluate()
    const recordText = await readFile(attempt.acceptancePath, "utf8")
    const record = judged(await attempt.record())
    // A crash after both runs and before the record, with the evaluator-only copies cleaned up:
    // the judge's observation is derived again from the exercise's stored output.
    await rm(attempt.acceptancePath)
    for (const attemptId of [record.attempt_id, record.judge?.attempt_id ?? "missing"])
      await rm(join(attempt.fixture.calibrationRoot, attemptId), { recursive: true })
    expect(await readTaskWorldTask(attempt.project, attempt.taskId)).toMatchObject({
      acceptance_run: "in_progress",
      next_action: "evaluate_attempt",
    })
    expect(await attempt.evaluate()).toEqual(first)
    expect(await readFile(attempt.acceptancePath, "utf8")).toBe(recordText)
    expect(acceptanceCreatesById(await attempt.fake.calls())).toEqual([1, 1])
  }, 180_000)

  it("refuses a record whose inventory the sealed bytes do not give the base files", async () => {
    const attempt = await ranAttempt(
      await snapshotPolicy(attemptConfig({ "src/state.js": PENDING })),
    )
    const first = await attempt.evaluate()
    const seal = await attempt.seal()
    if (seal === null || first.evaluation_attempt_id === null) throw new Error("SEAL_MISSING")
    // An apply failure claims the sealed patch left no file, but this one leaves `src/state.js`.
    await rm(join(attempt.journal, first.evaluation_attempt_id), { recursive: true })
    const forged = sealTaskWorldAttemptAcceptanceV2({
      schema: "goppi.task_world_attempt_acceptance.v2",
      task_id: attempt.taskId,
      test_id: attempt.fixture.testId,
      policy_attempt_id: attempt.policy.attempt_id,
      patch_seal_digest: seal.content_digest,
      acceptance_candidate_digest: attempt.policy.acceptance_candidate_digest,
      acceptance_seal_digest: attempt.policy.acceptance_seal_digest,
      calibration_result_digest: attempt.policy.calibration_result_digest,
      generation: 0,
      attempt_id: first.evaluation_attempt_id,
      judge_try: null,
      exercise: null,
      observation_inventory_digest: null,
      judge: null,
      verdict: "unknown",
      evidence_state: "not_run",
      reason_code: "apply_no_files",
      apply_status: "apply_failed",
      acceptance_authority: "local_controls_unverified",
      merge_authority: "none",
      verdict_integrity: "candidate_code_outside_judge_container",
      producer_authenticity: "project_local_not_established",
    })
    // Its own store accepts it; only the recomputed inventory shows it cannot be this seal's.
    await writeFile(attempt.acceptancePath, `${canonicalJson(forged)}\n`)
    expect(await attempt.record()).toEqual(forged)
    expect(await readTaskWorldTask(attempt.project, attempt.taskId)).toMatchObject({
      patch_receipt: "sealed",
      acceptance_run: "unknown",
      next_action: "preserve_evidence",
    })
  }, 180_000)

  it("never judges a run or record of the sealed test under limits other than the candidate's", async () => {
    const attempt = await ranAttempt(
      await snapshotPolicy(attemptConfig({ "src/state.js": PENDING })),
    )
    // A root that overlaps the Pi attempt copy seals the patch and stops before any run.
    const sealed = await evaluateTaskWorldPiAttempt({
      project_root: attempt.project,
      task_id: attempt.taskId,
      workspace_root: attempt.attemptRoot,
      docker_executable: attempt.fake.executable,
    })
    expect(sealed).toMatchObject({ patch_receipt: "sealed", refusals: ["evaluation_root_invalid"] })
    const attemptId = sealed.evaluation_attempt_id ?? ""
    const seal = await attempt.seal()
    const { candidate, seal: testSeal } = await (
      await openTaskWorldAcceptanceStore(attempt.project, attempt.taskId, attempt.fixture.testId)
    ).inspect()
    const intent = (await (await openTaskWorldTaskStore(attempt.project, attempt.taskId)).inspect())
      ?.intent
    if (seal === null || candidate === null || testSeal === null || intent === undefined)
      throw new Error("EVALUATION_INPUTS_MISSING")
    if (candidate.schema !== "goppi.task_world_acceptance_candidate.v2")
      throw new Error("expected an isolated-judge test")
    // A same-user writer runs the sealed test's exercise at the first generation's ID with a
    // longer timeout.
    const request = publishTaskWorldIsolatedTestInput({
      workspaceRoot: attempt.fixture.calibrationRoot,
      attemptId,
      taskId: attempt.taskId,
      candidate,
      seal: testSeal,
      files: readTaskWorldSelectedBaseFiles(intent).map((file) =>
        file.path === "src/state.js" ? { ...file, bytes: Buffer.from(PENDING) } : file,
      ),
      operation: "task_world_attempt_acceptance",
      phase: "exercise",
      controlId: "attempt_patch",
      injectionPaths: [],
    })
    if (request.profile !== "node_esm_isolated_judge.v1") throw new Error("expected an exercise")
    const loose = {
      ...request,
      limits: {
        ...request.limits,
        workload_timeout_ms: request.limits.workload_timeout_ms + 1_000,
      },
    }
    const validated = validateTaskWorldDockerRequestV4(loose)
    if (!validated.ok) throw new Error(validated.code)
    const run = await runTaskWorldAcceptanceTest({
      executor: createLocalDockerExecutor({
        projectRoot: attempt.project,
        workspaceRoot: attempt.fixture.calibrationRoot,
        dockerExecutable: attempt.fake.executable,
      }),
      projectRoot: attempt.project,
      request: loose,
    })
    const concluded = run.concluded
    if (concluded === null) throw new Error("RUN_NOT_CONCLUDED")
    const { journal } = concluded
    // That journal is not this seal's exercise, so nothing is judged or recorded from it.
    expect(await attempt.evaluate()).toMatchObject({
      patch_receipt: "sealed",
      acceptance_run: "unknown",
      reason_code: "evaluation_evidence_invalid",
      refusals: ["evaluation_evidence_invalid"],
      next_action: "preserve_evidence",
    })
    expect(existsSync(attempt.acceptancePath)).toBe(false)
    // Its output would be an observation for a judge, yet a record that names it is refused by the
    // record's own store as well.
    const exercise = judgeTaskWorldExerciseRun({
      request: loose,
      requestDigest: validated.requestDigest,
      execution: run.execution,
      journal,
      output: taskWorldAcceptanceOutputFromEvidence(concluded.evidence),
      recordsProtocol: false,
    })
    expect(exercise.kind).toBe("observed")
    const record = sealTaskWorldAttemptAcceptanceV2({
      schema: "goppi.task_world_attempt_acceptance.v2",
      task_id: attempt.taskId,
      test_id: attempt.fixture.testId,
      policy_attempt_id: attempt.policy.attempt_id,
      patch_seal_digest: seal.content_digest,
      acceptance_candidate_digest: attempt.policy.acceptance_candidate_digest,
      acceptance_seal_digest: attempt.policy.acceptance_seal_digest,
      calibration_result_digest: attempt.policy.calibration_result_digest,
      generation: 0,
      attempt_id: attemptId,
      judge_try: null,
      exercise: exercise.evidence,
      observation_inventory_digest: null,
      judge: null,
      verdict: "unknown",
      evidence_state: "operational_unknown",
      reason_code: "exercise_output_unavailable",
      apply_status: "applied",
      acceptance_authority: "local_controls_unverified",
      merge_authority: "none",
      verdict_integrity: "candidate_code_outside_judge_container",
      producer_authenticity: "project_local_not_established",
    })
    await writeFile(attempt.acceptancePath, `${canonicalJson(record)}\n`, { mode: 0o600 })
    await expect(attempt.record()).rejects.toThrow(
      "TASK_WORLD_ATTEMPT_ACCEPTANCE_DOCKER_BINDING_INVALID",
    )
    expect(await readTaskWorldTask(attempt.project, attempt.taskId)).toMatchObject({
      patch_receipt: "sealed",
      acceptance_run: "unknown",
      next_action: "preserve_evidence",
    })
  }, 180_000)

  it("shows a sealing outcome left without its policy as unverifiable", async () => {
    const task = await snapshotTask()
    const taskDirectory = join(
      task.fixture.projectRoot,
      ".goppi/task-world-tasks",
      task.fixture.taskId,
    )
    await writeFile(join(taskDirectory, "50-patch-seal.json"), "{}\n", { mode: 0o600 })
    expect(await readTaskWorldTask(task.fixture.projectRoot, task.fixture.taskId)).toMatchObject({
      execution_gate: "execution_evidence_invalid",
      patch_receipt: "unknown",
      next_action: "preserve_evidence",
    })
  }, 180_000)

  it("treats a recorded attempt whose claim is gone as unverifiable", async () => {
    const attempt = await ranAttempt(
      await snapshotPolicy(attemptConfig({ "src/state.js": PENDING })),
    )
    await rm(
      join(attempt.project, ".goppi/task-world-tasks", attempt.taskId, "40-execution-claim.json"),
    )
    expect(await readTaskWorldTask(attempt.project, attempt.taskId)).toMatchObject({
      execution_gate: "attempt_recorded",
      patch_receipt: "unknown",
      acceptance_run: "unknown",
      next_action: "preserve_evidence",
    })
    expect(await attempt.evaluate()).toMatchObject({
      patch_receipt: "unknown",
      refusals: ["evaluation_evidence_invalid"],
      next_action: "preserve_evidence",
    })
    expect(existsSync(attempt.sealPath)).toBe(false)
  }, 180_000)
})

async function rewriteBoundReservation(
  path: string,
  change: (reservation: Record<string, unknown>) => Record<string, unknown>,
): Promise<void> {
  const previousReservationText = await readFile(path, "utf8")
  const stored = JSON.parse(previousReservationText) as Record<string, unknown>
  const schema = stored["schema"]
  if (
    schema !== "goppi.docker_attempt_reservation_bound.v1" &&
    schema !== "goppi.docker_attempt_reservation_bound.v2"
  )
    throw new Error("expected bound Docker reservation")
  const payload = {
    schema,
    reservation: change(stored["reservation"] as Record<string, unknown>),
    daemon_binding: stored["daemon_binding"],
    ...(schema === "goppi.docker_attempt_reservation_bound.v2"
      ? { journal_profile: stored["journal_profile"] }
      : {}),
  }
  const envelopeDigest = calculateLengthPrefixedSha256([
    schema === "goppi.docker_attempt_reservation_bound.v2"
      ? "goppi:docker-attempt-reservation-bound:v2"
      : "goppi:docker-attempt-reservation-bound:v1",
    canonicalJson(payload),
  ])
  await writeFile(
    path,
    `${canonicalJson({
      ...payload,
      content_digest: envelopeDigest,
    })}\n`,
  )
  if (schema === "goppi.docker_attempt_reservation_bound.v2") {
    const observationPath = join(path, "..", "22-run-observed.json")
    const observation = JSON.parse(await readFile(observationPath, "utf8")) as Record<
      string,
      unknown
    >
    const observationPayload: Record<string, unknown> = {
      ...observation,
      reservation_envelope_digest: envelopeDigest,
    }
    delete observationPayload["content_digest"]
    await writeFile(
      observationPath,
      `${canonicalJson({
        ...observationPayload,
        content_digest: calculateLengthPrefixedSha256([
          "goppi:docker-run-observed:v1",
          canonicalJson(observationPayload),
        ]),
      })}\n`,
    )
  }
  await rebindDockerOwnerScopeFixture(dirname(path), previousReservationText)
}

/** The stored record as the isolated-judge record every new evaluation writes. */
function judged(record: TaskWorldAttemptAcceptance | null): TaskWorldAttemptAcceptanceV2 {
  if (record?.schema !== "goppi.task_world_attempt_acceptance.v2")
    throw new Error("expected an isolated-judge acceptance record")
  return record
}

/** Rewrites a journal's start record (`22`) with another state the executor can write. */
async function rewriteRunObserved(
  journal: string,
  change: Readonly<{ state: string; basis: string }>,
): Promise<void> {
  const path = join(journal, "22-run-observed.json")
  const stored = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>
  const payload: Record<string, unknown> = { ...stored, ...change }
  delete payload["content_digest"]
  const mode = (await stat(path)).mode & 0o777
  await chmod(path, 0o600)
  await writeFile(
    path,
    `${canonicalJson({
      ...payload,
      content_digest: calculateLengthPrefixedSha256([
        "goppi:docker-run-observed:v1",
        canonicalJson(payload),
      ]),
    })}\n`,
  )
  await chmod(path, mode)
}

/** Removes the judge's journal and copy, as before any judge was reserved for the exercise. */
async function forgetJudge(
  attempt: Readonly<{ project: string; fixture: Readonly<{ calibrationRoot: string }> }>,
  record: TaskWorldAttemptAcceptanceV2,
): Promise<void> {
  const judgeId = record.judge?.attempt_id
  if (judgeId === undefined) throw new Error("expected a judge run")
  await rm(join(attempt.project, ".goppi/docker-attempts", judgeId), { recursive: true })
  await rm(join(attempt.fixture.calibrationRoot, judgeId), { recursive: true })
}
