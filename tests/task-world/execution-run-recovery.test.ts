import { statSync } from "node:fs"
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

import { afterAll, afterEach, describe, expect, it, vi } from "vitest"
import { readTaskWorldExecutionAttempt } from "../../src/application/task-world/execution-attempt.js"
import { runTaskWorldPiAttempt } from "../../src/application/task-world/execution-run.js"
import { readTaskWorldTask } from "../../src/application/task-world/task-service.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import {
  hasDockerAttemptState,
  openDockerAttemptReader,
  PROCESS_PID_NAMESPACE_IDENTITY,
} from "../../src/runtime/docker-store.js"
import { rebindDockerOwnerScopeFixture } from "../runtime/docker-owner-scope-fixture.js"
import { HOST_TEMPORARY_ROOT } from "../support/host-temporary-root.mjs"
import {
  candidateCreates,
  cleanupExecutionFixtures,
  cli,
  disposeExecutionSnapshot,
  expectOneTaskResult,
  freshDirectory,
  grantFor,
  killedOwnerAttempt,
  PI_IMAGE,
  podStarts,
  readyPolicy,
  recordedAttempt,
  registerExecutionRoot,
  snapshotPolicy,
} from "./execution-run-fixture.js"

// The v5 request needs a nonzero candidate UID and GID; the fake flow needs POSIX ownership.
const describeFlow =
  process.platform === "win32" || process.getuid?.() === 0 || process.getgid?.() === 0
    ? describe.skip
    : describe
const FORBIDDEN_RECOVERY_CLAIMS =
  /approved|authenticated|authorized|cleanup_authority|original_owner|recovery_authority|single_writer|spending_(?:ceased|stopped)/iu
afterEach(async () => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  await cleanupExecutionFixtures()
})
afterAll(disposeExecutionSnapshot)

