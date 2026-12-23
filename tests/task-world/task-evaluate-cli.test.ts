import { spawn } from "node:child_process"
import { EventEmitter, once } from "node:events"
import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { evaluateTaskWorldPiAttempt } from "../../src/application/task-world/attempt-evaluation.js"
import { describeTaskWorldAttemptEvaluationResult } from "../../src/application/task-world/task-result.js"
import { runTaskCli } from "../../src/cli/task.js"
import {
  type TaskWorldAttemptEvaluationResult,
  taskWorldAttemptEvaluationStatus,
} from "../../src/contracts/task-world-attempt-evaluation.js"
import { hasDockerAttemptState } from "../../src/runtime/docker-store.js"
import { ownTemporaryRoot } from "../support/temporary-directory.js"
import {
  acceptanceCreates,
  attemptConfig,
  type Evaluation,
  PENDING,
  ranAttempt,
} from "./attempt-evaluation-fixture.js"
import {
  cleanupExecutionFixtures,
  cli,
  freshDirectory,
  podStarts,
  readyPolicy,
} from "./execution-run-fixture.js"

// The v5 request needs a nonzero candidate UID and GID; the fake flow needs POSIX ownership.
const describeFlow =
  process.platform === "win32" || process.getuid?.() === 0 || process.getgid?.() === 0
    ? describe.skip
    : describe

beforeEach(ownTemporaryRoot)
afterEach(cleanupExecutionFixtures)

function evaluateArgv(attempt: Evaluation, root = attempt.fixture.calibrationRoot): string[] {
  return [
    "evaluate",
    "--project",
    attempt.project,
    "--task",
    attempt.taskId,
    "--workspace-root",
    root,
    "--docker",
    attempt.fake.executable,
  ]
}

