import { existsSync } from "node:fs"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { afterAll, afterEach, describe, expect, it } from "vitest"

import { readTaskWorldTask } from "../../src/application/task-world/task-service.js"
import { openDockerAttemptReader } from "../../src/runtime/docker-store.js"
import type { TaskWorldPiFixtureStep } from "../../src/runtime/task-world-pi-gateway-source.js"
import { recordStartHolds } from "./docker-start-holds.js"
import {
  done,
  evaluation,
  exited,
  judged,
  PENDING,
  ranAttempt,
  write,
} from "./task-world-pi-evaluation-fixture.js"
import {
  cleanupPiRunFixtures,
  cli,
  disposePiRunSnapshot,
  docker,
  grantFor,
  PI_RUN_CLEANUP_DEADLINE_MS,
  snapshotPolicy,
  waitFor,
  waitForMessage,
} from "./task-world-pi-run-fixture.js"

const describeDocker = process.env["GOPPI_DOCKER_TESTS"] === "1" ? describe : describe.skip
afterEach(cleanupPiRunFixtures, PI_RUN_CLEANUP_DEADLINE_MS)
afterAll(disposePiRunSnapshot, PI_RUN_CLEANUP_DEADLINE_MS)

// One of two real-daemon Pi evaluation files, with task-world-pi-evaluation, kept apart so the
// Docker shards can run them at once (docs/LOCAL_CI.md); each calibrates its own snapshot.
// Here: judging from observations and recovery, D8 to D13.
describeDocker(
  "sealing a Pi attempt's patch and running its sealed test (real daemon, fixture provider)",
  () => {
    recordStartHolds()

    it("D8: a deletion that breaks the exercise is judged from its observation, never an accept", async () => {
      const attempt = await ranAttempt([write("src/new.js", ADDED), bash("rm src/state.js"), done])
      expect(attempt.run, JSON.stringify(attempt.run)).toMatchObject({
        delta: { scope: "within_allowed_paths", changed_paths: ["src/new.js", "src/state.js"] },
      })
      const result = await attempt.toConclusion()
      // The exercise's failed read is its observation; the judge rejects an exercise that failed.
      expect(result, JSON.stringify(result)).toMatchObject({
        patch_receipt: "sealed",
        acceptance_run: "observed_reject",
        reason_code: "verifier_reject",
      })
      const record = judged(await attempt.record())
      expect(record).toMatchObject({
        verdict: "reject",
        exercise: { termination_reason: "completed", exit_code: 1 },
        apply_status: "applied",
      })
      // The exercise's error output reaches only the judge's evaluator-only copy.
      expect(
        await readFile(
          join(attempt.fixture.calibrationRoot, record.judge?.attempt_id ?? "", "workspace/stderr"),
          "utf8",
        ),
      ).toContain("ENOENT")
      const shown = await cli(["show", "--project", attempt.project, "--task", attempt.taskId])
      for (const text of [shown.stdout, JSON.stringify(result)])
        for (const secret of [
          "ENOENT",
          "/goppi/acceptance",
          attempt.fixture.script.judge,
          attempt.fixture.script.exercise,
        ])
          expect(text).not.toContain(secret)
      await attempt.expectGenerations()
      await attempt.expectSinglePiRun()
    }, 300_000)

    it("D9: tests an allowed new file in the evaluation copy and accepts the patch", async () => {
      const attempt = await ranAttempt([
        write("src/state.js", PENDING),
        write("src/new.js", ADDED),
        done,
      ])
      const result = await attempt.toConclusion()
      expect(result, JSON.stringify(result)).toMatchObject({
        acceptance_run: "observed_accept_local_unverified",
      })
      expect(
        await readFile(
          join(
            attempt.fixture.calibrationRoot,
            result.evaluation_attempt_id ?? "",
            "workspace/src/new.js",
          ),
          "utf8",
        ),
      ).toBe(ADDED)
      await attempt.expectGenerations()
      await attempt.expectSinglePiRun()
    }, 300_000)

    it("D11: never seals or evaluates a partial run, before or after its recovery", async () => {
      const ready = await snapshotPolicy({ workloadTimeoutMs: 180_000 })
      const requestPath = join(ready.fixture.root, "run-request.json")
      await ready.withCaller(() =>
        writeFile(
          requestPath,
          JSON.stringify(ready.request(grantFor(ready.policy), [bash("sleep 120"), done])),
          { mode: 0o600 },
        ),
      )
      const worker = ready.startWorker(
        new URL("../task-world/execution-run-worker.ts", import.meta.url),
        [requestPath],
        { execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "ignore", "ipc"] },
      )
      await waitForMessage(worker, "ready")
      worker.send({ type: "start" })
      await waitFor(
        async () =>
          (await docker([
            "ps",
            "-q",
            "--filter",
            `label=dev.goppi.attempt=${ready.policy.attempt_id}`,
            "--filter",
            "label=dev.goppi.role=candidate",
            "--filter",
            "status=running",
          ])) !== "",
      )
      worker.kill("SIGKILL")
      await exited(worker)
      const attempt = evaluation(ready)
      expect(await attempt.evaluate()).toMatchObject({
        execution_gate: "attempt_recovery_needed",
        patch_receipt: "not_applicable",
        refusals: ["attempt_not_recorded"],
      })
      const recovered = await cli([
        "recover",
        "--project",
        attempt.project,
        "--task",
        attempt.taskId,
        "--docker",
        ready.wrapper,
      ])
      expect(recovered.code, recovered.stderr).toBe(0)
      expect(JSON.parse(recovered.stdout)).toMatchObject({
        outcome: "outcome_unknown_after_start",
        patch_receipt: "not_eligible",
        acceptance_run: "not_applicable",
      })
      expect(await attempt.evaluate()).toMatchObject({
        patch_receipt: "not_eligible",
        reason_code: "attempt_not_completed",
        refusals: ["attempt_not_eligible"],
      })
      expect(existsSync(attempt.sealPath)).toBe(false)
      expect(await attempt.acceptanceCreatesById()).toEqual([])
      await attempt.expectSinglePiRun()
    }, 300_000)

    it("D12: an evaluation killed during its cleanup is recovered and reused by the next call", async () => {
      const attempt = await ranAttempt([write("src/state.js", PENDING), done])
      await attempt.killOnContainerRemove()
      expect(await attempt.inWorker()).toBe("killed")
      expect(await readTaskWorldTask(attempt.project, attempt.taskId)).toMatchObject({
        patch_receipt: "sealed",
        next_action: "evaluate_attempt",
      })
      const result = await attempt.toConclusion()
      expect(result, JSON.stringify(result)).toMatchObject({
        patch_receipt: "sealed",
        acceptance_run: "observed_accept_local_unverified",
      })
      const journal = await (await openDockerAttemptReader(attempt.project)).inspect(
        result.evaluation_attempt_id ?? "",
      )
      expect(journal?.cleanup).toBe("removed")
      await attempt.expectGenerations()
      await attempt.expectSinglePiRun()
    }, 300_000)

    it("D12b: an evaluator killed while its test runs leaves a final unknown, never a rerun", async () => {
      const attempt = await ranAttempt([write("src/state.js", PENDING), done])
      await attempt.killOnAttachedStart()
      expect(await attempt.inWorker()).toBe("killed")
      const result = await attempt.toConclusion()
      expect(result, JSON.stringify(result)).toMatchObject({
        patch_receipt: "sealed",
        acceptance_run: "unknown",
        next_action: "inspect_attempt_result",
      })
      // The exercise's outcome is unknown, so it established no observation and no judge ran.
      const record = await attempt.record()
      expect(record).toMatchObject({
        verdict: "unknown",
        exercise: { termination_reason: "outcome_unknown_after_start", input_check_digest: null },
        judge: null,
      })
      expect(await attempt.evaluate()).toEqual(result)
      await attempt.expectGenerations()
      await attempt.expectSinglePiRun()
    }, 300_000)

    it("D13: judges a patch whose code writes 0xFF bytes within the output cap", async () => {
      // The exercise imports the patched module, which prints 400 KiB of 0xFF before the
      // observation, within the 1 MiB output cap. The run is stored as those bytes and the judge
      // reads them as an observation it cannot parse, instead of the run staying in progress while
      // this process, its owner, is alive.
      const attempt = await ranAttempt(
        [
          write("src/state.js", `process.stdout.write(Buffer.alloc(400 * 1024, 0xff))\n${PENDING}`),
          done,
        ],
        "imports_state",
      )
      const result = await attempt.toConclusion()
      expect(result, JSON.stringify(result)).toMatchObject({
        patch_receipt: "sealed",
        acceptance_run: "observed_reject",
        reason_code: "verifier_reject",
        next_action: "inspect_attempt_result",
      })
      const record = judged(await attempt.record())
      expect(record).toMatchObject({
        verdict: "reject",
        evidence_state: "observed_verdict",
        exercise: { termination_reason: "completed", exit_code: 0 },
      })
      // The exercise's bytes are kept as bytes, which its receipt hashes; only the judge's output
      // is text.
      expect(record.judge?.stdout_text).not.toBeNull()
      const reader = await openDockerAttemptReader(attempt.project)
      const output = await reader.readCalibrationOutput(record.attempt_id)
      if (output === null) throw new Error("the completed run's receipt vouches for it")
      expect(Buffer.from(output.stdout.bytes()).includes(Buffer.alloc(400 * 1024, 0xff))).toBe(true)
      expect((await reader.inspect(record.attempt_id))?.receipt?.stdout_digest).toBe(
        output.stdout.digest("stdout"),
      )
      expect(await attempt.evaluate()).toEqual(result)
      await attempt.expectGenerations()
      await attempt.expectSinglePiRun()
    }, 300_000)
  },
)

const ADDED = "export const added = true\n"

const bash = (command: string): TaskWorldPiFixtureStep => ({
  kind: "tool_call",
  tool: "bash",
  arguments: { command },
})
