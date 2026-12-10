import type { ChildProcess } from "node:child_process"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { expect } from "vitest"

import { taskWorldAcceptanceRunUnobserved } from "../../src/application/task-world/acceptance-run.js"
import {
  TASK_WORLD_ACCEPTANCE_GENERATIONS,
  TASK_WORLD_JUDGE_TRIES,
  type TaskWorldAttemptAcceptance,
  type TaskWorldAttemptAcceptanceV2,
  type TaskWorldAttemptEvaluationResult,
  taskWorldIsolatedAcceptanceId,
  taskWorldIsolatedJudgeAttemptId,
} from "../../src/contracts/task-world-attempt-evaluation.js"
import { openDockerAttemptReader } from "../../src/runtime/docker-store.js"
import { openTaskWorldCalibrationStore } from "../../src/runtime/task-world-calibration-store.js"
import type { TaskWorldPiFixtureStep } from "../../src/runtime/task-world-pi-gateway-source.js"
import {
  docker,
  evaluateToConclusion,
  grantFor,
  readyPolicy,
  snapshotPolicy,
  trackPiEvaluationAttempts,
  trackPiRunAttempt,
} from "./task-world-pi-run-fixture.js"
import type { TaskWorldTaskFixtureMode } from "./task-world-task-fixture.js"

// Shared by the real-daemon Pi evaluation tests; each test file gets its own module instance.
export const PENDING = "export const state = 'pending'\n"

export const write = (path: string, content: string): TaskWorldPiFixtureStep => ({
  kind: "tool_call",
  tool: "write",
  arguments: { path, content },
})

export const done: TaskWorldPiFixtureStep = { kind: "final", text: "done" }

/** The stored record as the isolated-judge record every new evaluation writes. */
export function judged(record: TaskWorldAttemptAcceptance | null): TaskWorldAttemptAcceptanceV2 {
  if (record?.schema !== "goppi.task_world_attempt_acceptance.v2")
    throw new Error("expected an isolated-judge acceptance record")
  return record
}

/**
 * Prepares a calibrated task and policy, then runs its one fixture attempt in this process. The
 * default task is this file's calibrated snapshot; a `mode` task is calibrated afresh.
 */
export async function ranAttempt(
  steps: readonly TaskWorldPiFixtureStep[],
  mode?: TaskWorldTaskFixtureMode,
) {
  const ready = mode === undefined ? await snapshotPolicy() : await readyPolicy({ mode })
  const run = await ready.run(grantFor(ready.policy), steps)
  return { ...evaluation(ready), run }
}

