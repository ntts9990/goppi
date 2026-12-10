import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { afterAll, afterEach, describe, expect, it } from "vitest"

import { readTaskWorldTask } from "../../src/application/task-world/task-service.js"
import type { TaskWorldPiFixtureStep } from "../../src/runtime/task-world-pi-gateway-source.js"
import { scanTaskWorldWorkspace } from "../../src/runtime/task-world-workspace-reader.js"
import { recordStartHolds } from "./docker-start-holds.js"
import {
  cleanupPiRunFixtures,
  cli,
  disposePiRunSnapshot,
  docker,
  expectNoPodResources,
  grantFor,
  PI_RUN_CLEANUP_DEADLINE_MS,
  repoDigest,
  snapshotPolicy,
  waitFor,
  waitForMessage,
} from "./task-world-pi-run-fixture.js"
import { TASK_WORLD_NODE_IMAGE } from "./task-world-task-fixture.js"

const describeDocker = process.env["GOPPI_DOCKER_TESTS"] === "1" ? describe : describe.skip
const writeFixture: readonly TaskWorldPiFixtureStep[] = [
  {
    kind: "tool_call",
    tool: "write",
    arguments: { path: "src/state.js", content: "export const state = 'pending'\n" },
  },
  { kind: "final", text: "done" },
]
const sleepFixture: readonly TaskWorldPiFixtureStep[] = [
  { kind: "tool_call", tool: "bash", arguments: { command: "sleep 120" } },
  { kind: "final", text: "done" },
]

afterEach(cleanupPiRunFixtures, PI_RUN_CLEANUP_DEADLINE_MS)
afterAll(disposePiRunSnapshot, PI_RUN_CLEANUP_DEADLINE_MS)