// One of two files of the fake Docker execution flow, with execution-run, kept apart so Vitest's
// shards can run them at once (docs/LOCAL_CI.md). Here: recovery, the pod cleanup past invalid
// records, what the claim refuses after it, a claim left to a person, and task recover's
// arguments.
describeFlow("task-world execution preclaim check and run against a fake Docker CLI", () => {
  it.skipIf(process.platform !== "darwin")(
    "does not offer v5 recovery without the verified attempt owner namespace",
    async () => {
      const ready = await readyPolicy({ collector: "ok", killParentOnCandidateStart: true })
      await ready.fake.configure({ ledger: "" })
      await killedOwnerAttempt(ready)
      await rm(join(ready.journal, ready.policy.attempt_id, "01-owner-pid-namespace.json"))

      expect(
        await readTaskWorldTask(ready.fixture.projectRoot, ready.fixture.taskId),
      ).toMatchObject({
        execution_gate: "execution_evidence_invalid",
        next_action: "preserve_evidence",
      })
      const before = await ready.fake.calls()
      const recovery = await cli([
        "recover",
        "--project",
        ready.fixture.projectRoot,
        "--task",
        ready.fixture.taskId,
        "--docker",
        ready.fake.executable,
      ])
      expect(recovery.code).toBe(3)
      expect(JSON.parse(recovery.stdout)).toMatchObject({
        operation: "recover",
        execution: "not_called",
        refusals: ["execution_evidence_invalid"],
      })
      expect(await ready.fake.calls()).toEqual(before)
    },
    120_000,
  )

  it("recovers only an unfinished attempt whose owner PID is gone on this host", async () => {
    const ready = await recordedAttempt()
    const project = ready.fixture.projectRoot
    const taskId = ready.fixture.taskId
    const journal = join(ready.journal, ready.policy.attempt_id)
    const recover = () =>
      cli(["recover", "--project", project, "--task", taskId, "--docker", ready.fake.executable])
    // Without its derived delta the attempt is unfinished. This process is its recorded owner, so
    // the view waits and recovery refuses instead of racing a live owner's cleanup.
    await rm(join(journal, "60-task-world-pi-observation.json"))
    expect(await readTaskWorldTask(project, taskId)).toMatchObject({
      execution_gate: "attempt_in_progress",
      attempt_outcome: "completed",
      next_action: "wait_for_attempt",
    })
    const liveJournalState = await captureJournalState(journal)
    const liveDockerCalls = await ready.fake.calls()
    const liveAttemptState = await readTaskWorldExecutionAttempt(project, taskId)
    const startsBefore = podStarts(await ready.fake.calls())
    const alive = await recover()
    expect(alive.code).toBe(3)
    const aliveJson = JSON.parse(alive.stdout) as Record<string, unknown>
    expect(aliveJson).toEqual(
      expectedRecoveryDenial(taskId, liveAttemptState, "attempt_owner_alive"),
    )
    expect(alive.stderr).toBe("")
    expect(alive.stdout).not.toMatch(FORBIDDEN_RECOVERY_CLAIMS)
    expect(await captureJournalState(journal)).toEqual(liveJournalState)
    expect(await ready.fake.calls()).toEqual(liveDockerCalls)
    // An owner recorded on another host cannot be observed here: the view and recovery defer.
    const reservationPath = join(journal, "00-reserved.json")
    const original = await readFile(reservationPath, "utf8")
    const reservation = JSON.parse(original) as Record<string, unknown>
    const foreignOwnerCanary = "foreign-owner-private-canary.invalid"
    await writeBoundReservationOwner(reservationPath, reservation, {
      hostname: foreignOwnerCanary,
    })
    expect(await readTaskWorldTask(project, taskId)).toMatchObject({
      execution_gate: "attempt_owner_other_host",
      next_action: "recover_on_owner_host",
    })
    const foreignJournalState = await captureJournalState(journal)
    const foreignDockerCalls = await ready.fake.calls()
    const foreignAttemptState = await readTaskWorldExecutionAttempt(project, taskId)
    const foreign = await recover()
    expect(foreign.code).toBe(3)
    const foreignJson = JSON.parse(foreign.stdout) as Record<string, unknown>
    expect(foreignJson).toEqual(
      expectedRecoveryDenial(taskId, foreignAttemptState, "attempt_owner_other_host"),
    )
    expect(foreign.stderr).toBe("")
    expect(foreign.stdout).not.toContain(foreignOwnerCanary)
    expect(foreign.stdout).not.toMatch(FORBIDDEN_RECOVERY_CLAIMS)
    expect(await captureJournalState(journal)).toEqual(foreignJournalState)
    expect(await ready.fake.calls()).toEqual(foreignDockerCalls)
    const foreignHuman = await cli(["recover", "--project", project, "--task", taskId, "--human"])
    expect(foreignHuman).toEqual({
      code: 3,
      stdout: `Task ${taskId}: attempt ${ready.policy.attempt_id} is unfinished and its owner was recorded on another host, so nothing was stopped here. Recover it on that host.\n`,
      stderr: "",
    })
    expect(foreignHuman.stdout).not.toContain(foreignOwnerCanary)
    expect(foreignHuman.stdout).not.toMatch(FORBIDDEN_RECOVERY_CLAIMS)
    expect(await captureJournalState(journal)).toEqual(foreignJournalState)
    expect(await ready.fake.calls()).toEqual(foreignDockerCalls)
    // Only a this-host owner whose PID no longer exists sends recovery, which derives the delta.
    await writeBoundReservationOwner(reservationPath, reservation, { pid: 2_147_483_647 })
    expect(await readTaskWorldTask(project, taskId)).toMatchObject({
      execution_gate: "attempt_recovery_needed",
      attempt_outcome: "completed",
      next_action: "recover_attempt",
    })
    const recovered = await recover()
    expect(recovered.code).toBe(0)
    expect(JSON.parse(recovered.stdout)).toMatchObject({
      execution: "recorded",
      execution_gate: "attempt_recorded",
      outcome: "completed",
      delta: { status: "unattributed_workspace_delta", changed_paths: ["src/state.js"] },
    })
    expect(podStarts(await ready.fake.calls())).toBe(startsBefore)
    const recoveryReservationBytes = await readFile(
      join(journal, "recovery-00000000-reserved.json"),
      "utf8",
    )
    const recoveryReleaseBytes = await readFile(
      join(journal, "recovery-00000000-released.json"),
      "utf8",
    )
    const recoveryReservation = JSON.parse(recoveryReservationBytes) as Record<string, unknown>
    const recoveryRelease = JSON.parse(recoveryReleaseBytes) as Record<string, unknown>
    expect(recoveryReservation).toMatchObject({
      schema: "goppi.docker_recovery_reservation.v2",
      generation: 0,
      pid_namespace_identity: PROCESS_PID_NAMESPACE_IDENTITY,
    })
    expect(recoveryRelease).toEqual({
      schema: "goppi.docker_recovery_release.v1",
      generation: 0,
      owner_instance_id: (recoveryReservation["owner"] as { instance_id: string }).instance_id,
    })
    const recoveryOwner = recoveryReservation["owner"] as {
      hostname: string
      instance_id: string
      pid: number
    }
    expect(recoveryReservationBytes).toBe(
      `{"generation":0,"owner":{"hostname":${JSON.stringify(recoveryOwner.hostname)},"instance_id":${JSON.stringify(recoveryOwner.instance_id)},"pid":${recoveryOwner.pid}},"pid_namespace_identity":${JSON.stringify(PROCESS_PID_NAMESPACE_IDENTITY)},"schema":"goppi.docker_recovery_reservation.v2"}\n`,
    )
    expect(recoveryReleaseBytes).toBe(
      `{"generation":0,"owner_instance_id":${JSON.stringify(recoveryOwner.instance_id)},"schema":"goppi.docker_recovery_release.v1"}\n`,
    )
  }, 120_000)

  it("tells whether a recovery left the stop unconfirmed or only the records pending", async () => {
    const ready = await readyPolicy({ collector: "ok", killParentOnCandidateStart: true })
    await ready.fake.configure({ ledger: "" })
    await killedOwnerAttempt(ready)
    const project = ready.fixture.projectRoot
    const taskId = ready.fixture.taskId
    const recover = async (human = false) =>
      cli([
        "recover",
        "--project",
        project,
        "--task",
        taskId,
        "--docker",
        ready.fake.executable,
        ...(human ? ["--human"] : []),
      ])
    const startsBefore = podStarts(await ready.fake.calls())
    // The owner started the gateway (09) and died; its kill and removal now fail, so its end is
    // unconfirmed.
    await ready.fake.configure({ failKill: ["gateway"], failRemove: ["gateway"] })
    const unconfirmed = await recover()
    expect(unconfirmed.code).toBe(3)
    expect(JSON.parse(unconfirmed.stdout)).toMatchObject({
      execution: "unavailable",
      executor_code: "STOP_UNCONFIRMED",
      execution_gate: "attempt_recovery_needed",
    })
    const human = (await recover(true)).stdout
    expect(human).toContain("provider spending may continue")
    expect(human).toContain(
      "inspect the recorded Docker Engine for this attempt's ownership labels",
    )
    expect(human).toContain(
      "a unique exact-label renamed container may be stopped, but zero or multiple matches remain unresolved",
    )
    // Stopped and recorded as stopped, but its ledger cannot be collected yet.
    await ready.fake.configure({ failKill: [], failRemove: [], collector: "create_fail" })
    const pending = await recover()
    expect(pending.code).toBe(3)
    expect(JSON.parse(pending.stdout)).toMatchObject({
      execution: "unavailable",
      executor_code: "CONCLUSION_PENDING",
      execution_gate: "attempt_recovery_needed",
    })
    expect((await recover(true)).stdout).toContain("its records are not complete")
    await ready.fake.configure({ collector: "ok" })
    const recovered = await recover()
    expect(recovered.code).toBe(0)
    expect(JSON.parse(recovered.stdout)).toMatchObject({
      execution: "recovered",
      execution_gate: "attempt_recorded",
      outcome: "outcome_unknown_after_start",
    })
    expect(podStarts(await ready.fake.calls())).toBe(startsBefore)
  }, 180_000)

  it("recovers from the task's presence alone, past an unrelated invalid calibration record", async () => {
    const ready = await readyPolicy({ collector: "ok", killParentOnCandidateStart: true })
    await ready.fake.configure({ ledger: "" })
    await killedOwnerAttempt(ready)
    const project = ready.fixture.projectRoot
    const taskId = ready.fixture.taskId
    const result = join(
      project,
      ".goppi/task-world-tests",
      taskId,
      ready.fixture.testId,
      "50-calibration-result.json",
    )
    await rm(result)
    await writeFile(result, "{}\n", { mode: 0o600 })
    expect(await readTaskWorldTask(project, taskId)).toMatchObject({
      independent_acceptance: "calibration_unknown",
      readiness: "blocked",
      next_action: "recover_attempt",
    })
    const shown = await cli(["show", "--project", project, "--task", taskId])
    expect(shown.code, shown.stderr).toBe(0)
    expect(JSON.parse(shown.stdout)).toMatchObject({
      independent_acceptance: "calibration_unknown",
      readiness: "blocked",
    })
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
    })
  }, 120_000)

  it.each(["35-execution-grant.json", "40-execution-claim.json"])(
    "cleans the same-host pod past an invalid %s without promoting public evidence",
    async (artifact) => {
      const ready = await readyPolicy({ collector: "ok", killParentOnCandidateStart: true })
      await ready.fake.configure({ ledger: "" })
      await killedOwnerAttempt(ready)
      const project = ready.fixture.projectRoot
      const taskId = ready.fixture.taskId
      const taskDirectory = join(project, ".goppi/task-world-tasks", taskId)
      await writeFile(join(taskDirectory, artifact), "{}\n", { mode: 0o600 })
      const invalid = {
        execution_gate: "execution_evidence_invalid",
        patch_receipt: "unknown",
        acceptance_run: "unknown",
        next_action: "preserve_evidence",
      }
      expect(await readTaskWorldTask(project, taskId)).toMatchObject(invalid)
      expect(await expectOneTaskResult(project, taskId)).toMatchObject({
        view: invalid,
        attempt: {
          cleanup: "unknown",
        },
      })
      const starts = podStarts(await ready.fake.calls())

      await cli([
        "recover",
        "--project",
        project,
        "--task",
        taskId,
        "--docker",
        ready.fake.executable,
      ])

      // The started gateway's empty ledger cannot vouch for its exchange. Recovery stops both
      // workloads and keeps the volume for operator evidence, even when the task record is invalid.
      expect(
        (await (await openDockerAttemptReader(project)).inspect(ready.policy.attempt_id))?.cleanup,
      ).toBe("retained_for_operator")
      expect(podStarts(await ready.fake.calls())).toBe(starts)
      expect(await readTaskWorldTask(project, taskId)).toMatchObject(invalid)
      expect(await expectOneTaskResult(project, taskId)).toMatchObject({
        view: invalid,
        attempt: {
          cleanup: "unknown",
        },
      })
    },
    180_000,
  )

  it("refuses after the claim to adopt a prepared copy or to use a root changed since the check", async () => {
    for (const change of ["copy", "root"] as const) {
      const ready = await (change === "copy" ? snapshotPolicy : readyPolicy)({ collector: "ok" })
      const attempt = join(ready.attemptRoot, ready.policy.attempt_id)
      // The probe runs after the preclaim input checks, so this change lands between them and
      // the claim; the run must notice it after claiming.
      await ready.fake.configure({
        probeStartHook:
          change === "copy"
            ? { mkdir: attempt }
            : { chmod: { path: ready.attemptRoot, mode: 0o755 } },
      })
      expect(await runTaskWorldPiAttempt(ready.request(grantFor(ready.policy)))).toMatchObject({
        execution: "inputs_unavailable",
        refusals: [change === "copy" ? "attempt_conflict" : "attempt_root_invalid"],
        execution_gate: "grant_claimed_not_started",
        policy_attempt: "consumed",
      })
      expect(candidateCreates(await ready.fake.calls())).toBe(0)
      expect(await hasDockerAttemptState(ready.fixture.projectRoot, ready.policy.attempt_id)).toBe(
        false,
      )
      if (change === "copy") expect(await readdir(attempt)).toEqual([])
      else await chmod(ready.attemptRoot, 0o700)
    }
  }, 180_000)

  it("leaves a claim whose attempt never reached Docker to a person, not to waiting", async () => {
    // The fifth Pi image inspection is the owner's own, after the claim and before reservation.
    const ready = await snapshotPolicy({
      missingImageAfter: { reference: PI_IMAGE, inspections: 4 },
    })
    const grant = grantFor(ready.policy)
    expect(await runTaskWorldPiAttempt(ready.request(grant))).toMatchObject({
      execution: "unavailable",
      executor_code: "IMAGE_UNAVAILABLE",
      execution_gate: "grant_claimed_not_started",
      policy_attempt: "consumed",
      agent_execution: "not_started",
      model_execution: "not_started",
    })
    const project = ready.fixture.projectRoot
    const taskId = ready.fixture.taskId
    expect(await hasDockerAttemptState(project, ready.policy.attempt_id)).toBe(false)
    expect(await readTaskWorldTask(project, taskId)).toMatchObject({
      execution_gate: "grant_claimed_not_started",
      next_action: "resolve_unstarted_claim",
    })
    expect(
      (await cli(["show", "--project", project, "--task", taskId, "--human"])).stdout,
    ).toContain("a person must decide")
    expect(
      JSON.parse((await cli(["recover", "--project", project, "--task", taskId])).stdout),
    ).toMatchObject({ execution: "not_called", refusals: ["attempt_not_journaled"] })
    await ready.fake.configure({ missingImageAfter: { reference: PI_IMAGE, inspections: 1_000 } })
    expect(await runTaskWorldPiAttempt(ready.request(grant))).toMatchObject({
      execution: "not_called",
      refusals: ["grant_already_claimed"],
    })
    expect(candidateCreates(await ready.fake.calls())).toBe(0)
  }, 120_000)
})
it("parses task recover strictly and reports an unknown task like show does", async () => {
  const root = await mkdtemp(join(HOST_TEMPORARY_ROOT, "goppi-a3-e2-cli-"))
  registerExecutionRoot(root)
  const project = await freshDirectory(root, "project")
  const taskId = `task-${"e".repeat(32)}`
  for (const argv of [
    ["show", "--project", project, "--task", taskId, "--docker", "docker"],
    ["recover", "--project", project],
    ["recover", "--project", project, "--task", taskId, "--include", "src/"],
  ])
    expect(await cli(argv)).toMatchObject({ code: 3, stdout: "" })
  const human = await cli(["recover", "--project", project, "--task", taskId, "--human"])
  expect(human).toMatchObject({ code: 3, stdout: "" })
  expect(human.stderr).toContain("No task")
  const json = await cli(["recover", "--project", project, "--task", taskId])
  expect(json).toMatchObject({ code: 3, stdout: "" })
  expect(JSON.parse(json.stderr)).toMatchObject({ error: { code: "task_not_found" } })
  expect(await readdir(project)).toEqual([])
})
function expectedRecoveryDenial(
  taskId: string,
  state: Awaited<ReturnType<typeof readTaskWorldExecutionAttempt>>,
  refusal: "attempt_owner_alive" | "attempt_owner_other_host",
): Record<string, unknown> {
  return {
    schema: "goppi.task_world_pi_attempt_result.v1",
    operation: "recover",
    task_id: taskId,
    attempt_id: state.attempt_id,
    provider: state.provider,
    execution_gate: state.gate,
    refusals: [refusal],
    execution: "not_called",
    executor_code: null,
    outcome: state.outcome,
    exit_code: state.exit_code,
    binding_check: state.binding_check,
    cleanup: state.cleanup,
    delta: state.delta,
    ledger: state.ledger,
    policy_attempt: state.policy_attempt,
    agent_execution: state.agent_execution,
    model_execution: state.model_execution,
    attribution: "unattributed",
    patch_receipt: state.patch_receipt,
    acceptance_run: state.acceptance_run,
  }
}
async function captureJournalState(directory: string): Promise<unknown> {
  const directoryStats = statSync(directory, { bigint: true })
  const state = []
  for (const entry of (await readdir(directory)).sort()) {
    const path = join(directory, entry)
    const stats = statSync(path, { bigint: true })
    state.push({
      entry,
      dev: stats.dev.toString(),
      ino: stats.ino.toString(),
      mode: stats.mode.toString(),
      nlink: stats.nlink.toString(),
      size: stats.size.toString(),
      mtime_ns: stats.mtimeNs.toString(),
      ctime_ns: stats.ctimeNs.toString(),
      bytes: await readFile(path, "utf8"),
    })
  }
  return {
    directory: {
      dev: directoryStats.dev.toString(),
      ino: directoryStats.ino.toString(),
      mode: directoryStats.mode.toString(),
      nlink: directoryStats.nlink.toString(),
      mtime_ns: directoryStats.mtimeNs.toString(),
      ctime_ns: directoryStats.ctimeNs.toString(),
    },
    entries: state,
  }
}
async function writeBoundReservationOwner(
  path: string,
  stored: Readonly<Record<string, unknown>>,
  change: Readonly<{ pid?: number; hostname?: string }>,
): Promise<void> {
  const previousReservationText = await readFile(path, "utf8")
  if (stored["schema"] !== "goppi.docker_attempt_reservation_bound.v1")
    throw new Error("expected bound Docker reservation")
  const reservation = stored["reservation"] as Record<string, unknown>
  const payload = {
    schema: stored["schema"],
    reservation: {
      ...reservation,
      owner: { ...(reservation["owner"] as object), ...change },
    },
    daemon_binding: stored["daemon_binding"],
  }
  await writeFile(
    path,
    `${canonicalJson({
      ...payload,
      content_digest: calculateLengthPrefixedSha256([
        "goppi:docker-attempt-reservation-bound:v1",
        canonicalJson(payload),
      ]),
    })}\n`,
    { mode: 0o600 },
  )
  await rebindDockerOwnerScopeFixture(dirname(path), previousReservationText)
}
