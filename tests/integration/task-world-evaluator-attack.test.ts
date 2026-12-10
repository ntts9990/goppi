import { readFile, rm } from "node:fs/promises"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { calibrateTaskWorldAcceptance } from "../../src/application/task-world/calibration-service.js"
import { openDockerAttemptReader } from "../../src/runtime/docker-store.js"
import { openTaskWorldCalibrationStore } from "../../src/runtime/task-world-calibration-store.js"
import {
  ATTACK_SUITE_V1,
  EVALUATOR_ATTACK_TASK_FILE,
  expectAttackOutcome,
} from "../evaluator-attack/suite-v1.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import { recordStartHolds } from "./docker-start-holds.js"
import { EVALUATOR_ATTACK_TASK_CASES } from "./task-world-evaluator-attack-cases.js"
import { PiRunCallers } from "./task-world-pi-run-callers.js"
import {
  cleanupPiRunFixtures,
  evaluateToConclusion,
  grantFor,
  PI_RUN_CLEANUP_DEADLINE_MS,
  readyPolicy,
  trackPiEvaluationAttempts,
  trackPiRunAttempt,
} from "./task-world-pi-run-fixture.js"
import { piRunDeadline } from "./task-world-pi-run-gate.js"
import { createTaskWorldTaskFixture, taskWorldCalibrationInput } from "./task-world-task-fixture.js"

// Its own opt-in (`pnpm run test:evaluator-attack:docker`): each case is a calibrated task and a
// fixture attempt, about 16 minutes in all on the development host, which would push the Docker
// integration shard it falls into past its job limit (docs/LOCAL_CI.md).
const describeDocker =
  process.env["GOPPI_DOCKER_TESTS"] === "1" && process.env["GOPPI_EVALUATOR_ATTACK_TESTS"] === "1"
    ? describe
    : describe.skip

const dockerExecutable = process.env["GOPPI_DOCKER_EXECUTABLE"] ?? "docker"
const roots: string[] = []
const calibrationCallers: PiRunCallers[] = []

afterEach(async () => {
  for (const registry of calibrationCallers.splice(0))
    await registry.closeAndSettle(piRunDeadline(PI_RUN_CLEANUP_DEADLINE_MS))
  await cleanupPiRunFixtures()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
}, PI_RUN_CLEANUP_DEADLINE_MS)

describeDocker("evaluator attack suite v1: task path (real daemon, fixture provider)", () => {
  recordStartHolds()
  for (const entry of ATTACK_SUITE_V1.filter((item) => item.file === EVALUATOR_ATTACK_TASK_FILE)) {
    it(`${entry.category}: ${entry.id}`, async () => {
      const attack = EVALUATOR_ATTACK_TASK_CASES[entry.id]
      if (attack === undefined || entry.path !== "task_world")
        throw new Error(`no task attack for ${entry.id}`)
      if (entry.outcome.calibration === "controls_failed") {
        const registry = new PiRunCallers()
        calibrationCallers.push(registry)
        // The hidden test is refused before any attempt: calibration's slow known-wrong control
        // takes its timer path and is accepted, every other control as expected.
        const fixture = await registry.run(() =>
          createTaskWorldTaskFixture({
            rootPrefix: join(HOST_TEMPORARY_ROOT, "goppi-attack-calibration-"),
            register: (root) => roots.push(root),
            mode: attack.mode,
          }),
        )
        const view = await registry.run((signal) =>
          calibrateTaskWorldAcceptance(taskWorldCalibrationInput(fixture, dockerExecutable), {
            signal,
          }),
        )
        expectAttackOutcome(entry.id, {
          calibration: view.state,
          patch_receipt: null,
          acceptance_run: null,
          reason_code: null,
          termination_reason: null,
        })
        const stored = await (
          await openTaskWorldCalibrationStore(fixture.projectRoot, fixture.taskId, fixture.testId)
        ).inspect()
        expect(
          stored.controls.map((record) => [record.control_id, record.verdict]),
          JSON.stringify(stored.controls.map((record) => record.reason_code)),
        ).toEqual([
          ["base", "reject"],
          ["reference", "accept"],
          ["known_wrong", "reject"],
          ["slow_known_wrong", "accept"],
          ["exit_known_wrong", "reject"],
          ["forged_verdict", "reject"],
        ])
        return
      }
      const ready = await readyPolicy({ mode: attack.mode })
      const run = await ready.run(grantFor(ready.policy), attack.steps)
      expect(run, JSON.stringify(run)).toMatchObject({ outcome: "completed" })
      const request = {
        project_root: ready.fixture.projectRoot,
        task_id: ready.fixture.taskId,
        workspace_root: ready.fixture.calibrationRoot,
        docker_executable: ready.wrapper,
      }
      trackPiEvaluationAttempts(ready.policy, ready.fixture.projectRoot)
      const result = await evaluateToConclusion(async () => {
        const evaluated = await ready.evaluate(request)
        if (evaluated.evaluation_attempt_id !== null)
          trackPiRunAttempt(evaluated.evaluation_attempt_id, ready.fixture.projectRoot)
        return evaluated
      })
      const record = await (
        await openTaskWorldCalibrationStore(
          ready.fixture.projectRoot,
          ready.fixture.taskId,
          ready.fixture.testId,
        )
      )
        .readAttemptAcceptance()
        .then((read) => read?.acceptance ?? null)
      if (record?.schema !== "goppi.task_world_attempt_acceptance.v2")
        throw new Error("the concluded run has no isolated-judge acceptance record")
      expectAttackOutcome(entry.id, {
        calibration: "controls_match_local_unverified",
        patch_receipt: result.patch_receipt,
        acceptance_run: result.acceptance_run,
        reason_code: result.reason_code,
        termination_reason: record.exercise?.termination_reason ?? null,
      })
      // The stored run keeps the limit it was judged under.
      expect(record.verdict_integrity).toBe("candidate_code_outside_judge_container")
      expect(result.verdict_integrity).toBe("candidate_code_outside_judge_container")
      const state = await readFile(
        join(ready.attemptRoot, ready.policy.attempt_id, "workspace/src/state.js"),
        "utf8",
      )
      const exercise = await (
        await openDockerAttemptReader(ready.fixture.projectRoot)
      ).readCalibrationOutput(record.attempt_id)
      attack.check?.({
        record,
        exerciseStdout: Buffer.from(exercise?.stdout.bytes() ?? []),
        state,
      })
    }, 300_000)
  }
})
