import { execFileSync, spawn } from "node:child_process"
import { EventEmitter, once } from "node:events"
import { existsSync } from "node:fs"
import { mkdir, readFile, rename, symlink, writeFile } from "node:fs/promises"
import { dirname, join, relative, resolve } from "node:path"

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { taskResultEnvelope } from "../../src/application/agent-surface/task-world.js"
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
  acceptanceCreatesById,
  attemptConfig,
  type Evaluation,
  PENDING,
  ranAttempt,
} from "./attempt-evaluation-fixture.js"
import {
  cleanupExecutionFixtures,
  cli,
  disposeExecutionSnapshot,
  freshDirectory,
  podStarts,
  snapshotPolicy,
} from "./execution-run-fixture.js"

// The v5 request needs a nonzero candidate UID and GID; the fake flow needs POSIX ownership.
const describeFlow =
  process.platform === "win32" || process.getuid?.() === 0 || process.getgid?.() === 0
    ? describe.skip
    : describe

beforeEach(ownTemporaryRoot)
// The remedy line follows the locale, also in the processes these tests start.
beforeEach(() => {
  vi.stubEnv("LC_ALL", "C")
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await cleanupExecutionFixtures()
})
afterAll(disposeExecutionSnapshot)

/** What a failed `--human` command shows and saves. */
async function failure(output: Readonly<{ code: number | null; stderr: string }>) {
  const lines = output.stderr.trimEnd().split("\n")
  const record = JSON.parse(await readFile(lines.at(-2)?.replace("Record: ", "") ?? "", "utf8"))
  expect(lines.at(-1)).toBe(`Fix: ${record.remedy}`)
  return {
    code: lines.at(-4)?.replace("ERROR: ", "") ?? "",
    remedy: record.remedy as string,
    result: (record.stdout === "" ? null : JSON.parse(record.stdout)) as Record<
      string,
      unknown
    > | null,
  }
}