describeFlow("goppi task evaluate (fake Docker)", () => {
  it("prints the application's result once and replays a recorded run without Docker (S1, S2)", async () => {
    const attempt = await ranAttempt(await readyPolicy(attemptConfig({ "src/state.js": PENDING })))
    const argv = evaluateArgv(attempt)
    const first = await cli(argv)
    expect(first.stderr).toBe("")
    expect(first.code).toBe(0)
    const result = JSON.parse(first.stdout) as TaskWorldAttemptEvaluationResult
    expect(result).toMatchObject({
      patch_receipt: "sealed",
      acceptance_run: "observed_accept_local_unverified",
      refusals: [],
      next_action: "inspect_attempt_result",
    })
    // One exercise and one judge.
    expect(acceptanceCreates(await attempt.fake.calls())).toBe(2)
    const calls = (await attempt.fake.calls()).length
    // A recorded run is final for its seal: Docker is not called again.
    expect(await cli(argv)).toEqual(first)
    expect((await attempt.fake.calls()).length).toBe(calls)
    expect(first.stdout).toBe(`${JSON.stringify(await attempt.evaluate())}\n`)
    const human = await cli([...argv, "--human"])
    expect(human.code).toBe(0)
    expect(human.stderr).toBe("")
    expect(human.stdout.split("\n")[0]).toContain(
      "EVALUATE: verdict observed_accept_local_unverified",
    )
    expect(human.stdout.trimEnd().split("\n")).toHaveLength(3)
    const recordPath = human.stdout.match(/^Record: (.+)$/mu)?.[1] ?? ""
    const record = JSON.parse(await readFile(recordPath, "utf8"))
    expect(JSON.parse(record.stdout)).toEqual(result)
    expect(record.full_text).toBe(describeTaskWorldAttemptEvaluationResult(result, attempt.project))
    expect(record.counts).toEqual({ cases: 1, passed: 1, failed: 0, unknown: 0 })
    expect((await attempt.fake.calls()).length).toBe(calls)
  }, 180_000)

  it("lets evaluations in two processes that overlap share one exercise, one judge and one record (S3)", async () => {
    const attempt = await ranAttempt(await readyPolicy(attemptConfig({ "src/state.js": PENDING })))
    await attempt.fake.configure({ runAfterStartMs: 500 })
    const argv = evaluateArgv(attempt)
    // This process runs the CLI while a forked owner evaluates the same task.
    const [output, worker] = await Promise.all([cli(argv), attempt.evaluateInWorker()])
    await attempt.fake.configure({ runAfterStartMs: 0 })
    const final = await cli(argv)
    expect(final.code, `${final.stdout}\n${final.stderr}`).toBe(0)
    const concluded = JSON.parse(final.stdout) as TaskWorldAttemptEvaluationResult
    expect(concluded.acceptance_run, JSON.stringify(concluded)).toBe(
      "observed_accept_local_unverified",
    )
    expect(output.stderr).toBe("")
    expect(worker).not.toBe("killed")
    // One process ran the test; one that overlapped it saw the run in progress under a live owner.
    const results = [JSON.parse(output.stdout) as TaskWorldAttemptEvaluationResult, worker]
    for (const result of results)
      expect([
        concluded,
        expect.objectContaining({ acceptance_run: "in_progress", refusals: [] }),
      ]).toContainEqual(result)
    expect(output.code).toBe(
      taskWorldAttemptEvaluationStatus(results[0] as TaskWorldAttemptEvaluationResult) ===
        "concluded"
        ? 0
        : 3,
    )
    expect(results).toContainEqual(concluded)
    // The two processes shared one exercise and one judge.
    expect(acceptanceCreates(await attempt.fake.calls())).toBe(2)
    expect((await attempt.record())?.attempt_id).toBe(concluded.evaluation_attempt_id)
  }, 180_000)

  it("refuses to resume a journaled run under another evaluator root and starts nothing (S4)", async () => {
    const attempt = await ranAttempt(
      await readyPolicy({
        ...attemptConfig({ "src/state.js": PENDING }),
        killParentOnAcceptanceStart: true,
      }),
    )
    expect(await attempt.evaluateInWorker()).toBe("killed")
    await attempt.fake.configure({ killParentOnAcceptanceStart: false })
    const calls = (await attempt.fake.calls()).length
    const other = await freshDirectory(attempt.fixture.root, "other-evaluator-root")
    const moved = await cli(evaluateArgv(attempt, other))
    expect(moved.code).toBe(3)
    expect(moved.stderr).toBe("")
    expect(JSON.parse(moved.stdout)).toMatchObject({
      patch_receipt: "sealed",
      acceptance_run: "in_progress",
      refusals: ["evaluation_root_invalid"],
    })
    expect((await attempt.fake.calls()).length).toBe(calls)
  }, 180_000)

  it("stops on a signal, finishes the run it started and exits 130 or 143 (S5)", async () => {
    const attempt = await ranAttempt(await readyPolicy(attemptConfig({ "src/state.js": PENDING })))
    const argv = evaluateArgv(attempt)
    // (e, d) A signal before the evaluation call: nothing is sealed or started.
    const source = new EventEmitter()
    const stdout: string[] = []
    const stderr: string[] = []
    const calls = (await attempt.fake.calls()).length
    const interrupted = runTaskCli(argv, {
      cwd: "/",
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
      signalSource: source,
    })
    source.emit("SIGINT")
    source.emit("SIGINT")
    expect(await interrupted).toBe(130)
    expect(stdout.join("")).toBe("")
    const lines = stderr.join("").split("\n")
    expect(lines[0]).toMatch(/^Stopping the evaluation: /u)
    expect(lines[0]).toContain("never rerun")
    expect(lines[0]).toContain("or leaves it for the next goppi task evaluate to recover")
    expect(lines[1]).toMatch(
      /^Interrupted before the evaluation started; nothing was sealed or run\./u,
    )
    expect(lines).toHaveLength(3)
    expect(source.listenerCount("SIGINT")).toBe(0)
    expect(source.listenerCount("SIGTERM")).toBe(0)
    expect(existsSync(attempt.sealPath)).toBe(false)
    expect((await attempt.fake.calls()).length).toBe(calls)

    const humanSource = new EventEmitter()
    const humanOutput: string[] = []
    const humanInterrupted = runTaskCli([...argv, "--human"], {
      cwd: "/",
      stdout: () => undefined,
      stderr: (text) => humanOutput.push(text),
      signalSource: humanSource,
    })
    humanSource.emit("SIGINT")
    expect(humanOutput.join("")).toMatch(/^Stopping the evaluation: /u)
    expect(humanOutput.join("")).not.toContain("ERROR:")
    expect(await humanInterrupted).toBe(130)
    expect(humanOutput.join("")).toContain("\nERROR: interrupted_before_evaluation\n")
    const humanRecordPath = humanOutput.join("").match(/^Record: (.+)$/mu)?.[1] ?? ""
    const humanRecord = JSON.parse(await readFile(humanRecordPath, "utf8"))
    expect(humanRecord.exit_code).toBe(130)
    expect(humanRecord.reason).toBe("interrupted_before_evaluation")
    expect(humanRecord.stderr).toContain("Interrupted before the evaluation started")
    expect((await attempt.fake.calls()).length).toBe(calls)

    // (a) An abort before the test's reservation: the seal is written whole, no run is reserved.
    const aborted = await evaluateTaskWorldPiAttempt(
      {
        project_root: attempt.project,
        task_id: attempt.taskId,
        workspace_root: attempt.fixture.calibrationRoot,
        docker_executable: attempt.fake.executable,
      },
      { signal: AbortSignal.abort("SIGINT") },
    )
    expect(aborted).toMatchObject({
      patch_receipt: "sealed",
      acceptance_run: "not_run",
      executor_code: "ABORTED",
      refusals: [],
      next_action: "evaluate_attempt",
    })
    // No generation was reserved, so the stored result itself names why the patch has no run.
    expect(aborted.reason_code).toBe("aborted")
    expect(taskWorldAttemptEvaluationStatus(aborted)).toBe("pending")
    expect(await hasDockerAttemptState(attempt.project, aborted.evaluation_attempt_id ?? "")).toBe(
      false,
    )
    expect(acceptanceCreates(await attempt.fake.calls())).toBe(0)

    // (b, c, d) A real process gets SIGTERM after its test started: the owner stops the container,
    // records the run, prints the result and exits 143.
    await attempt.fake.configure({ runAfterStartMs: 60_000 })
    const terminated = await terminateAfterStart(attempt, argv)
    expect(terminated.code, terminated.stderr).toBe(143)
    expect(terminated.stderr).toMatch(/^Stopping the evaluation: /u)
    const stopped = JSON.parse(terminated.stdout) as TaskWorldAttemptEvaluationResult
    expect(stopped).toMatchObject({
      patch_receipt: "sealed",
      acceptance_run: "unknown",
      refusals: [],
      next_action: "inspect_attempt_result",
    })
    expect(
      Object.values((await attempt.fake.state()).containers).filter(
        (container) => container.running,
      ),
    ).toEqual([])
    // The started run is final: evaluating again starts no container and exits 0.
    const starts = podStarts(await attempt.fake.calls())
    const replay = await cli(argv)
    expect(replay.code).toBe(0)
    expect(JSON.parse(replay.stdout)).toEqual(stopped)
    expect(podStarts(await attempt.fake.calls())).toBe(starts)
  }, 240_000)

  it("leaves a run whose end a signal could not confirm to the next evaluation (F7)", async () => {
    const attempt = await ranAttempt(await readyPolicy(attemptConfig({ "src/state.js": PENDING })))
    const argv = evaluateArgv(attempt)
    // Once the test has started, Docker can neither kill nor remove it, so after SIGTERM its end is
    // not confirmed: the executor answers an end that may still change, and nothing is recorded.
    await attempt.fake.configure({ runAfterStartMs: 60_000 })
    const terminated = await terminateAfterStart(attempt, argv, {
      failKill: ["workload"],
      failRemove: ["workload"],
    })
    expect(terminated.code, terminated.stderr).toBe(143)
    const pending = JSON.parse(terminated.stdout) as TaskWorldAttemptEvaluationResult
    expect(pending).toMatchObject({
      patch_receipt: "sealed",
      acceptance_run: "in_progress",
      refusals: [],
      next_action: "evaluate_attempt",
    })
    expect(taskWorldAttemptEvaluationStatus(pending)).toBe("pending")
    expect(await attempt.record()).toBeNull()
    // With Docker answering again, the next evaluation recovers that same run and concludes it as
    // unknown; it never starts another.
    await attempt.fake.configure({ failKill: [], failRemove: [], runAfterStartMs: 0 })
    const creates = acceptanceCreates(await attempt.fake.calls())
    const next = await cli(argv)
    expect(next.code, next.stderr).toBe(0)
    expect(JSON.parse(next.stdout)).toMatchObject({
      evaluation_attempt_id: pending.evaluation_attempt_id,
      acceptance_run: "unknown",
      refusals: [],
      next_action: "inspect_attempt_result",
    })
    expect(acceptanceCreates(await attempt.fake.calls())).toBe(creates)
    expect(await attempt.record()).toMatchObject({ verdict: "unknown" })
  }, 240_000)
})

/**
 * Runs `goppi task evaluate` in a real process, sends it SIGTERM once a test container runs, after
 * applying `change` to the fake Docker, and returns how the process ended.
 */
async function terminateAfterStart(
  attempt: Evaluation,
  argv: readonly string[],
  change: Parameters<Evaluation["fake"]["configure"]>[0] = {},
): Promise<Readonly<{ code: number | null; stdout: string; stderr: string }>> {
  const child = spawn(
    process.execPath,
    ["--import", "tsx", resolve("src/cli.ts"), "task", ...argv],
    {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
    },
  )
  let stdout = ""
  let stderr = ""
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk
  })
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk
  })
  const closed = once(child, "close")
  try {
    await vi.waitFor(
      async () =>
        expect(
          Object.values((await attempt.fake.state()).containers).some(
            (container) => container.running,
          ),
        ).toBe(true),
      { timeout: 60_000, interval: 50 },
    )
    await attempt.fake.configure(change)
    child.kill("SIGTERM")
    const [code] = (await closed) as [number | null]
    return { code, stdout, stderr }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
  }
}