describeDocker(
  "one task-world Pi attempt through the application (real daemon, fixture provider)",
  () => {
    recordStartHolds()
    it("records one fixture attempt in a private copy and never creates a second pod for the grant", async () => {
      const ready = await snapshotPolicy({})
      const grant = grantFor(ready.policy)
      const taskWorkspace = join(ready.fixture.workspaceRoot, ready.fixture.taskId)
      const before = scanTaskWorldWorkspace(taskWorkspace).files
      const result = await ready.run(grant, writeFixture)
      expect(result, JSON.stringify(result)).toMatchObject({
        execution: "observed",
        execution_gate: "attempt_recorded",
        refusals: [],
        outcome: "completed",
        exit_code: 0,
        binding_check: "caller_confirmed",
        cleanup: "removed",
        delta: {
          status: "unattributed_workspace_delta",
          scope: "within_allowed_paths",
          changed_paths: ["src/state.js"],
        },
        ledger: { status: "collected", summary: { admitted: 2, upstream_completed: 2 } },
        provider: "fixture",
        policy_attempt: "consumed",
        agent_execution: "pi_process_receipt_only",
        model_execution: "not_performed_fixture_provider",
      })
      expect(scanTaskWorldWorkspace(taskWorkspace).files).toEqual(before)
      expect(
        await readFile(
          join(ready.attemptRoot, ready.policy.attempt_id, "workspace/src/state.js"),
          "utf8",
        ),
      ).toBe("export const state = 'pending'\n")
      expect(
        await readTaskWorldTask(ready.fixture.projectRoot, ready.fixture.taskId, true),
      ).toMatchObject({
        workspace_integrity: "matches_record",
        execution_gate: "attempt_recorded",
        attempt_outcome: "completed",
        model_execution: "not_performed_fixture_provider",
        next_action: "evaluate_attempt",
      })
      expect(await ready.run(grant, writeFixture)).toMatchObject({
        execution: "not_called",
        refusals: ["grant_already_claimed"],
        execution_gate: "attempt_recorded",
      })
      expect(await ready.counts()).toEqual({ probe: 1, candidateCreate: 1, candidateStart: 1 })
      await expectNoPodResources(ready.policy.attempt_id)
    }, 300_000)

    it("lets only one of two concurrent runs with the same grant claim and create a pod", async () => {
      const ready = await snapshotPolicy({})
      const grant = grantFor(ready.policy)
      // A first check records the version probe, so both runs reach the claim race itself.
      expect(await ready.inspectReadiness(grant, writeFixture)).toMatchObject({
        status: "ready",
        checks: { pi_version: { observed: "1.5.0" } },
      })
      const results = await Promise.all([
        ready.run(grant, writeFixture),
        ready.run(grant, writeFixture),
      ])
      expect(results.filter((result) => result.execution === "observed")).toHaveLength(1)
      expect(results.filter((result) => result.execution === "not_called")).toEqual([
        expect.objectContaining({ refusals: ["grant_already_claimed"] }),
      ])
      expect(await ready.counts()).toEqual({ probe: 1, candidateCreate: 1, candidateStart: 1 })
      await expectNoPodResources(ready.policy.attempt_id)
    }, 300_000)

    it.each([
      { target: "task", code: "INPUT_BINDING_MISMATCH", binding: "caller_rejected" },
      { target: "attempt", code: "WORKSPACE_SOURCE_INVALID", binding: "not_reached" },
    ] as const)(
      "starts no candidate when the $target workspace changes after the claim",
      async ({ target, code, binding }) => {
        const ready = await snapshotPolicy({})
        const file =
          target === "task"
            ? join(ready.fixture.workspaceRoot, ready.fixture.taskId, "src/state.js")
            : join(ready.attemptRoot, ready.policy.attempt_id, "workspace/src/state.js")
        await ready.hookOnVolumeCreate(file)
        const grant = grantFor(ready.policy)
        const result = await ready.run(grant, writeFixture)
        expect(result, JSON.stringify(result)).toMatchObject({
          execution: "unavailable",
          executor_code: code,
          execution_gate: "attempt_recorded",
          outcome: "interrupted_before_start",
          binding_check: binding,
          cleanup: "retained_for_operator",
          agent_execution: "not_started",
        })
        expect(await ready.run(grant, writeFixture)).toMatchObject({
          execution: "not_called",
          refusals: ["grant_already_claimed"],
        })
        expect(await ready.counts()).toEqual({ probe: 1, candidateCreate: 0, candidateStart: 0 })
        const label = `label=dev.goppi.attempt=${ready.policy.attempt_id}`
        expect(await docker(["ps", "-aq", "--filter", label])).toBe("")
        // A started gateway with no usable exchange ledger retains its stopped volume as evidence.
        expect(await docker(["volume", "ls", "-q", "--filter", label])).not.toBe("")
      },
      300_000,
    )

    it("refuses a policy whose Pi image is another image before any claim", async () => {
      const ready = await snapshotPolicy({ piImage: await repoDigest(TASK_WORLD_NODE_IMAGE) })
      const grant = grantFor(ready.policy)
      const result = await ready.run(grant, writeFixture)
      expect(result).toMatchObject({
        execution: "not_called",
        refusals: ["pi_version_mismatch"],
        execution_gate: "policy_prepared",
        policy_attempt: "available",
      })
      const readiness = await ready.inspectReadiness(grant, writeFixture)
      expect(readiness).toMatchObject({
        refusals: ["pi_version_mismatch"],
        checks: { pi_image: { state: "observed" }, pi_version: { probe_record: "reused" } },
      })
      const task = join(ready.fixture.projectRoot, ".goppi/task-world-tasks", ready.fixture.taskId)
      expect(await readFile(join(task, "40-execution-claim.json")).catch(() => null)).toBeNull()
      expect(await ready.counts()).toEqual({ probe: 1, candidateCreate: 0, candidateStart: 0 })
    }, 300_000)

    it("recovers a killed owner through the CLI as an unknown outcome without restarting", async () => {
      const ready = await snapshotPolicy({ workloadTimeoutMs: 180_000 })
      const requestPath = join(ready.fixture.root, "run-request.json")
      await ready.withCaller(() =>
        writeFile(
          requestPath,
          JSON.stringify(ready.request(grantFor(ready.policy), sleepFixture)),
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
      await new Promise<void>((resolveExit) => {
        if (worker.exitCode !== null || worker.signalCode !== null) resolveExit()
        else worker.once("exit", () => resolveExit())
      })
      const project = ready.fixture.projectRoot
      const taskId = ready.fixture.taskId
      const shown = await cli(["show", "--project", project, "--task", taskId, "--human"])
      expect(shown.stdout).toContain("Execution gate attempt_recovery_needed")
      expect(shown.stdout).toContain(`goppi task recover --project '${project}' --task ${taskId}`)
      const startsBefore = await ready.podStarts()
      const recovered = await cli([
        "recover",
        "--project",
        project,
        "--task",
        taskId,
        "--docker",
        ready.wrapper,
      ])
      expect(recovered.code, recovered.stderr).toBe(0)
      // Recovery may start only the read-only ledger collector, never the gateway or a candidate.
      expect(await ready.podStarts()).toBe(startsBefore)
      expect(JSON.parse(recovered.stdout)).toMatchObject({
        operation: "recover",
        execution: "recovered",
        execution_gate: "attempt_recorded",
        outcome: "outcome_unknown_after_start",
        cleanup: "removed",
        agent_execution: "pi_process_receipt_only",
        model_execution: "not_performed_fixture_provider",
      })
      await expectNoPodResources(ready.policy.attempt_id)
      expect(await ready.counts()).toEqual({ probe: 1, candidateCreate: 1, candidateStart: 1 })
      expect(await readTaskWorldTask(project, taskId)).toMatchObject({
        execution_gate: "attempt_recorded",
        attempt_outcome: "outcome_unknown_after_start",
        next_action: "inspect_attempt_result",
      })
    }, 300_000)
  },
)