/** The path `pwd -P` prints in a directory, as the remedies tell a person to pass it. */
function pwdP(directory: string): string {
  return execFileSync("sh", ["-c", 'cd "$1" && pwd -P', "sh", directory], {
    encoding: "utf8",
  }).trimEnd()
}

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
    const attempt = await ranAttempt(
      await snapshotPolicy(attemptConfig({ "src/state.js": PENDING })),
    )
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
    const attempt = await ranAttempt(
      await snapshotPolicy(attemptConfig({ "src/state.js": PENDING })),
    )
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
      await snapshotPolicy({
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

    // The container of the killed evaluation got another name. With its old name back, and the first
    // evaluator root, the evaluation ends; its verdict is unknown, since the killed test had started.
    const renameContainer = async (from: string, to: string) => {
      const path = join(dirname(attempt.fake.executable), "fake-docker-state.json")
      const state = await attempt.fake.state()
      const container = Object.values(state.containers).find(({ name }) => name === from)
      if (container === undefined) throw new Error(`no container ${from}`)
      container.name = to
      await writeFile(path, JSON.stringify(state))
    }
    const name = Object.values((await attempt.fake.state()).containers)[0]?.name ?? ""
    await renameContainer(name, `${name}-renamed`)
    const renamed = await failure(await cli([...evaluateArgv(attempt), "--human"]))
    // Recovery finds the changed container, and the evaluation then reports its unfinished test.
    expect(renamed.code).toBe("attempt_in_progress")
    expect(renamed.remedy).toMatch(/same command again.* docker ps -a, .* container was renamed/u)
    await renameContainer(`${name}-renamed`, name)
    const concluded = await cli(evaluateArgv(attempt))
    expect(concluded.code, concluded.stdout + concluded.stderr).toBe(0)
    expect(JSON.parse(concluded.stdout)).toMatchObject({ acceptance_run: "unknown", refusals: [] })
  }, 180_000)

  it("names the refusal of this call, not the stored reason of an earlier one", async () => {
    const attempt = await ranAttempt(
      await snapshotPolicy(attemptConfig({ "src/state.js": PENDING })),
    )
    const argv = evaluateArgv(attempt)
    const absent = resolve(attempt.fixture.root, "no-docker-here")
    const withoutDocker = await cli([...argv.slice(0, -1), absent, "--human"])
    expect(withoutDocker.code).toBe(3)
    expect(withoutDocker.stderr.split("\n")[0]).toBe("ERROR: docker_unavailable")
    // Docker answers again, but the evaluator root lies inside the project.
    const wrongRoot = await cli([...evaluateArgv(attempt, attempt.project), "--human"])
    expect(wrongRoot.code).toBe(3)
    const lines = wrongRoot.stderr.trimEnd().split("\n")
    expect(lines[0]).toBe("ERROR: evaluation_root_invalid")
    expect(lines[3]).toContain("--workspace-root")
    const recordPath = wrongRoot.stderr.match(/^Record: (.+)$/mu)?.[1] ?? ""
    const record = JSON.parse(await readFile(recordPath, "utf8"))
    expect(record.reason).toBe("evaluation_root_invalid")
    // The machine result still holds both: the earlier reason and this refusal.
    expect(JSON.parse(record.stdout)).toMatchObject({
      reason_code: "docker_unavailable",
      refusals: ["evaluation_root_invalid"],
    })
  }, 180_000)

  it("names the missing image, not the earlier test whose start was not seen", async () => {
    const attempt = await ranAttempt(
      await snapshotPolicy({
        ...attemptConfig({ "src/state.js": PENDING }),
        acceptanceStartFailures: 1,
      }),
    )
    const argv = [...evaluateArgv(attempt), "--human"]
    const unseen = await failure(await cli(argv))
    expect(unseen.code).toBe("evaluation_infrastructure_unobserved")

    const absent = await cli([...evaluateArgv(attempt).slice(0, -1), "/no-docker-here", "--human"])
    expect((await failure(absent)).code).toBe("docker_unavailable")

    // Docker runs again, but the image of the test is gone.
    const statePath = join(attempt.fixture.root, "fake-docker-state.json")
    const state = JSON.parse(await readFile(statePath, "utf8"))
    await writeFile(statePath, JSON.stringify({ ...state, images: {} }))
    const missing = await failure(await cli(argv))
    expect(missing.code).toBe("image_unavailable")
    expect(missing.remedy).toContain("docker pull")
    expect(missing.result).toMatchObject({
      reason_code: "evaluation_infrastructure_unobserved",
      executor_code: "IMAGE_UNAVAILABLE",
      refusals: [],
    })

    // What the remedy says: the image is there, and the same command tests the patch.
    const present = JSON.parse(await readFile(statePath, "utf8"))
    await writeFile(statePath, JSON.stringify({ ...present, images: state.images }))
    const passed = await cli(argv)
    expect(passed.code, passed.stderr).toBe(0)
    expect(passed.stdout).toContain("verdict observed_accept_local_unverified")
  }, 180_000)

  it("reports an unobserved judge start across CLI and MCP, stays quiet while a judge runs, and recovers without rerunning the test", async () => {
    const attempt = await ranAttempt(
      await snapshotPolicy({
        ...attemptConfig({ "src/state.js": PENDING }),
        acceptanceJudgeStartFailures: 1,
      }),
    )
    const argv = evaluateArgv(attempt)
    const taskArgs = ["--project", attempt.project, "--task", attempt.taskId]

    // Call 1: exercise concludes, judge try 0 start is unobserved -> exit 3 with Docker + 3-try remedy.
    const firstOut = await cli([...argv, "--human"])
    expect(firstOut.code).toBe(3)
    const first = await failure(firstOut)
    expect(first.code).toBe("evaluation_infrastructure_unobserved")
    expect(first.remedy).toContain("Check that Docker runs without errors")
    expect(first.remedy).toContain("at most three start attempts")
    expect(first.remedy).toContain("not run a second time")
    expect(first.result).toMatchObject({
      patch_receipt: "sealed",
      acceptance_run: "in_progress",
      reason_code: "evaluation_infrastructure_unobserved",
      executor_code: null,
      refusals: [],
      next_action: "evaluate_attempt",
    })
    const firstRecordPath = firstOut.stderr.match(/^Record: (.+)$/mu)?.[1] ?? ""
    const firstRecord = JSON.parse(await readFile(firstRecordPath, "utf8"))
    expect(firstRecord.full_text).toContain("Docker did not observe the latest container's start")
    expect(firstRecord.full_text).not.toContain("may still run under its recorded owner")

    // task show, task result, --json-envelope and MCP goppi_get_task agree on the state and reason.
    const showJson = await cli(["show", ...taskArgs])
    expect(showJson.code).toBe(0)
    expect(JSON.parse(showJson.stdout)).toMatchObject({
      patch_receipt: "sealed",
      acceptance_run: "in_progress",
      next_action: "evaluate_attempt",
    })
    const showHuman = await cli(["show", ...taskArgs, "--human"])
    expect(showHuman.code).toBe(0)
    expect(showHuman.stdout).toContain(
      "patch sealed; run in_progress; reason evaluation_infrastructure_unobserved.",
    )
    const resultJson = await cli(["result", ...taskArgs])
    expect(resultJson.code).toBe(0)
    expect(JSON.parse(resultJson.stdout)).toMatchObject({
      view: {
        patch_receipt: "sealed",
        acceptance_run: "in_progress",
        next_action: "evaluate_attempt",
      },
      attempt: {
        evaluation_attempt_id: first.result?.["evaluation_attempt_id"],
        reason_code: "evaluation_infrastructure_unobserved",
      },
    })
    const resultHuman = await cli(["result", ...taskArgs, "--human"])
    expect(resultHuman).toEqual(showHuman)
    const resultEnvelope = await cli(["result", ...taskArgs, "--json-envelope"])
    expect(resultEnvelope.code).toBe(0)
    const mcpEnvelope = await taskResultEnvelope(attempt.project, attempt.taskId, {
      checkWorkspace: false,
      pathsOffset: 0,
      executionTools: false,
    })
    expect(JSON.parse(resultEnvelope.stdout)).toEqual(mcpEnvelope)
    expect(mcpEnvelope.verdict).toEqual({
      kind: "task_acceptance",
      value: "in_progress",
      authority: "local_controls_unverified",
      reason_codes: ["evaluation_infrastructure_unobserved"],
    })

    // Call 2: while judge try 1 is genuinely running, neither task result/MCP nor an overlapping
    // evaluate reports evaluation_infrastructure_unobserved; once finished, verdict is accept and
    // the exercise container is never created a second time.
    await attempt.fake.configure({ runAfterStartMs: 8_000 })
    const workerPromise = attempt.evaluateInWorker()
    await vi.waitFor(
      async () =>
        expect(
          Object.values((await attempt.fake.state()).containers).some(
            (container) => container.running,
          ),
        ).toBe(true),
      { timeout: 60_000, interval: 50 },
    )
    const runningResult = await cli(["result", ...taskArgs])
    expect(runningResult.code).toBe(0)
    expect(JSON.parse(runningResult.stdout)).toMatchObject({
      view: { acceptance_run: "in_progress", next_action: "evaluate_attempt" },
      attempt: { reason_code: null },
    })
    const runningMcp = await taskResultEnvelope(attempt.project, attempt.taskId, {
      checkWorkspace: false,
      pathsOffset: 0,
      executionTools: false,
    })
    expect(runningMcp.verdict).toMatchObject({ value: "in_progress", reason_codes: [] })
    const overlapping = await cli([...argv, "--human"])
    expect(overlapping.code).toBe(3)
    const overlappingFailure = await failure(overlapping)
    expect(["owner_alive", "attempt_in_progress"]).toContain(overlappingFailure.code)
    expect(overlappingFailure.result).toMatchObject({
      acceptance_run: "in_progress",
      reason_code: null,
      refusals: [],
    })

    await attempt.fake.configure({ runAfterStartMs: 0 })
    const workerResult = await workerPromise
    expect(workerResult).not.toBe("killed")
    expect(workerResult).toMatchObject({
      patch_receipt: "sealed",
      acceptance_run: "observed_accept_local_unverified",
      reason_code: "verifier_accept",
      evaluation_attempt_id: first.result?.["evaluation_attempt_id"],
      next_action: "inspect_attempt_result",
    })
    expect(await attempt.record()).toMatchObject({ generation: 0, judge_try: 1, verdict: "accept" })
    // One exercise, never rerun, and two judges on its one observation.
    expect(acceptanceCreatesById(await attempt.fake.calls())).toEqual([1, 1, 1])
  }, 180_000)

  it("guides the first two unobserved judge starts and exhausts on the third through the CLI", async () => {
    const attempt = await ranAttempt(
      await snapshotPolicy({
        ...attemptConfig({ "src/state.js": PENDING }),
        acceptanceJudgeStartFailures: 3,
      }),
    )
    const argv = [...evaluateArgv(attempt), "--human"]
    for (let call = 0; call < 2; call += 1) {
      const out = await cli(argv)
      expect(out.code).toBe(3)
      const shown = await failure(out)
      expect(shown.code).toBe("evaluation_infrastructure_unobserved")
      expect(shown.remedy).toContain("Check that Docker runs without errors")
      expect(shown.remedy).toContain("at most three start attempts")
      expect(shown.result).toMatchObject({
        patch_receipt: "sealed",
        acceptance_run: "in_progress",
        reason_code: "evaluation_infrastructure_unobserved",
        executor_code: null,
        refusals: [],
        next_action: "evaluate_attempt",
      })
    }
    const third = await cli(argv)
    expect(third.code, third.stderr).toBe(0)
    expect(third.stderr).toBe("")
    expect(third.stdout).toContain("EVALUATE: verdict unknown")
    const thirdResult = await cli([
      "result",
      "--project",
      attempt.project,
      "--task",
      attempt.taskId,
    ])
    expect(thirdResult.code).toBe(0)
    expect(JSON.parse(thirdResult.stdout)).toMatchObject({
      view: { acceptance_run: "unknown", next_action: "inspect_attempt_result" },
      attempt: { reason_code: "evaluation_attempts_exhausted" },
    })
    expect(acceptanceCreatesById(await attempt.fake.calls())).toEqual([1, 1, 1, 1])
  }, 180_000)

  it("stops on a signal, finishes the run it started and exits 130 or 143 (S5)", async () => {
    const attempt = await ranAttempt(
      await snapshotPolicy(attemptConfig({ "src/state.js": PENDING })),
    )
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
    const terminated = await terminateAfterStart(attempt, [...argv, "--human"])
    expect(terminated.code, terminated.stderr).toBe(143)
    expect(terminated.stderr).toMatch(/^Stopping the evaluation: /u)
    const shown = await failure(terminated)
    expect(shown.code).toBe("interrupted_sigterm")
    const stopped = shown.result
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
    // The started run is final: evaluating again starts no container and exits 0. So the remedy
    // promises no continued test, and says the same as the notice above it.
    expect(shown.remedy).toBe(
      "This test cannot run again, and its verdict stays unknown. To test again, create a new task.",
    )
    const starts = podStarts(await attempt.fake.calls())
    const replay = await cli(argv)
    expect(replay.code).toBe(0)
    expect(JSON.parse(replay.stdout)).toEqual(stopped)
    expect(podStarts(await attempt.fake.calls())).toBe(starts)
  }, 240_000)

  it("leaves a run whose end a signal could not confirm to the next evaluation (F7)", async () => {
    const attempt = await ranAttempt(
      await snapshotPolicy(attemptConfig({ "src/state.js": PENDING })),
    )
    const argv = evaluateArgv(attempt)
    // Once the test has started, Docker can neither kill nor remove it, so after SIGTERM its end is
    // not confirmed: the executor answers an end that may still change, and nothing is recorded.
    await attempt.fake.configure({ runAfterStartMs: 60_000 })
    const terminated = await terminateAfterStart(attempt, [...argv, "--human"], {
      failKill: ["workload"],
      failRemove: ["workload"],
    })
    expect(terminated.code, terminated.stderr).toBe(143)
    const shown = await failure(terminated)
    expect(shown.remedy).toBe(
      "Run the same goppi task evaluate command again. A test that already started is not run a second time.",
    )
    const pending = shown.result as unknown as TaskWorldAttemptEvaluationResult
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

  // Each test below makes an error, does what its remedy says, and runs the command again.
  it("follows the remedies for paths through a link, missing files and a changed copy", async () => {
    const attempt = await ranAttempt(
      await snapshotPolicy(attemptConfig({ "src/state.js": PENDING })),
    )
    const link = join(await freshDirectory(attempt.fixture.root, "links"), "root")
    await symlink(attempt.fixture.root, link)
    const linked = (path: string) => join(link, relative(attempt.fixture.root, path))
    const evaluateHuman = (options: Partial<Record<"project" | "root" | "docker", string>> = {}) =>
      cli([
        "evaluate",
        "--project",
        options.project ?? attempt.project,
        "--task",
        attempt.taskId,
        "--workspace-root",
        options.root ?? attempt.fixture.calibrationRoot,
        "--docker",
        options.docker ?? attempt.fake.executable,
        "--human",
      ])

    // `--project` through a link, for check and evaluate: the same directory's real path works.
    const project = pwdP(linked(attempt.project))
    const checkArgv = (path: string) => ["check", "--project", path, "--task", attempt.taskId]
    const check = await failure(await cli([...checkArgv(linked(attempt.project)), "--human"]))
    expect(check.code).toBe("task_read_failed")
    expect(check.remedy).toMatch(/^Go to the evidence directory .* pwd -P .* --project\./u)
    // A check exits 3 also when it answers, so the answer is what shows that the error is gone.
    const checked = await cli([...checkArgv(project), "--human"])
    expect(checked.stderr).toBe("")
    expect(checked.stdout).toMatch(/^CHECK: readiness /u)
    const noDocker = join(attempt.fixture.root, "no-docker")
    const evaluated = await failure(await evaluateHuman({ project: linked(attempt.project) }))
    expect(evaluated).toMatchObject({ code: "task_read_failed", remedy: check.remedy })
    // The real path works, and the evaluation now seals the patch and asks for Docker.
    const sealed = await failure(await evaluateHuman({ project, docker: noDocker }))
    expect(sealed.code).toBe("docker_unavailable")
    expect(sealed.remedy).toContain("--docker")

    // A new private directory through a link, as below /tmp on macOS, is refused; its real path
    // is not: with it the evaluation asks for Docker again.
    await mkdir(join(attempt.fixture.root, "evaluator"), { mode: 0o700 })
    const evaluator = linked(join(attempt.fixture.root, "evaluator"))
    const root = await failure(await evaluateHuman({ root: evaluator, docker: noDocker }))
    expect(root.code).toBe("evaluation_root_invalid")
    expect(root.remedy).toMatch(/mkdir -m 700.* the path that pwd -P prints there/u)
    expect(
      (await failure(await evaluateHuman({ root: pwdP(evaluator), docker: noDocker }))).result,
    ).toMatchObject({ refusals: [], executor_code: "DOCKER_UNAVAILABLE" })

    // The task workspace is gone, while everything in `--project` can be read.
    await rename(attempt.taskWorkspace, `${attempt.taskWorkspace}-away`)
    const inputs = await failure(await evaluateHuman())
    expect(inputs.code).toBe("evaluation_inputs_unavailable")
    expect(inputs.remedy).toContain("the task workspace that goppi task create made")
    await rename(`${attempt.taskWorkspace}-away`, attempt.taskWorkspace)
    const concluded = await evaluateHuman()
    expect(concluded.code, concluded.stderr).toBe(0)
    expect(concluded.stdout).toContain("verdict observed_accept_local_unverified")
  }, 240_000)

  it("tells the truth about an attempt whose cleanup is final", async () => {
    const attempt = await ranAttempt(
      await snapshotPolicy({ ...attemptConfig({}), collector: "unsupported" }),
    )
    const argv = evaluateArgv(attempt)
    const refused = await failure(await cli([...argv, "--human"]))
    expect(refused).toMatchObject({
      code: "cleanup_not_removed",
      remedy:
        "The cleanup of this attempt is final, so its result cannot be tested. Create a new task with goppi task create.",
    })
    // Recovery, the step a person may still think of, changes nothing.
    const recover = ["recover", ...argv.slice(1, 5), ...argv.slice(7)]
    expect((await cli(recover)).code).toBe(0)
    expect(await failure(await cli([...argv, "--human"]))).toEqual(refused)
  }, 180_000)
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
