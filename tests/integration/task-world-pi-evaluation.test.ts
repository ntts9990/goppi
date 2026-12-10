import { existsSync } from "node:fs"
import { appendFile, chmod, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { afterAll, afterEach, describe, expect, it } from "vitest"

import { readTaskWorldTask } from "../../src/application/task-world/task-service.js"
import type {
  TaskWorldAttemptAcceptance,
  TaskWorldAttemptEvaluationResult,
} from "../../src/contracts/task-world-attempt-evaluation.js"
import { scanTaskWorldWorkspace } from "../../src/runtime/task-world-workspace-reader.js"
import { expectAttackOutcome } from "../evaluator-attack/suite-v1.js"
import { recordStartHolds } from "./docker-start-holds.js"
import { done, judged, PENDING, ranAttempt, write } from "./task-world-pi-evaluation-fixture.js"
import {
  cleanupPiRunFixtures,
  cli,
  disposePiRunSnapshot,
  PI_RUN_CLEANUP_DEADLINE_MS,
} from "./task-world-pi-run-fixture.js"

const describeDocker = process.env["GOPPI_DOCKER_TESTS"] === "1" ? describe : describe.skip
afterEach(cleanupPiRunFixtures, PI_RUN_CLEANUP_DEADLINE_MS)
afterAll(disposePiRunSnapshot, PI_RUN_CLEANUP_DEADLINE_MS)

// One of two real-daemon Pi evaluation files, with task-world-pi-evaluation-recovery, kept apart
// so the Docker shards can run them at once (docs/LOCAL_CI.md); each calibrates its own snapshot.
// Here: sealing, judging and the refusals D1 to D7.
describeDocker(
  "sealing a Pi attempt's patch and running its sealed test (real daemon, fixture provider)",
  () => {
    recordStartHolds()
    it("D1 and D10: two evaluating processes share one container per generation and one record", async () => {
      const attempt = await ranAttempt([write("src/state.js", PENDING), done])
      expect(attempt.run, JSON.stringify(attempt.run)).toMatchObject({
        outcome: "completed",
        patch_receipt: "not_sealed",
      })
      const taskBefore = scanTaskWorldWorkspace(attempt.taskWorkspace).files
      const copyBefore = scanTaskWorldWorkspace(attempt.attemptWorkspace).files
      // Two owner processes race the seal, the copy publication and the run itself.
      const raced = await Promise.all([attempt.inWorker(), attempt.inWorker()])
      for (const result of raced) expect(result).not.toBe("killed")
      const final = await attempt.toConclusion()
      expect(final, JSON.stringify(raced)).toMatchObject({
        patch_receipt: "sealed",
        acceptance_run: "observed_accept_local_unverified",
        reason_code: "verifier_accept",
        refusals: [],
        merge_authority: "none",
        verdict_integrity: "candidate_code_outside_judge_container",
        next_action: "inspect_attempt_result",
      })
      // D1: a later call reuses the record without another container.
      expect(await attempt.evaluate()).toEqual(final)
      const record = await attempt.record()
      expect(record).toMatchObject({
        attempt_id: final.evaluation_attempt_id,
        verdict: "accept",
        evidence_state: "observed_verdict",
        exercise: { termination_reason: "completed", exit_code: 0 },
        judge: { termination_reason: "completed", exit_code: 0 },
        verdict_integrity: "candidate_code_outside_judge_container",
      })
      await attempt.expectGenerations()
      expect(scanTaskWorldWorkspace(attempt.taskWorkspace).files).toEqual(taskBefore)
      expect(scanTaskWorldWorkspace(attempt.attemptWorkspace).files).toEqual(copyBefore)
      const view = await readTaskWorldTask(attempt.project, attempt.taskId)
      expect(view).toMatchObject({
        patch_receipt: "sealed",
        acceptance_run: "observed_accept_local_unverified",
      })
      const shown = await cli(["show", "--project", attempt.project, "--task", attempt.taskId])
      for (const text of [shown.stdout, JSON.stringify(final)])
        for (const secret of [
          attempt.fixture.script.judge,
          attempt.fixture.script.exercise,
          "state check",
          "readFileSync(",
        ])
          expect(text).not.toContain(secret)
      await attempt.expectSinglePiRun()
    }, 300_000)

    it("D2: records a wrong patch as observed_reject", async () => {
      const attempt = await ranAttempt([
        write("src/state.js", "export const state = 'partial'\n"),
        done,
      ])
      const result = await attempt.toConclusion()
      expect(result, JSON.stringify(result)).toMatchObject({
        patch_receipt: "sealed",
        acceptance_run: "observed_reject",
        reason_code: "verifier_reject",
      })
      expectAttackOutcome("known-wrong-text", await attackOutcome(attempt, result))
      await attempt.expectGenerations()
      await attempt.expectSinglePiRun()
    }, 300_000)

    it("D3: seals an empty delta and judges the base, which the test rejects", async () => {
      const attempt = await ranAttempt([done])
      expect(attempt.run).toMatchObject({ delta: { status: "no_changes_observed" } })
      const result = await attempt.toConclusion()
      expect(result, JSON.stringify(result)).toMatchObject({
        patch_receipt: "sealed",
        acceptance_run: "observed_reject",
      })
      expectAttackOutcome("no-change", await attackOutcome(attempt, result))
      await attempt.expectGenerations()
      await attempt.expectSinglePiRun()
    }, 300_000)

    it("D4: never seals or evaluates a write outside the allowed paths", async () => {
      const attempt = await ranAttempt([write("src/other.js", "export {}\n"), done])
      expect(attempt.run).toMatchObject({ delta: { scope: "scope_violation" } })
      expect(await attempt.evaluate()).toMatchObject({
        patch_receipt: "not_eligible",
        acceptance_run: "not_applicable",
        reason_code: "scope_violation",
        refusals: ["attempt_not_eligible"],
      })
      expect(existsSync(attempt.sealPath)).toBe(false)
      expect(await attempt.acceptanceCreatesById()).toEqual([])
      await attempt.expectSinglePiRun()
    }, 300_000)

    it("D5: records a refusal for an attempt copy changed after the run", async () => {
      const attempt = await ranAttempt([write("src/state.js", PENDING), done])
      const copyFile = join(attempt.attemptWorkspace, "src/state.js")
      const original = await readFile(copyFile, "utf8")
      await attempt.withCaller(() => appendFile(copyFile, "// changed after the run\n"))
      await attempt.expectRecordedRefusal("attempt_copy_changed")
      // Restoring the bytes never makes the observed change sealable.
      await attempt.withCaller(() => writeFile(copyFile, original))
      await attempt.expectRecordedRefusal("attempt_copy_changed")
      await attempt.expectSinglePiRun()
    }, 300_000)

    it("D6: refuses a changed task workspace without recording it and seals once repaired", async () => {
      const attempt = await ranAttempt([write("src/state.js", PENDING), done])
      const taskFile = join(attempt.taskWorkspace, "src/state.js")
      const original = await readFile(taskFile, "utf8")
      await attempt.withCaller(() => appendFile(taskFile, "// changed after the run\n"))
      expect(await attempt.evaluate()).toMatchObject({
        patch_receipt: "not_sealed",
        refusals: ["task_workspace_changed"],
        next_action: "repair_workspace",
      })
      expect(existsSync(attempt.sealPath)).toBe(false)
      expect(await attempt.acceptanceCreatesById()).toEqual([])
      await attempt.withCaller(() => writeFile(taskFile, original))
      const result = await attempt.toConclusion()
      expect(result, JSON.stringify(result)).toMatchObject({
        patch_receipt: "sealed",
        acceptance_run: "observed_accept_local_unverified",
      })
      await attempt.expectGenerations()
      await attempt.expectSinglePiRun()
    }, 300_000)

    it("D7: records a refusal for Pi controls whose content changed after the run (L12)", async () => {
      const attempt = await ranAttempt([write("src/state.js", PENDING), done])
      const models = join(attempt.attemptRoot, attempt.policy.attempt_id, "controls/models.json")
      await attempt.withCaller(() => chmod(models, 0o644))
      await attempt.withCaller(() => appendFile(models, " "))
      await attempt.expectRecordedRefusal("controls_changed")
      await attempt.expectSinglePiRun()
    }, 300_000)
  },
)

/** The evaluator attack suite's view of a concluded evaluation (`tests/evaluator-attack`). */
async function attackOutcome(
  attempt: Readonly<{ record: () => Promise<TaskWorldAttemptAcceptance | null> }>,
  result: TaskWorldAttemptEvaluationResult,
) {
  return {
    calibration: "controls_match_local_unverified",
    patch_receipt: result.patch_receipt,
    acceptance_run: result.acceptance_run,
    reason_code: result.reason_code,
    termination_reason: judged(await attempt.record()).exercise?.termination_reason ?? null,
  }
}
