import { afterAll, afterEach, describe, expect, it, vi } from "vitest"

// A later build whose fixture-form gateway template differs. Historical journal reads must use
// the frozen profile owner rather than this current facade; policy binding still uses the live form.
const drift = vi.hoisted(() => ({ active: false }))
vi.mock("../../src/runtime/task-world-pi-gateway-source.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/runtime/task-world-pi-gateway-source.js")>()
  return {
    ...actual,
    taskWorldPiGatewaySource: (input: Parameters<typeof actual.taskWorldPiGatewaySource>[0]) => {
      const source = actual.taskWorldPiGatewaySource(input)
      return drift.active
        ? `${source}\n// a later ${input.fixture === undefined ? "live" : "fixture"} template`
        : source
    },
  }
})

import { inspectTaskWorldExecutionReadiness } from "../../src/application/task-world/execution-preflight.js"
import { runTaskWorldPiAttempt } from "../../src/application/task-world/execution-run.js"
import { readTaskWorldTask } from "../../src/application/task-world/task-service.js"
import { openDockerAttemptReader } from "../../src/runtime/docker-store.js"
import {
  taskWorldPiGatewaySource,
  taskWorldPiGatewaySourceDigest,
} from "../../src/runtime/task-world-pi-gateway-source.js"
import {
  cleanupExecutionFixtures,
  cli,
  disposeExecutionSnapshot,
  expectOneTaskResult,
  grantFor,
  killedOwnerAttempt,
  podStarts,
  snapshotPolicy,
} from "./execution-run-fixture.js"

const describeFlow =
  process.platform === "win32" || process.getuid?.() === 0 || process.getgid?.() === 0
    ? describe.skip
    : describe

afterEach(async () => {
  drift.active = false
  await cleanupExecutionFixtures()
})
afterAll(disposeExecutionSnapshot)

describeFlow("execution evidence written by a build with another gateway template", () => {
  it("shows an unusable unstarted policy as unverifiable instead of failing the read", async () => {
    const ready = await snapshotPolicy()
    const project = ready.fixture.projectRoot
    const taskId = ready.fixture.taskId
    drift.active = true
    const view = await readTaskWorldTask(project, taskId)
    expect(view).toMatchObject({
      execution_gate: "execution_evidence_invalid",
      policy_attempt: "unknown",
      agent_execution: "unknown",
      model_execution: "unknown",
      attempt_outcome: null,
      missing: [
        "content_review",
        "independent_acceptance",
        "execution_policy",
        "workspace_integrity",
      ],
      next_action: "preserve_evidence",
    })
    const shown = await cli(["show", "--project", project, "--task", taskId])
    expect(shown.code).toBe(0)
    expect(shown.stdout).toBe(`${JSON.stringify(view)}\n`)
    // The unverifiable gate is one of the ten states every surface reads alike.
    const result = await expectOneTaskResult(project, taskId)
    expect(result.view).toEqual(view)
    expect(result.attempt).toMatchObject({
      attempt_id: ready.policy.attempt_id,
      provider: null,
      cleanup: "unknown",
      delta: { status: "unavailable", changed_paths: [] },
      ledger: { status: "unavailable" },
    })
    expect(
      (await cli(["show", "--project", project, "--task", taskId, "--human"])).stdout,
    ).toContain("could not be verified against this task and this build")
    // Nothing can start from it: the preclaim check and the run refuse before any claim.
    const grant = grantFor(ready.policy)
    expect(await inspectTaskWorldExecutionReadiness(ready.request(grant))).toMatchObject({
      refusals: ["execution_evidence_invalid"],
    })
    expect(await runTaskWorldPiAttempt(ready.request(grant))).toMatchObject({
      execution: "not_called",
      refusals: ["execution_evidence_invalid"],
      execution_gate: "execution_evidence_invalid",
    })
    expect(
      JSON.parse((await cli(["recover", "--project", project, "--task", taskId])).stdout),
    ).toMatchObject({ execution: "not_called", refusals: ["attempt_not_journaled"] })
  }, 120_000)

  it("still guides and performs recovery of a journaled attempt from its policy record", async () => {
    const ready = await snapshotPolicy({ collector: "ok" })
    await ready.fake.configure({ ledger: "", killParentOnCandidateStart: true })
    await killedOwnerAttempt(ready)
    const project = ready.fixture.projectRoot
    const taskId = ready.fixture.taskId
    const before = await readTaskWorldTask(project, taskId)
    const beforeResult = await expectOneTaskResult(project, taskId)
    expect(beforeResult.view).toEqual(before)
    const snapshot = await (await openDockerAttemptReader(project)).inspect(ready.policy.attempt_id)
    if (snapshot?.reservation.schema !== "goppi.docker_attempt_reservation.v5")
      throw new Error("fixture did not write a v5 reservation")
    const request = snapshot.reservation.request
    drift.active = true
    const driftedSource = taskWorldPiGatewaySource({
      taskId: request.task_id,
      attemptId: request.attempt_id,
      model: request.model,
      candidateUid: request.candidate.user.uid,
      maxRequests: request.gateway.max_requests,
      maxRequestBytes: request.gateway.max_request_bytes,
      maxOutputTokens: request.gateway.max_output_tokens,
      deadlineMs: request.gateway.deadline_ms,
      fixture: request.gateway.fixture,
    })
    expect(taskWorldPiGatewaySourceDigest(driftedSource)).not.toBe(request.gateway.source_digest)
    const stuck = await readTaskWorldTask(project, taskId)
    expect(stuck).toEqual(before)
    const shown = await cli(["show", "--project", project, "--task", taskId])
    expect(shown.stdout).toBe(`${JSON.stringify(stuck)}\n`)
    expect(await expectOneTaskResult(project, taskId)).toEqual(beforeResult)
    const startsBefore = podStarts(await ready.fake.calls())
    const recovered = await cli([
      "recover",
      "--project",
      project,
      "--task",
      taskId,
      "--docker",
      ready.fake.executable,
    ])
    expect(recovered.code, recovered.stderr).toBe(0)
    expect(JSON.parse(recovered.stdout)).toMatchObject({
      execution: "recovered",
      execution_gate: "attempt_recorded",
      outcome: "outcome_unknown_after_start",
      cleanup: "retained_for_operator",
    })
    expect(podStarts(await ready.fake.calls())).toBe(startsBefore)
    const finished = await readTaskWorldTask(project, taskId)
    expect(finished).toMatchObject({
      execution_gate: "attempt_recorded",
      next_action: "inspect_attempt_result",
    })
    expect((await expectOneTaskResult(project, taskId)).view).toEqual(finished)
  }, 120_000)
})
