import { existsSync } from "node:fs"
import { appendFile, chmod, readFile, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { afterAll, afterEach, describe, expect, it, vi } from "vitest"
import { evaluateTaskWorldPiAttempt } from "../../src/application/task-world/attempt-evaluation.js"
import { prepareTaskWorldExecutionPolicy } from "../../src/application/task-world/execution-policy.js"
import { readTaskWorldTask } from "../../src/application/task-world/task-service.js"
import {
  sealTaskWorldPatchRefusal,
  type TaskWorldAttemptEvaluationResult,
} from "../../src/contracts/task-world-attempt-evaluation.js"
import { openTaskWorldExecutionStore } from "../../src/runtime/task-world-execution-store.js"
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
  disposeExecutionSnapshot,
  FIXTURE_PROVIDER,
  freshDirectory,
  GATEWAY_IMAGE,
  ledgerFor,
  PI_IMAGE,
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
// attempt-evaluation-refusals, attempt-evaluation-acceptance-runs and
// attempt-evaluation-candidate-output, kept apart so Vitest's shards can run them at once
// (docs/LOCAL_CI.md). This one records nothing past what it cannot read or trust.
describeFlow("sealing a fixture attempt's patch and running its sealed test (fake Docker)", () => {
  it.each([
    {
      name: "an attempt directory this user cannot search",
      path: (attempt: Evaluation) => join(attempt.attemptRoot, attempt.policy.attempt_id),
    },
    {
      name: "a copy directory this user cannot read",
      path: (attempt: Evaluation) => join(attempt.attemptWorkspace, "src"),
    },
    {
      name: "a Pi control file this user cannot read",
      path: (attempt: Evaluation) => join(attempt.controls, "models.json"),
    },
  ])(
    "records nothing past $name and seals once it is readable again",
    async ({ path }) => {
      const attempt = await ranAttempt(
        await snapshotPolicy(attemptConfig({ "src/state.js": PENDING })),
      )
      const target = path(attempt)
      const mode = (await stat(target)).mode & 0o777
      await chmod(target, 0o000)
      const blocked = await attempt.evaluate().finally(() => chmod(target, mode))
      expectSealRetryable(blocked)
      expect(existsSync(attempt.sealPath)).toBe(false)
      expect(await attempt.evaluate()).toMatchObject({
        patch_receipt: "sealed",
        acceptance_run: "observed_accept_local_unverified",
        refusals: [],
      })
      expect((await attempt.outcome())?.schema).toBe("goppi.task_world_patch_seal.v1")
    },
    180_000,
  )

  it("records nothing when the copy's reread passes its time cap and seals on a later call", async () => {
    const attempt = await ranAttempt(
      await snapshotPolicy(attemptConfig({ "src/state.js": PENDING })),
    )
    // Each clock reading is a minute later, so the reread passes its cap at its first check.
    let clock = 0
    const now = vi.spyOn(performance, "now").mockImplementation(() => {
      clock += 61_000
      return clock
    })
    const blocked = await attempt.evaluate().finally(() => now.mockRestore())
    expectSealRetryable(blocked)
    expect(existsSync(attempt.sealPath)).toBe(false)
    expect(await attempt.evaluate()).toMatchObject({
      patch_receipt: "sealed",
      acceptance_run: "observed_accept_local_unverified",
    })
  }, 180_000)

  it("refuses a changed task workspace without recording it and seals once it is repaired", async () => {
    const attempt = await ranAttempt(
      await snapshotPolicy(attemptConfig({ "src/state.js": PENDING })),
    )
    const taskFile = join(attempt.taskWorkspace, "src/state.js")
    const original = await readFile(taskFile, "utf8")
    await appendFile(taskFile, "// changed\n")
    expect(await readTaskWorldTask(attempt.project, attempt.taskId, true)).toMatchObject({
      workspace_integrity: "changed",
      patch_receipt: "not_sealed",
      next_action: "repair_workspace",
    })
    expect(await attempt.evaluate()).toMatchObject({
      patch_receipt: "not_sealed",
      refusals: ["task_workspace_changed"],
      next_action: "repair_workspace",
    })
    expect(existsSync(attempt.sealPath)).toBe(false)
    await writeFile(taskFile, original)
    // The acceptance copy may not overlap the Pi attempt copy's root.
    expect(
      await evaluateTaskWorldPiAttempt({
        project_root: attempt.project,
        task_id: attempt.taskId,
        workspace_root: attempt.attemptRoot,
        docker_executable: attempt.fake.executable,
      }),
    ).toMatchObject({
      patch_receipt: "sealed",
      acceptance_run: "not_run",
      refusals: ["evaluation_root_invalid"],
      next_action: "evaluate_attempt",
    })
    expect(acceptanceCreates(await attempt.fake.calls())).toBe(0)
    // A sealed patch is tested on the task's base blobs, so the task workspace no longer blocks it.
    await appendFile(taskFile, "// changed after the seal\n")
    expect(await readTaskWorldTask(attempt.project, attempt.taskId, true)).toMatchObject({
      workspace_integrity: "changed",
      patch_receipt: "sealed",
      next_action: "evaluate_attempt",
    })
    expect(await attempt.evaluate()).toMatchObject({
      acceptance_run: "observed_accept_local_unverified",
    })
    await writeFile(taskFile, original)
  }, 180_000)

  it("reads no patch and runs no test of an attempt whose gateway held a credential", async () => {
    const attempt = await ranAttempt(
      await snapshotPolicy(attemptConfig({ "src/state.js": PENDING })),
    )
    // A later profile whose gateway holds the provider key: the patch and the acceptance test's
    // output would be stored without a credential scan, so the attempt never reaches them.
    profile.gatewayCredentials = ["EXAMPLE_PROVIDER_API_KEY"]
    // Reading the copy would answer patch_seal_unavailable; it is never read.
    const changed = join(attempt.attemptWorkspace, "src/state.js")
    await chmod(changed, 0o000)
    try {
      expect(await attempt.evaluate()).toMatchObject({
        patch_receipt: "not_sealed",
        refusals: ["provider_profile_not_enabled"],
      })
    } finally {
      await chmod(changed, 0o644)
    }
    expect(existsSync(attempt.sealPath)).toBe(false)
    expect(existsSync(attempt.acceptancePath)).toBe(false)
    expect(acceptanceCreates(await attempt.fake.calls())).toBe(0)
    // The same attempt is sealed and run once its gateway holds none again.
    profile.gatewayCredentials = null
    expect(await attempt.evaluate()).toMatchObject({ patch_receipt: "sealed", refusals: [] })
  }, 180_000)

  it("refuses a patch larger than the seal cap", async () => {
    const task = await snapshotTask()
    const policy = await prepareTaskWorldExecutionPolicy({
      project_root: task.fixture.projectRoot,
      task_id: task.fixture.taskId,
      test_id: task.fixture.testId,
      pi_image_repo_digest: PI_IMAGE,
      gateway_image_repo_digest: GATEWAY_IMAGE,
      model: "example-model-1",
      allowed_new_paths: ["src/large-a.js", "src/large-b.js"],
      max_gateway_requests: 4,
      max_gateway_request_bytes: 256 * 1024,
      max_output_tokens: 128,
      workload_timeout_ms: 30_000,
      max_reported_cost_usd: 0.25,
    })
    const attemptRoot = await freshDirectory(task.fixture.root, "attempts")
    const large = `// ${"x".repeat(6 * 1024 * 1024)}\n`
    await task.fake.configure({
      ...attemptConfig({ "src/state.js": large, "src/large-a.js": large, "src/large-b.js": large }),
      ledger: ledgerFor(policy),
    })
    const ready = {
      ...task,
      policy,
      attemptRoot,
      request: (grant: unknown) => ({
        project_root: task.fixture.projectRoot,
        task_id: task.fixture.taskId,
        workspace_root: attemptRoot,
        grant,
        provider: FIXTURE_PROVIDER,
        docker_executable: task.fake.executable,
      }),
    }
    const attempt = await ranAttempt(ready)
    expect(attempt.run).toMatchObject({
      delta: { scope: "within_allowed_paths" },
      patch_receipt: "not_eligible",
    })
    expect(await attempt.evaluate()).toMatchObject({
      patch_receipt: "not_eligible",
      reason_code: "patch_too_large",
      refusals: ["attempt_not_eligible"],
      next_action: "inspect_attempt_result",
    })
    expect(existsSync(attempt.sealPath)).toBe(false)
    expect(await readTaskWorldTask(attempt.project, attempt.taskId)).toMatchObject({
      patch_receipt: "not_eligible",
      next_action: "inspect_attempt_result",
    })
  }, 180_000)

  it("shows a damaged seal or record as unknown and never replaces it", async () => {
    const attempt = await ranAttempt(
      await snapshotPolicy(attemptConfig({ "src/state.js": PENDING })),
    )
    const result = await attempt.evaluate()
    const store = await openTaskWorldExecutionStore(attempt.project, attempt.taskId)
    const seal = await attempt.seal()
    if (seal === null || seal.schema === "goppi.task_world_patch_seal.v3")
      throw new Error("SEAL_MISSING")
    expect(await store.publishPatchSeal(seal)).toBe("existing")
    // A refusal bound to the same attempt is another outcome at the one path: a conflict.
    const { content_digest: _digest, changes: _changes, ...binding } = seal
    await expect(
      store.publishPatchSeal(
        sealTaskWorldPatchRefusal({
          schema: "goppi.task_world_patch_refusal.v1",
          task_id: binding.task_id,
          attempt_id: binding.attempt_id,
          policy_digest: binding.policy_digest,
          claim_digest: binding.claim_digest,
          request_digest: binding.request_digest,
          receipt_digest: binding.receipt_digest,
          observation_digest: binding.observation_digest,
          base_inventory_digest: binding.base_inventory_digest,
          reason: "attempt_copy_changed",
          writer_exclusivity: "same_user_not_excluded",
          producer_authenticity: "project_local_not_established",
        }),
      ),
    ).rejects.toMatchObject({ code: "IMMUTABLE_CONFLICT" })
    const recordText = await readFile(attempt.acceptancePath, "utf8")
    await writeFile(attempt.acceptancePath, recordText.replace('"accept"', '"reject"'))
    expect(await attempt.evaluate()).toMatchObject({
      patch_receipt: "sealed",
      acceptance_run: "unknown",
      reason_code: "evaluation_evidence_invalid",
      refusals: ["evaluation_evidence_invalid"],
      next_action: "preserve_evidence",
    })
    await writeFile(attempt.acceptancePath, recordText)
    expect(await attempt.evaluate()).toEqual(result)
    const sealText = await readFile(attempt.sealPath, "utf8")
    await writeFile(
      attempt.sealPath,
      sealText.replace(seal.changes[0]?.after_base64 ?? "", Buffer.from("x").toString("base64")),
    )
    const view = await readTaskWorldTask(attempt.project, attempt.taskId)
    expect(view).toMatchObject({
      execution_gate: "attempt_recorded",
      patch_receipt: "unknown",
      acceptance_run: "unknown",
      next_action: "preserve_evidence",
    })
    expect(await attempt.evaluate()).toMatchObject({
      patch_receipt: "unknown",
      refusals: ["evaluation_evidence_invalid"],
    })
    expect(
      (await cli(["show", "--project", attempt.project, "--task", attempt.taskId, "--human"]))
        .stdout,
    ).toContain("could not be verified")
    expect(acceptanceCreates(await attempt.fake.calls())).toBe(2)
  }, 180_000)
})

/** A seal that could not be read now: nothing is recorded, and a later call may seal. */
function expectSealRetryable(result: TaskWorldAttemptEvaluationResult): void {
  expect(result).toMatchObject({
    execution_gate: "attempt_recorded",
    patch_receipt: "not_sealed",
    acceptance_run: "not_applicable",
    reason_code: null,
    refusals: ["patch_seal_unavailable"],
    next_action: "evaluate_attempt",
  })
}
