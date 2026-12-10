import { existsSync } from "node:fs"
import { appendFile, chmod, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { afterAll, afterEach, describe, expect, it, vi } from "vitest"
import { evaluateTaskWorldPiAttempt } from "../../src/application/task-world/attempt-evaluation.js"
import { inspectTaskWorldExecutionReadiness } from "../../src/application/task-world/execution-preflight.js"
import { runTaskWorldPiAttempt } from "../../src/application/task-world/execution-run.js"
import { readTaskWorldTask } from "../../src/application/task-world/task-service.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import { calculateLengthPrefixedSha256 } from "../../src/content-addressing/length-prefixed-sha256.js"
import {
  openDockerAttemptReader,
  sealTaskWorldPiAttemptObservation,
} from "../../src/runtime/docker-store.js"
import {
  acceptanceCreates,
  attemptConfig,
  type Evaluation,
  evaluation,
  PENDING,
  ranAttempt,
} from "./attempt-evaluation-fixture.js"
import {
  candidateCreates,
  cleanupExecutionFixtures,
  cli,
  disposeExecutionSnapshot,
  expectNoGrantOrClaim,
  expectOneTaskResult,
  grantFor,
  killedOwnerAttempt,
  ledgerFor,
  mcpGetTask,
  mcpSubject,
  type ReadyPolicy,
  readyPolicy,
  snapshotPolicy,
  snapshotTask,
} from "./execution-run-fixture.js"

// The provider credentials this build's one profile's gateway holds, none, unless a test stands
// in a later profile whose gateway holds a provider key.
const profile = vi.hoisted(() => ({ gatewayCredentials: null as readonly string[] | null }))
vi.mock("../../src/runtime/docker-contracts.js", async (importOriginal) => {
  const contracts = await importOriginal<typeof import("../../src/runtime/docker-contracts.js")>()
  return {
    ...contracts,
    taskWorldPiGatewayCredentialNames: (name: string) =>
      profile.gatewayCredentials ?? contracts.taskWorldPiGatewayCredentialNames(name),
  }
})

// The v5 request needs a nonzero candidate UID and GID; the fake flow needs POSIX ownership.
const describeFlow =
  process.platform === "win32" || process.getuid?.() === 0 || process.getgid?.() === 0
    ? describe.skip
    : describe

afterEach(async () => {
  profile.gatewayCredentials = null
  await cleanupExecutionFixtures()
})
afterAll(disposeExecutionSnapshot)

// One of five fake Docker attempt evaluation files, with attempt-evaluation,
// attempt-evaluation-unreadable, attempt-evaluation-acceptance-runs and
// attempt-evaluation-candidate-output, kept apart so Vitest's shards can run them at once
// (docs/LOCAL_CI.md). This one never seals, or refuses to.
describeFlow("sealing a fixture attempt's patch and running its sealed test (fake Docker)", () => {
  it.each([
    { name: "a nonzero exit", config: { candidateExit: 1 }, reason: "attempt_exit_nonzero" },
    {
      name: "a write outside the allowed paths",
      config: { candidateFiles: { "src/other.js": "export {}\n" } },
      reason: "scope_violation",
    },
    {
      name: "a ledger the collector rejects",
      config: { collector: "unsupported" as const },
      reason: "cleanup_not_removed",
    },
  ])(
    "never seals an attempt with $name",
    async ({ config, reason }) => {
      const attempt = await ranAttempt(await snapshotPolicy({ ...attemptConfig({}), ...config }))
      expect(await attempt.evaluate()).toMatchObject({
        execution_gate: "attempt_recorded",
        patch_receipt: "not_eligible",
        acceptance_run: "not_applicable",
        reason_code: reason,
        refusals: ["attempt_not_eligible"],
        next_action: "inspect_attempt_result",
      })
      expect(existsSync(attempt.sealPath)).toBe(false)
      expect(acceptanceCreates(await attempt.fake.calls())).toBe(0)
      expect(await readTaskWorldTask(attempt.project, attempt.taskId)).toMatchObject({
        patch_receipt: "not_eligible",
        next_action: "inspect_attempt_result",
      })
    },
    180_000,
  )

  it("reads a bounded over-limit observation without offering a patch seal", async () => {
    const attempt = await ranAttempt(
      await snapshotPolicy(attemptConfig({ "src/state.js": PENDING })),
    )
    const reader = await openDockerAttemptReader(attempt.project)
    const snapshot = await reader.inspect(attempt.policy.attempt_id)
    if (snapshot?.reservation.schema !== "goppi.docker_attempt_reservation.v5")
      throw new Error("fixture attempt has no v5 reservation")
    const base = snapshot.reservation.request.workspace.base_files
    const scan = [
      ...base,
      ...Array.from({ length: 5_101 }, (_unused, index) => ({
        path: `src/generated-${index.toString().padStart(4, "0")}.js`,
        mode: "100644" as const,
        sha256: `sha256:${"e".repeat(64)}`,
        size_bytes: 1,
      })),
    ]
    // The full scan is synthetic here. The v2 count remains a writer claim, while its witness
    // is checked against the reserved base and policy by the same reader every host uses.
    const observation = sealTaskWorldPiAttemptObservation(snapshot, {
      identity: snapshot.reservation.request.workspace.identity,
      scan,
    })
    expect(observation.schema).toBe("goppi.task_world_pi_attempt_observation.v2")
    await writeFile(
      join(
        attempt.project,
        ".goppi/docker-attempts",
        attempt.policy.attempt_id,
        "60-task-world-pi-observation.json",
      ),
      `${canonicalJson(observation)}\n`,
      { mode: 0o600 },
    )
    const result = await expectOneTaskResult(attempt.project, attempt.taskId)
    expect(result).toMatchObject({
      view: { execution_gate: "attempt_recorded", patch_receipt: "not_eligible" },
      attempt: {
        reason_code: "scope_violation",
        delta: {
          status: "unavailable",
          scope: "scope_violation",
          changed_paths: [],
          scope_violations: ["src/generated-0000.js"],
        },
      },
    })
    expect(
      mcpSubject((await mcpGetTask(attempt.project, attempt.taskId)).structuredContent),
    ).toEqual(result)
    expect(await attempt.evaluate()).toMatchObject({
      patch_receipt: "not_eligible",
      reason_code: "scope_violation",
      refusals: ["attempt_not_eligible"],
    })
    expect(existsSync(attempt.sealPath)).toBe(false)
    expect(acceptanceCreates(await attempt.fake.calls())).toBe(0)

    const firstAdded = scan[base.length]
    if (firstAdded === undefined) throw new Error("missing first changed path")
    const template = sealTaskWorldPiAttemptObservation(snapshot, {
      identity: snapshot.reservation.request.workspace.identity,
      scan: [...base, firstAdded],
    })
    if (template.schema !== "goppi.task_world_pi_attempt_observation.v1")
      throw new Error("one changed path should be v1")
    const changes = scan.slice(base.length).map((file) => ({
      path: file.path,
      operation: "add" as const,
      before: null,
      after: { mode: file.mode, sha256: file.sha256, size_bytes: file.size_bytes },
    }))
    const { content_digest: _digest, ...templatePayload } = template
    const legacyPayload = {
      ...templatePayload,
      changes,
      scope_violations: changes.map((change) => change.path),
    }
    const legacy = {
      ...legacyPayload,
      content_digest: calculateLengthPrefixedSha256([
        "goppi:task-world-pi-attempt-observation:v1",
        canonicalJson(legacyPayload),
      ]),
    }
    await writeFile(
      join(
        attempt.project,
        ".goppi/docker-attempts",
        attempt.policy.attempt_id,
        "60-task-world-pi-observation.json",
      ),
      `${canonicalJson(legacy)}\n`,
      { mode: 0o600 },
    )
    expect(await reader.readTaskWorldPiObservation(attempt.policy.attempt_id)).toEqual(legacy)
    expect(await expectOneTaskResult(attempt.project, attempt.taskId)).toMatchObject({
      view: { execution_gate: "attempt_recorded", patch_receipt: "not_eligible" },
      attempt: {
        reason_code: "scope_violation",
        delta: {
          status: "unavailable",
          changed_paths: [],
          scope_violations: ["src/generated-0000.js"],
        },
      },
    })
  }, 180_000)

  it("refuses before any seal while no attempt has concluded, taking or consuming no grant", async () => {
    const task = await snapshotTask()
    expect(
      await evaluateTaskWorldPiAttempt({
        project_root: task.fixture.projectRoot,
        task_id: task.fixture.taskId,
        workspace_root: task.fixture.calibrationRoot,
        docker_executable: task.fake.executable,
      }),
    ).toMatchObject({
      execution_gate: "not_prepared",
      patch_receipt: "not_applicable",
      refusals: ["policy_missing"],
      next_action: "show_task",
    })
    const prepared = await readyPolicy({ collector: "ok", killParentOnCandidateStart: true })
    await prepared.fake.configure({ ledger: "" })
    expect(await evaluation(prepared).evaluate()).toMatchObject({
      execution_gate: "policy_prepared",
      refusals: ["attempt_not_recorded"],
    })
    await expectNoGrantOrClaim(prepared)
    // A partial run is recovered as an outcome without a completed exit and never sealed.
    await killedOwnerAttempt(prepared)
    const unfinished = evaluation(prepared)
    expect(await unfinished.evaluate()).toMatchObject({
      execution_gate: "attempt_recovery_needed",
      patch_receipt: "not_applicable",
      refusals: ["attempt_not_recorded"],
    })
    const recovered = await cli([
      "recover",
      "--project",
      unfinished.project,
      "--task",
      unfinished.taskId,
      "--docker",
      prepared.fake.executable,
    ])
    expect(JSON.parse(recovered.stdout)).toMatchObject({
      outcome: "outcome_unknown_after_start",
      patch_receipt: "not_eligible",
      acceptance_run: "not_applicable",
    })
    expect(await unfinished.evaluate()).toMatchObject({
      patch_receipt: "not_eligible",
      reason_code: "cleanup_not_removed",
      refusals: ["attempt_not_eligible"],
    })
    expect(existsSync(unfinished.sealPath)).toBe(false)
    expect(acceptanceCreates(await prepared.fake.calls())).toBe(0)
  }, 180_000)

  it.each([
    {
      name: "a sealing outcome",
      path: (ready: ReadyPolicy) =>
        join(
          ready.fixture.projectRoot,
          ".goppi/task-world-tasks",
          ready.fixture.taskId,
          "50-patch-seal.json",
        ),
    },
    {
      name: "an acceptance record",
      path: (ready: ReadyPolicy) =>
        join(
          ready.fixture.projectRoot,
          ".goppi/task-world-tests",
          ready.fixture.taskId,
          ready.fixture.testId,
          "60-attempt-acceptance.json",
        ),
    },
  ])(
    "treats $name stored before the attempt as unverifiable and never starts it",
    async ({ path }) => {
      const ready = await snapshotPolicy(attemptConfig({ "src/state.js": PENDING }))
      await writeFile(path(ready), "{}\n", { mode: 0o600 })
      expect(
        await readTaskWorldTask(ready.fixture.projectRoot, ready.fixture.taskId),
      ).toMatchObject({
        execution_gate: "execution_evidence_invalid",
        patch_receipt: "unknown",
        acceptance_run: "unknown",
        next_action: "preserve_evidence",
      })
      await ready.fake.configure({ ledger: ledgerFor(ready.policy) })
      const request = ready.request(grantFor(ready.policy))
      expect(await inspectTaskWorldExecutionReadiness(request)).toMatchObject({
        status: "refused",
        refusals: ["execution_evidence_invalid"],
        grant_consumed: false,
      })
      expect(await runTaskWorldPiAttempt(request)).toMatchObject({
        execution_gate: "execution_evidence_invalid",
        execution: "not_called",
        refusals: ["execution_evidence_invalid"],
      })
      await expectNoGrantOrClaim(ready)
      expect(candidateCreates(await ready.fake.calls())).toBe(0)
    },
    180_000,
  )

  it("treats a sealing outcome beside a claimed, unfinished attempt as unverifiable", async () => {
    const prepared = await snapshotPolicy({ collector: "ok", killParentOnCandidateCreate: true })
    await prepared.fake.configure({ ledger: "" })
    await killedOwnerAttempt(prepared)
    const unfinished = evaluation(prepared)
    expect(await readTaskWorldTask(unfinished.project, unfinished.taskId)).toMatchObject({
      execution_gate: "attempt_recovery_needed",
    })
    await writeFile(unfinished.sealPath, "{}\n", { mode: 0o600 })
    expect(await readTaskWorldTask(unfinished.project, unfinished.taskId)).toMatchObject({
      execution_gate: "execution_evidence_invalid",
      patch_receipt: "unknown",
      acceptance_run: "unknown",
      next_action: "preserve_evidence",
    })
    expect(await unfinished.evaluate()).toMatchObject({
      execution_gate: "execution_evidence_invalid",
      refusals: ["execution_evidence_invalid"],
    })
  }, 180_000)

  it.each([
    {
      reason: "attempt_copy_changed",
      change: (attempt: Evaluation) =>
        appendFile(join(attempt.attemptWorkspace, "src/state.js"), "// changed\n"),
      restore: (attempt: Evaluation) =>
        writeFile(join(attempt.attemptWorkspace, "src/state.js"), PENDING),
    },
    {
      reason: "unexpected_git_entry",
      change: (attempt: Evaluation) =>
        writeFile(join(attempt.attemptWorkspace, ".git/HEAD"), "ref: refs/heads/main\n"),
      restore: (attempt: Evaluation) => rm(join(attempt.attemptWorkspace, ".git/HEAD")),
    },
    {
      // The candidate controls the placeholder and `60` never reads it: one the evaluator cannot
      // open is a change, never a read to retry.
      reason: "unexpected_git_entry",
      change: (attempt: Evaluation) => chmod(join(attempt.attemptWorkspace, ".git"), 0o000),
      restore: (attempt: Evaluation) => chmod(join(attempt.attemptWorkspace, ".git"), 0o700),
    },
    {
      reason: "controls_changed",
      change: (attempt: Evaluation) => writeFile(join(attempt.controls, "extra.json"), "{}\n"),
      restore: (attempt: Evaluation) => rm(join(attempt.controls, "extra.json")),
    },
    {
      reason: "controls_changed",
      change: async (attempt: Evaluation) => {
        await chmod(join(attempt.controls, "models.json"), 0o644)
        await appendFile(join(attempt.controls, "models.json"), " ")
      },
      restore: async (attempt: Evaluation) => {
        const models = join(attempt.controls, "models.json")
        const text = await readFile(models, "utf8")
        await writeFile(models, text.slice(0, -1))
        await chmod(models, 0o444)
      },
    },
  ])(
    "records a refusal to seal after $reason and keeps it once restored",
    async (item) => {
      const attempt = await ranAttempt(
        await snapshotPolicy(attemptConfig({ "src/state.js": PENDING })),
      )
      await item.change(attempt)
      const refused = await attempt.evaluate()
      expect(refused, item.reason).toMatchObject({
        patch_receipt: "not_eligible",
        acceptance_run: "not_applicable",
        reason_code: item.reason,
        refusals: [item.reason],
        next_action: "preserve_evidence",
      })
      expect(await attempt.seal()).toBeNull()
      expect(await readTaskWorldTask(attempt.project, attempt.taskId)).toMatchObject({
        patch_receipt: "not_eligible",
        next_action: "preserve_evidence",
      })
      // The stopped evidence was observed to change; restoring it never makes the patch sealable.
      await item.restore(attempt)
      expect(await attempt.evaluate()).toEqual(refused)
      expect(acceptanceCreates(await attempt.fake.calls())).toBe(0)
      // The recorded refusal is the attempt's one sealing outcome: a seal can never join it.
      const outcome = await attempt.outcome()
      expect(outcome?.schema).toBe("goppi.task_world_patch_refusal.v1")
    },
    180_000,
  )
})