export function evaluation(ready: Awaited<ReturnType<typeof readyPolicy>>) {
  const project = ready.fixture.projectRoot
  trackPiEvaluationAttempts(ready.policy, project)
  const taskId = ready.fixture.taskId
  const evaluationRequest = {
    project_root: project,
    task_id: taskId,
    workspace_root: ready.fixture.calibrationRoot,
    docker_executable: ready.wrapper,
  }
  const evaluate = async (): Promise<TaskWorldAttemptEvaluationResult> => {
    const result = await ready.evaluate(evaluationRequest)
    if (result.evaluation_attempt_id !== null)
      trackPiRunAttempt(result.evaluation_attempt_id, project)
    return result
  }
  /** Containers created per `acc-` attempt label, in first-creation order. */
  const acceptanceCreatesByLabel = async () => {
    const counts = new Map<string, number>()
    for (const argv of await ready.calls()) {
      if (argv[0] !== "create") continue
      const label = argv.find((argument) => argument.startsWith("dev.goppi.attempt=acc-"))
      if (label !== undefined) counts.set(label, (counts.get(label) ?? 0) + 1)
    }
    return counts
  }
  const acceptanceCreatesById = async () => [...(await acceptanceCreatesByLabel()).values()]
  const record = async () =>
    (await openTaskWorldCalibrationStore(project, taskId, ready.fixture.testId))
      .readAttemptAcceptance()
      .then((read) => read?.acceptance ?? null)
  return {
    ...ready,
    project,
    taskId,
    evaluate,
    acceptanceCreatesById,
    taskWorkspace: join(ready.fixture.workspaceRoot, taskId),
    attemptWorkspace: join(ready.attemptRoot, ready.policy.attempt_id, "workspace"),
    sealPath: join(project, ".goppi/task-world-tasks", taskId, "50-patch-seal.json"),
    record,
    toConclusion: () => evaluateToConclusion(evaluate),
    /**
     * The recorded generation's exercise is the one concluded exercise (unobserved only when all
     * three starts were), every earlier generation's start was not observed and no later one was
     * journaled; on it, the recorded judge try is the one concluded judge, every earlier try's start
     * was not observed and no later try was journaled; and each run created at most one container.
     */
    expectGenerations: async () => {
      const recorded = judged(await record())
      const ids = Array.from({ length: TASK_WORLD_ACCEPTANCE_GENERATIONS }, (_unused, generation) =>
        taskWorldIsolatedAcceptanceId({
          policy_attempt_id: ready.policy.attempt_id,
          test_id: ready.policy.test_id,
          generation,
        }),
      )
      expect(recorded.attempt_id).toBe(ids[recorded.generation])
      const exhausted = recorded.reason_code === "evaluation_attempts_exhausted"
      const reader = await openDockerAttemptReader(project)
      const startCalls = (await ready.calls()).filter((argv) => argv[0] === "start")
      const labels: string[] = []
      // Each run in order: journaled up to the recorded one, whose start alone was observed.
      const expectRuns = async (
        runIds: readonly string[],
        recordedIndex: number,
        unobservedLast: boolean,
      ) => {
        for (const [index, attemptId] of runIds.entries()) {
          const journal = await reader.inspect(attemptId)
          if (index > recordedIndex) {
            expect(journal, attemptId).toBeNull()
            continue
          }
          if (journal === null) throw new Error(`RUN_${attemptId}_NOT_JOURNALED`)
          labels.push(`dev.goppi.attempt=${attemptId}`)
          expect(journal.journalProfile, attemptId).toBe("task_world_attempt_run_observation.v2")
          expect(journal.runObserved, attemptId).toMatchObject({
            attempt_id: attemptId,
            request_digest: journal.reservation.request_digest,
            reservation_envelope_digest: journal.reservationEnvelopeDigest,
            container_id: journal.container?.container_id ?? null,
            image_id: journal.container?.image_id ?? null,
          })
          if (index < recordedIndex || unobservedLast)
            expect(journal.runObserved?.state, attemptId).toBe("closed_without_start")
          else expect(journal.runObserved?.state, attemptId).toBe("started")
          if (journal.container !== null) {
            const starts = startCalls.filter(
              (argv) => argv.at(-1) === journal.container?.container_id,
            )
            expect(starts.length, attemptId).toBeLessThanOrEqual(1)
            if (journal.runObserved?.state === "started") expect(starts, attemptId).toHaveLength(1)
          }
          expect(journal.receipt, attemptId).not.toBeNull()
          expect(journal.cleanup, attemptId).toBe("removed")
          expect(
            await taskWorldAcceptanceRunUnobserved(journal, () =>
              reader.readCalibrationOutput(attemptId),
            ),
            attemptId,
          ).toBe(index < recordedIndex || unobservedLast)
        }
      }
      await expectRuns(ids, recorded.generation, exhausted && recorded.judge === null)
      const judgeIds = Array.from({ length: TASK_WORLD_JUDGE_TRIES }, (_unused, judgeTry) =>
        taskWorldIsolatedJudgeAttemptId(recorded.attempt_id, judgeTry),
      )
      await expectRuns(judgeIds, recorded.judge_try ?? -1, exhausted && recorded.judge !== null)
      for (const [label, count] of await acceptanceCreatesByLabel()) {
        expect(labels).toContain(label)
        expect(count, label).toBeLessThanOrEqual(1)
      }
    },
    expectRecordedRefusal: async (reason: string) => {
      expect(await evaluate()).toMatchObject({
        patch_receipt: "not_eligible",
        acceptance_run: "not_applicable",
        reason_code: reason,
        refusals: [reason],
        next_action: "preserve_evidence",
      })
      expect(
        JSON.parse(
          await readFile(
            join(project, ".goppi/task-world-tasks", taskId, "50-patch-seal.json"),
            "utf8",
          ),
        ),
      ).toMatchObject({
        schema: "goppi.task_world_patch_refusal.v1",
        reason,
      })
      expect(await acceptanceCreatesById()).toEqual([])
    },
    /** Evaluates in a forked owner process: its result, or `killed` when it died first. */
    inWorker: async (): Promise<TaskWorldAttemptEvaluationResult | "killed"> => {
      const requestPath = join(ready.fixture.root, `evaluation-${process.hrtime.bigint()}.json`)
      await ready.withCaller(() =>
        writeFile(requestPath, JSON.stringify(evaluationRequest), { mode: 0o600 }),
      )
      const worker = ready.startWorker(
        new URL("./task-world-pi-evaluation-worker.ts", import.meta.url),
        [requestPath],
        { execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "ignore", "ipc"] },
      )
      const outcome: { result: TaskWorldAttemptEvaluationResult | "killed" } = { result: "killed" }
      worker.on("message", (message: unknown) => {
        if (typeof message !== "object" || message === null || !("type" in message)) return
        if (message.type === "ready") worker.send({ type: "start" })
        if (message.type === "result" && "result" in message)
          outcome.result = message.result as TaskWorldAttemptEvaluationResult
      })
      await exited(worker)
      const result = outcome.result
      if (result !== "killed" && result.evaluation_attempt_id !== null)
        trackPiRunAttempt(result.evaluation_attempt_id, project)
      return result
    },
    /** One probe and one Pi candidate start, and no container or volume left for this project. */
    expectSinglePiRun: async () => {
      expect(await ready.counts()).toEqual({ probe: 1, candidateCreate: 1, candidateStart: 1 })
      const scope = `label=dev.goppi.project-scope=${(await openDockerAttemptReader(project)).projectScopeId}`
      expect(await docker(["ps", "-aq", "--filter", scope])).toBe("")
      expect(await docker(["volume", "ls", "-q", "--filter", scope])).toBe("")
    },
  }
}

export async function exited(worker: ChildProcess): Promise<void> {
  await new Promise<void>((resolveExit) => {
    if (worker.exitCode !== null || worker.signalCode !== null) resolveExit()
    else worker.once("exit", () => resolveExit())
  })
}
