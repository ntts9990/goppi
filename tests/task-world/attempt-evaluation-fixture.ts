import { fork } from "node:child_process"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"

import { evaluateTaskWorldPiAttempt } from "../../src/application/task-world/attempt-evaluation.js"
import { runTaskWorldPiAttempt } from "../../src/application/task-world/execution-run.js"
import type {
  TaskWorldAttemptEvaluationResult,
  TaskWorldPatchSeal,
} from "../../src/contracts/task-world-attempt-evaluation.js"
import { openTaskWorldCalibrationStore } from "../../src/runtime/task-world-calibration-store.js"
import { openTaskWorldExecutionStore } from "../../src/runtime/task-world-execution-store.js"
import type { FakeDockerPiConfig } from "../runtime/fake-docker-pi.js"
import {
  exchangeFor,
  grantFor,
  ledgerFor,
  type ReadyPolicy,
  registerExecutionWorker,
} from "./execution-run-fixture.js"

export const PENDING = "export const state = 'pending'\n"

/** Candidate edits through the fake provider run; the fake writes them in the attempt copy. */
export function attemptConfig(
  files: Readonly<Record<string, string | null>>,
): Partial<FakeDockerPiConfig> {
  return {
    collector: "ok",
    candidateStdout: '{"type":"agent_settled"}\n',
    candidateFiles: files,
  }
}

/** Runs the policy's one fixture attempt in this process, then names its evaluation. */
export async function ranAttempt(ready: ReadyPolicy) {
  await ready.fake.configure({
    ledger: ledgerFor(ready.policy),
    exchange: exchangeFor(ready.policy),
  })
  const run = await runTaskWorldPiAttempt(ready.request(grantFor(ready.policy)))
  return { ...evaluation(ready), run }
}

export type Evaluation = ReturnType<typeof evaluation>

export function evaluation(ready: ReadyPolicy) {
  const project = ready.fixture.projectRoot
  const taskId = ready.fixture.taskId
  const request = {
    project_root: project,
    task_id: taskId,
    workspace_root: ready.fixture.calibrationRoot,
    docker_executable: ready.fake.executable,
  }
  return {
    ...ready,
    project,
    taskId,
    taskWorkspace: join(ready.fixture.workspaceRoot, taskId),
    attemptWorkspace: join(ready.attemptRoot, ready.policy.attempt_id, "workspace"),
    controls: join(ready.attemptRoot, ready.policy.attempt_id, "controls"),
    sealPath: join(project, ".goppi/task-world-tasks", taskId, "50-patch-seal.json"),
    acceptancePath: join(
      project,
      ".goppi/task-world-tests",
      taskId,
      ready.fixture.testId,
      "60-attempt-acceptance.json",
    ),
    evaluate: () => evaluateTaskWorldPiAttempt(request),
    /** The attempt's one sealing outcome, a seal or a refusal. */
    outcome: async () =>
      (await openTaskWorldExecutionStore(project, taskId))
        .readPatchSeal()
        .then((read) => read?.outcome ?? null),
    seal: async (): Promise<TaskWorldPatchSeal | null> => {
      const outcome =
        (await (await openTaskWorldExecutionStore(project, taskId)).readPatchSeal())?.outcome ??
        null
      return outcome?.schema === "goppi.task_world_patch_seal.v1" ? outcome : null
    },
    record: async () =>
      (await openTaskWorldCalibrationStore(project, taskId, ready.fixture.testId))
        .readAttemptAcceptance()
        .then((read) => read?.acceptance ?? null),
    /** Evaluates in a forked owner process: its result, or `killed` when it died first. */
    evaluateInWorker: async (): Promise<TaskWorldAttemptEvaluationResult | "killed"> => {
      const requestPath = join(ready.fixture.root, `evaluation-${Date.now()}.json`)
      await writeFile(requestPath, JSON.stringify(request), { mode: 0o600 })
      const worker = fork(
        new URL("../integration/task-world-pi-evaluation-worker.ts", import.meta.url),
        [requestPath],
        { execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "ignore", "ipc"] },
      )
      registerExecutionWorker(worker)
      return new Promise((resolveWorker, reject) => {
        let result: TaskWorldAttemptEvaluationResult | "killed" = "killed"
        worker.on("message", (message: unknown) => {
          if (typeof message !== "object" || message === null || !("type" in message)) return
          if (message.type === "ready") worker.send({ type: "start" })
          if (message.type === "result" && "result" in message)
            result = message.result as TaskWorldAttemptEvaluationResult
          if (message.type === "error") reject(new Error(JSON.stringify(message)))
        })
        worker.once("exit", () => resolveWorker(result))
      })
    },
  }
}

export function gatewayCreates(calls: readonly Readonly<{ argv: readonly string[] }>[]): number {
  return calls.filter(
    (call) => call.argv[0] === "create" && call.argv.includes("dev.goppi.role=gateway"),
  ).length
}

/** Containers created for any `acc-` acceptance attempt. */
export function acceptanceCreates(calls: readonly Readonly<{ argv: readonly string[] }>[]): number {
  return acceptanceCreatesById(calls).reduce((sum, count) => sum + count, 0)
}

/** Containers created per `acc-` attempt, in first-creation order. */
export function acceptanceCreatesById(
  calls: readonly Readonly<{ argv: readonly string[] }>[],
): number[] {
  const counts = new Map<string, number>()
  for (const call of calls) {
    if (call.argv[0] !== "create") continue
    const label = call.argv.find((argument) => argument.startsWith("dev.goppi.attempt=acc-"))
    if (label !== undefined) counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  return [...counts.values()]
}
