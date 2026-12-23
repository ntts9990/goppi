import { createHash, randomBytes } from "node:crypto"
import { statSync } from "node:fs"
import { readdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { afterAll, afterEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { LocalCredentialError } from "../../src/application/live-execution/credentials.js"
import { claimTaskWorldExecutionGrant } from "../../src/application/task-world/execution-policy.js"
import {
  inspectTaskWorldExecutionReadiness,
  taskWorldPiVersionProbe,
} from "../../src/application/task-world/execution-preflight.js"
import {
  taskWorldPiControls,
  taskWorldPiRequestForPolicy,
} from "../../src/application/task-world/execution-request.js"
import {
  confirmTaskWorldPiBinding,
  runTaskWorldPiAttempt,
} from "../../src/application/task-world/execution-run.js"
import { readTaskWorldTask } from "../../src/application/task-world/task-service.js"
import { canonicalJson } from "../../src/content-addressing/canonical-json.js"
import {
  sealTaskWorldExecutionClaim,
  sealTaskWorldExecutionPolicy,
} from "../../src/contracts/task-world-execution.js"
import { openDockerAttemptReader } from "../../src/runtime/docker-store.js"
import { openTaskWorldExecutionStore } from "../../src/runtime/task-world-execution-store.js"
import { openTaskWorldTaskStore } from "../../src/runtime/task-world-task-store.js"
import { scanTaskWorldWorkspace } from "../../src/runtime/task-world-workspace-reader.js"
import { createFakeDockerPi } from "../runtime/fake-docker-pi.js"
import {
  candidateCreates,
  claim,
  cleanupExecutionFixtures,
  cli,
  disposeExecutionSnapshot,
  exchangeFor,
  expectNoGrantOrClaim,
  expectOneTaskResult,
  freshDirectory,
  GATEWAY_ENTRY,
  GATEWAY_IMAGE,
  grantFor,
  killedOwnerAttempt,
  ledgerFor,
  mcpGetTask,
  PI_IMAGE,
  PI_IMAGE_ID,
  podStarts,
  preparePolicy,
  probeCreates,
  readyPolicy,
  recordedAttempt,
  snapshotPolicy,
  snapshotTask,
  treeContains,
} from "./execution-run-fixture.js"

// The v5 request needs a nonzero candidate UID and GID; the fake flow needs POSIX ownership.
const describeFlow =
  process.platform === "win32" || process.getuid?.() === 0 || process.getgid?.() === 0
    ? describe.skip
    : describe
afterEach(async () => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  await cleanupExecutionFixtures()
})
afterAll(disposeExecutionSnapshot)

// One of two files of the fake Docker execution flow, with execution-run-recovery, kept apart so
// Vitest's shards can run them at once (docs/LOCAL_CI.md). Here: the preclaim check and its
// version probe, grants, a run, the checks before the candidate, the view gate and the
// candidate's identity.
describeFlow("task-world execution preclaim check and run against a fake Docker CLI", () => {
  it("refuses inexact images or no Docker executable before writing any grant or claim", async () => {
    const ready = await snapshotPolicy()
    const grant = grantFor(ready.policy)
    for (const [change, refusal] of [
      [
        { repoDigests: { [PI_IMAGE]: [`goppi-other@sha256:${"c".repeat(64)}`] } },
        "pi_image_mismatch",
      ],
      [{ unstableImage: PI_IMAGE }, "pi_image_mismatch"],
      [{ unstableImage: GATEWAY_IMAGE }, "gateway_image_mismatch"],
    ] as const) {
      await ready.fake.configure({ repoDigests: {}, unstableImage: "", ...change })
      expect(await inspectTaskWorldExecutionReadiness(ready.request(grant))).toMatchObject({
        status: "refused",
        refusals: [refusal],
        grant_consumed: false,
        provider_contact: "none",
        checks: { pi_version: { state: "not_checked", probe_record: "none" } },
      })
    }
    const missing = await createFakeDockerPi(
      await freshDirectory(ready.fixture.root, "fake-missing"),
      { [GATEWAY_IMAGE]: GATEWAY_ENTRY },
      { journal: ready.journal },
    )
    expect(
      await inspectTaskWorldExecutionReadiness({
        ...ready.request(grant),
        docker_executable: missing.executable,
      }),
    ).toMatchObject({
      refusals: ["pi_image_unavailable"],
      checks: { pi_image: { state: "unavailable", image_id: null } },
    })
    // An executable that does not resolve is refused once, before any image is inspected.
    const unresolved = { ...ready.request(grant), docker_executable: "/missing-goppi-docker" }
    expect(await inspectTaskWorldExecutionReadiness(unresolved)).toMatchObject({
      refusals: ["docker_unavailable"],
      checks: { pi_image: { state: "not_checked" }, gateway_image: { state: "not_checked" } },
    })
    expect(await runTaskWorldPiAttempt(unresolved)).toMatchObject({
      execution: "not_called",
      refusals: ["docker_unavailable"],
      execution_gate: "policy_prepared",
    })
    await expectNoGrantOrClaim(ready)
    expect(probeCreates(await ready.fake.calls())).toBe(0)
  }, 120_000)

  it("refuses a Pi version other than 1.8.0 and reuses the probe record when repeated", async () => {
    const ready = await snapshotPolicy({ piVersionStdout: "1.4.9\n" })
    const grant = grantFor(ready.policy)
    const first = await inspectTaskWorldExecutionReadiness(ready.request(grant))
    expect(first).toMatchObject({
      status: "refused",
      refusals: ["pi_version_mismatch"],
      checks: {
        pi_image: { state: "observed", image_id: PI_IMAGE_ID },
        pi_version: { state: "unavailable", observed: null, probe_record: "created" },
      },
    })
    expect(first.checks.pi_version.probe_attempt_id).toMatch(/^pv-[a-f0-9]{32}$/u)
    // Even an image that would now print 1.8.0 is not re-run: the sealed record answers.
    await ready.fake.configure({ piVersionStdout: "1.8.0\n" })
    const second = await inspectTaskWorldExecutionReadiness(ready.request(grant))
    expect(second).toMatchObject({
      refusals: ["pi_version_mismatch"],
      checks: {
        pi_version: {
          probe_record: "reused",
          probe_attempt_id: first.checks.pi_version.probe_attempt_id,
        },
      },
    })
    expect(probeCreates(await ready.fake.calls())).toBe(1)
    await expectNoGrantOrClaim(ready)
  }, 120_000)

  it("waits for the version check another run is making and reuses its record", async () => {
    const ready = await snapshotPolicy()
    const gate = join(ready.fixture.root, "version-probe-gate")
    // A failure anywhere below still releases the held probe container.
    onTestFinished(() => writeFile(gate, "").catch(() => undefined))
    await ready.fake.configure({ piVersionHoldUntil: gate })
    const grant = grantFor(ready.policy)
    let firstDone = false
    const first = inspectTaskWorldExecutionReadiness(ready.request(grant)).finally(() => {
      firstDone = true
    })
    // The first check has reserved its probe record and holds the container open.
    while (probeCreates(await ready.fake.calls()) === 0) {
      expect(firstDone).toBe(false)
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    const second = inspectTaskWorldExecutionReadiness(ready.request(grant))
    // Another live process on this host is making the same check: no host fault, no second probe.
    const early = await Promise.race([
      second.then(() => "settled"),
      new Promise((resolve) => setTimeout(() => resolve("waiting"), 3_000)),
    ])
    expect(early).toBe("waiting")
    await writeFile(gate, "")
    const [made, reused] = await Promise.all([first, second])
    expect(made).toMatchObject({
      status: "ready",
      checks: { pi_version: { state: "observed", observed: "1.8.0", probe_record: "created" } },
    })
    expect(reused).toMatchObject({
      status: "ready",
      checks: {
        pi_version: {
          state: "observed",
          observed: "1.8.0",
          probe_record: "reused",
          probe_attempt_id: made.checks.pi_version.probe_attempt_id,
        },
      },
    })
    expect(probeCreates(await ready.fake.calls())).toBe(1)
    await expectNoGrantOrClaim(ready)
  }, 120_000)

  it("treats a probe over its output cap as a version mismatch, not a retry", async () => {
    const ready = await snapshotPolicy({ piVersionStdout: `1.8.0\n${"x".repeat(5_000)}` })
    const grant = grantFor(ready.policy)
    for (const record of ["created", "reused"] as const)
      expect(await inspectTaskWorldExecutionReadiness(ready.request(grant))).toMatchObject({
        refusals: ["pi_version_mismatch"],
        checks: { pi_version: { probe_record: record, observed: null } },
      })
    expect(probeCreates(await ready.fake.calls())).toBe(1)
  }, 120_000)

  it("reports real-provider credential readiness, always refuses the profile and stores no key", async () => {
    const ready = await snapshotPolicy()
    const grant = grantFor(ready.policy)
    const key = `goppi-test-key-${randomBytes(12).toString("hex")}`
    const cases = [
      {
        resolveCredential: async () => {
          throw new LocalCredentialError("PROVIDER_CREDENTIAL_MISSING")
        },
        readiness: "missing",
        state: "unavailable",
        refusals: ["credential_missing", "provider_profile_not_enabled"],
      },
      {
        resolveCredential: async () => ({ EXAMPLE_PROVIDER_API_KEY: `${key}\r\n` }),
        readiness: "invalid",
        state: "unavailable",
        refusals: ["credential_invalid", "provider_profile_not_enabled"],
      },
      {
        // Too short for the leak scan to find in the attempt's output.
        resolveCredential: async () => ({ EXAMPLE_PROVIDER_API_KEY: key.slice(0, 15) }),
        readiness: "invalid",
        state: "unavailable",
        refusals: ["credential_invalid", "provider_profile_not_enabled"],
      },
      {
        resolveCredential: async () => ({ EXAMPLE_PROVIDER_API_KEY: key }),
        readiness: "ready",
        state: "observed",
        refusals: ["provider_profile_not_enabled"],
      },
    ] as const
    for (const item of cases) {
      const request = {
        ...ready.request(grant),
        provider: { kind: "openai_compatible", credential_env: "EXAMPLE_PROVIDER_API_KEY" },
      }
      const readiness = await inspectTaskWorldExecutionReadiness(request, item)
      expect(readiness).toMatchObject({
        status: "refused",
        provider: "openai_compatible",
        refusals: item.refusals,
        checks: { credential: { state: item.state, readiness: item.readiness } },
      })
      const run = await runTaskWorldPiAttempt(request, item)
      expect(run).toMatchObject({
        execution: "not_called",
        refusals: item.refusals,
        execution_gate: "policy_prepared",
        policy_attempt: "available",
      })
      expect(JSON.stringify([readiness, run])).not.toContain(key)
    }
    // A refused grant stops the check before the private credential port is ever called.
    const resolveCredential = vi.fn(async () => ({ EXAMPLE_PROVIDER_API_KEY: key }))
    const expired = grantFor(ready.policy, {
      authorized_at: new Date(Date.now() - 120_000).toISOString(),
      expires_at: new Date(Date.now() - 60_000).toISOString(),
    })
    expect(
      await inspectTaskWorldExecutionReadiness(
        {
          ...ready.request(expired),
          provider: { kind: "openai_compatible", credential_env: "EXAMPLE_PROVIDER_API_KEY" },
        },
        { resolveCredential },
      ),
    ).toMatchObject({
      refusals: ["grant_expired", "provider_profile_not_enabled"],
      checks: { credential: { state: "not_checked", readiness: "not_checked" } },
    })
    expect(resolveCredential).not.toHaveBeenCalled()
    expect(await treeContains(ready.fixture.root, key)).toBe(false)
    expect(probeCreates(await ready.fake.calls())).toBe(0)
    await expectNoGrantOrClaim(ready)
  }, 120_000)

  it("blocks a first execution when only the calibration result is corrupt", async () => {
    const ready = await snapshotPolicy({ collector: "ok" })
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
    const startsBefore = podStarts(await ready.fake.calls())

    expect(await readTaskWorldTask(project, taskId, true)).toMatchObject({
      independent_acceptance: "calibration_unknown",
      readiness: "blocked",
      next_action: "preserve_evidence",
    })
    const shown = await cli(["check", "--project", project, "--task", taskId])
    expect(shown.code, shown.stderr).toBe(3)
    expect(JSON.parse(shown.stdout)).toMatchObject({
      independent_acceptance: "calibration_unknown",
      readiness: "blocked",
      next_action: "preserve_evidence",
    })
    const mcp = await mcpGetTask(project, taskId, true)
    expect(mcp.isError).toBe(false)
    expect(mcp.structuredContent).toMatchObject({
      subject: {
        view: {
          independent_acceptance: "calibration_unknown",
          readiness: "blocked",
          next_action: "preserve_evidence",
        },
      },
    })
    const request = ready.request(grantFor(ready.policy))
    expect(await inspectTaskWorldExecutionReadiness(request)).toMatchObject({
      status: "refused",
      refusals: ["execution_evidence_invalid"],
    })
    expect(await runTaskWorldPiAttempt(request)).toMatchObject({
      execution: "not_called",
      refusals: ["execution_evidence_invalid"],
    })
    await expectNoGrantOrClaim(ready)
    expect(podStarts(await ready.fake.calls())).toBe(startsBefore)
  }, 120_000)

  it("refuses an expired, early, over-limit, conflicting or claimed grant for the claim's reason", async () => {
    const ready = await snapshotPolicy()
    const now = Date.now()
    const iso = (offset: number) => new Date(now + offset).toISOString()
    for (const [overrides, refusal] of [
      [{ authorized_at: iso(-120_000), expires_at: iso(-60_000) }, "grant_expired"],
      [{ authorized_at: iso(60_000), expires_at: iso(120_000) }, "grant_not_yet_valid"],
      [{ max_reported_cost_usd: 1.25 }, "grant_invalid"],
      [{ max_gateway_requests: 5 }, "grant_invalid"],
      [{ authorized_at: iso(-60_000), expires_at: iso(25 * 60 * 60 * 1_000) }, "grant_invalid"],
    ] as const) {
      const grant = grantFor(ready.policy, overrides)
      expect(await inspectTaskWorldExecutionReadiness(ready.request(grant))).toMatchObject({
        refusals: [refusal],
        checks: { grant: "unavailable" },
      })
      await expect(claim(ready, grant)).rejects.toMatchObject({ code: refusal })
    }
    await expectNoGrantOrClaim(ready)
    const claimed = grantFor(ready.policy)
    const other = grantFor(ready.policy)
    expect((await claim(ready, claimed)).grant_digest).toBe(claimed.content_digest)
    for (const [grant, refusal] of [
      [claimed, "grant_already_claimed"],
      [other, "grant_conflict"],
    ] as const) {
      expect(await inspectTaskWorldExecutionReadiness(ready.request(grant))).toMatchObject({
        refusals: [refusal],
      })
      await expect(claim(ready, grant)).rejects.toMatchObject({ code: refusal })
    }
    expect(probeCreates(await ready.fake.calls())).toBe(0)
  }, 120_000)

  it("runs one fixture attempt in a private copy and refuses a second call with the same grant", async () => {
    const ready = await recordedAttempt()
    const grant = ready.grant
    const project = ready.fixture.projectRoot
    const taskId = ready.fixture.taskId
    expect(scanTaskWorldWorkspace(join(ready.fixture.workspaceRoot, taskId)).files).toEqual(
      ready.before,
    )
    const attempt = join(ready.attemptRoot, ready.policy.attempt_id)
    const controls = taskWorldPiControls(ready.policy)
    expect(await readFile(join(attempt, "controls/models.json"), "utf8")).toBe(controls.models)
    expect(await readFile(join(attempt, "controls/settings.json"), "utf8")).toBe(controls.settings)
    expect(statSync(join(attempt, "controls/settings.json")).mode & 0o777).toBe(0o444)
    expect(await readdir(join(attempt, "workspace/.git"))).toEqual([])
    expect(await readFile(join(attempt, "workspace/src/state.js"), "utf8")).toBe(
      "export const state = 'pending'\n",
    )
    expect(await readTaskWorldTask(project, taskId, true)).toMatchObject({
      workspace_integrity: "matches_record",
      execution_gate: "attempt_recorded",
      attempt_outcome: "completed",
      policy_attempt: "consumed",
      model_execution: "not_performed_fixture_provider",
      next_action: "evaluate_attempt",
    })
    expect(await runTaskWorldPiAttempt(ready.request(grant))).toMatchObject({
      execution: "not_called",
      refusals: ["grant_already_claimed"],
      execution_gate: "attempt_recorded",
    })
    const calls = await ready.fake.calls()
    expect(candidateCreates(calls)).toBe(1)
    expect(probeCreates(calls)).toBe(1)
  }, 120_000)

  it("reports a refused candidate create's class as the executor detail", async () => {
    const ready = await snapshotPolicy({ collector: "ok" })
    const grant = grantFor(ready.policy)
    // The version probe creates from the same image, so its record is made first and reused.
    expect(await inspectTaskWorldExecutionReadiness(ready.request(grant))).toMatchObject({
      status: "ready",
    })
    await ready.fake.configure({
      ledger: ledgerFor(ready.policy),
      removeImageBeforeCreate: PI_IMAGE,
    })

    const result = await runTaskWorldPiAttempt(ready.request(grant))

    expect(result).toMatchObject({
      execution: "unavailable",
      executor_code: "DOCKER_UNAVAILABLE",
      executor_detail: "CANDIDATE_CREATE_IMAGE_MISSING",
    })
    expect(JSON.stringify(result)).not.toContain(PI_IMAGE)
  }, 120_000)

  it("rechecks the policy, claim, grant window, stdin and task readiness before the candidate", async () => {
    const ready = await snapshotPolicy()
    const grant = grantFor(ready.policy, {
      authorized_at: new Date(Date.now() - 60_000).toISOString(),
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    })
    const claimed = await claim(ready, grant)
    const stored = await (
      await openTaskWorldTaskStore(ready.fixture.projectRoot, ready.fixture.taskId)
    ).inspect()
    if (stored === null) throw new Error("TASK_MISSING")
    const intent = stored.intent
    const identity = { dev: "1", ino: "2", uid: 1, gid: 1, mode: 0o40755 }
    const request = taskWorldPiRequestForPolicy({
      policy: ready.policy,
      intent,
      claimDigest: claimed.content_digest,
      workspaceRoot: ready.attemptRoot,
      workspaceIdentity: identity,
      controlsIdentity: { ...identity, ino: "3" },
      fixture: [{ kind: "final", text: "done" }],
    })
    const confirm = (value = request, signal = new AbortController().signal) =>
      confirmTaskWorldPiBinding(ready.fixture.projectRoot, value, signal)
    expect(await confirm()).toBe(true)
    const aborted = new AbortController()
    aborted.abort()
    expect(await confirm(request, aborted.signal)).toBe(false)
    const changedStdin = "Problem:\nsomething else\n"
    expect(
      await confirm({
        ...request,
        stdin: {
          ...request.stdin,
          content: changedStdin,
          sha256: `sha256:${createHash("sha256").update(changedStdin).digest("hex")}`,
        },
      }),
    ).toBe(false)
    expect(await confirm({ ...request, claim_digest: `sha256:${"9".repeat(64)}` })).toBe(false)
    // A claim record rewritten under the same grant no longer names the claim the request bound.
    const taskDirectory = join(
      ready.fixture.projectRoot,
      ".goppi/task-world-tasks",
      ready.fixture.taskId,
    )
    const claimPath = join(taskDirectory, "40-execution-claim.json")
    const originalClaim = await readFile(claimPath, "utf8")
    const { content_digest: _claimDigest, ...claimFields } = claimed
    const rewritten = sealTaskWorldExecutionClaim({
      ...claimFields,
      claimed_at: new Date(Date.now() + 1_000).toISOString(),
    })
    await writeFile(claimPath, `${canonicalJson(rewritten)}\n`)
    expect(await confirm()).toBe(false)
    await writeFile(claimPath, originalClaim)
    expect(await confirm()).toBe(true)
    // A tampered policy no longer binds this task, so its binding check fails closed.
    const policyPath = join(taskDirectory, "30-execution-policy.json")
    const originalPolicy = await readFile(policyPath, "utf8")
    const { content_digest: _policyDigest, ...policyFields } = ready.policy
    await writeFile(
      policyPath,
      `${canonicalJson(sealTaskWorldExecutionPolicy({ ...policyFields, workload_timeout_ms: 31_000 }))}\n`,
    )
    expect(await confirm()).toBe(false)
    // The full read rejects a policy that no longer binds the task before its grant; the
    // records-only read used for the view and recovery rejects the grant that names another digest.
    const invalidWorkspaceBinding = `sha256:${"f".repeat(64)}`
    const invalidWorkspacePolicy = sealTaskWorldExecutionPolicy({
      ...policyFields,
      workspace_binding_digest: invalidWorkspaceBinding,
    })
    await writeFile(policyPath, `${canonicalJson(invalidWorkspacePolicy)}\n`)
    const store = await openTaskWorldExecutionStore(ready.fixture.projectRoot, ready.fixture.taskId)
    await expect(store.inspect()).rejects.toThrow("TASK_WORLD_EXECUTION_POLICY_BINDING_INVALID")
    await expect(store.inspectRecords()).rejects.toThrow("TASK_WORLD_EXECUTION_GRANT_INVALID")
    const grantPath = join(taskDirectory, "35-execution-grant.json")
    const originalGrant = await readFile(grantPath, "utf8")
    await rm(grantPath)
    await rm(claimPath)
    try {
      await expect(store.inspect()).rejects.toThrow("TASK_WORLD_EXECUTION_POLICY_BINDING_INVALID")
      await expect(store.inspectRecords()).resolves.toMatchObject({
        policy: {
          content_digest: invalidWorkspacePolicy.content_digest,
          workspace_binding_digest: invalidWorkspaceBinding,
        },
        grant: null,
        claim: null,
      })
    } finally {
      await writeFile(grantPath, originalGrant, { mode: 0o600 })
      await writeFile(claimPath, originalClaim, { mode: 0o600 })
    }
    await writeFile(policyPath, originalPolicy)
    expect(await confirm()).toBe(true)
    // A claimed grant that expires before the candidate is created stops the attempt.
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(Date.parse(grant.expires_at) + 1_000)
    expect(await confirm()).toBe(false)
    vi.useRealTimers()
    // A task whose selected workspace changed is no longer ready for the attempt.
    await writeFile(
      join(ready.fixture.workspaceRoot, ready.fixture.taskId, "src/state.js"),
      "export const state = 'tampered'\n",
    )
    expect(await confirm()).toBe(false)
  }, 120_000)

  it("retries an inconclusive version probe under the next generation and then reuses it", async () => {
    const ready = await snapshotPolicy({ piVersionInconclusive: 1 })
    const grant = grantFor(ready.policy)
    const first = await inspectTaskWorldExecutionReadiness(ready.request(grant))
    expect(first).toMatchObject({
      status: "ready",
      checks: {
        pi_version: {
          state: "observed",
          observed: "1.8.0",
          probe_record: "created",
          probe_attempt_id: taskWorldPiVersionProbe(ready.policy, 1).attempt_id,
        },
      },
    })
    expect(probeCreates(await ready.fake.calls())).toBe(2)
    expect(await inspectTaskWorldExecutionReadiness(ready.request(grant))).toMatchObject({
      status: "ready",
      checks: { pi_version: { probe_record: "reused", observed: "1.8.0" } },
    })
    expect(probeCreates(await ready.fake.calls())).toBe(2)
    // A probe that never concludes is bounded: the check refuses permanently instead of retrying.
    const stuck = await readyPolicy({ piVersionInconclusive: 99 })
    const stuckGrant = grantFor(stuck.policy)
    for (let repeat = 0; repeat < 2; repeat += 1)
      expect(await inspectTaskWorldExecutionReadiness(stuck.request(stuckGrant))).toMatchObject({
        refusals: ["pi_version_probe_exhausted"],
        checks: { pi_version: { state: "unavailable", observed: null } },
      })
    expect(probeCreates(await stuck.fake.calls())).toBe(3)
    await expectNoGrantOrClaim(stuck)
  }, 180_000)

  it("moves the view gate through policy, claim and recovery and serves one view to CLI and MCP", async () => {
    const prepared = await snapshotTask()
    const project = prepared.fixture.projectRoot
    const taskId = prepared.fixture.taskId
    expect(await readTaskWorldTask(project, taskId, true)).toMatchObject({
      execution_gate: "not_prepared",
      policy_attempt: "not_prepared",
      attempt_outcome: null,
      missing: ["independent_acceptance", "execution_policy"],
      // The same next step goppi task test result names for a locally matched calibration.
      next_action: "review_calibration",
    })
    expect((await expectOneTaskResult(project, taskId)).attempt).toMatchObject({
      attempt_id: null,
      delta: { status: "not_recorded", changed_paths: [] },
    })
    expect(
      (await cli(["show", "--project", project, "--task", taskId, "--human"])).stdout,
    ).toContain("prepare an optional direct live attempt with goppi task policy")
    const policy = await preparePolicy(prepared.fixture)
    expect(await readTaskWorldTask(project, taskId, true)).toMatchObject({
      execution_gate: "policy_prepared",
      policy_attempt: "available",
      missing: ["independent_acceptance"],
      next_action: "run_attempt",
    })
    expect(
      (await cli(["show", "--project", project, "--task", taskId, "--human"])).stdout,
    ).toContain("a fixture policy's rehearsal exists only in the application API")
    expect((await expectOneTaskResult(project, taskId)).attempt.attempt_id).toBe(policy.attempt_id)
    const recordedGrant = grantFor(policy)
    await claimTaskWorldExecutionGrant({
      project_root: project,
      task_id: taskId,
      grant: recordedGrant,
    })
    expect(await readTaskWorldTask(project, taskId, true)).toMatchObject({
      execution_gate: "grant_claimed_not_started",
      policy_attempt: "consumed",
      model_execution: "not_started",
      next_action: "resolve_unstarted_claim",
    })
    await expectOneTaskResult(project, taskId)
    // An interruption between the grant and claim writes pins the attempt to the recorded grant.
    const claimPath = join(project, ".goppi/task-world-tasks", taskId, "40-execution-claim.json")
    await rm(claimPath)
    expect(await readTaskWorldTask(project, taskId, true)).toMatchObject({
      execution_gate: "policy_prepared",
      policy_attempt: "available_to_recorded_grant",
      next_action: "run_attempt",
    })
    expect(
      (await cli(["show", "--project", project, "--task", taskId, "--human"])).stdout,
    ).toContain("only that grant can claim the policy's single attempt")
    await expect(
      claimTaskWorldExecutionGrant({
        project_root: project,
        task_id: taskId,
        grant: grantFor(policy),
      }),
    ).rejects.toMatchObject({ code: "grant_conflict" })
    // The recorded grant itself resumes the interrupted claim within its window.
    expect(
      (
        await claimTaskWorldExecutionGrant({
          project_root: project,
          task_id: taskId,
          grant: recordedGrant,
        })
      ).grant_digest,
    ).toBe(recordedGrant.content_digest)
    expect(await readTaskWorldTask(project, taskId)).toMatchObject({
      execution_gate: "grant_claimed_not_started",
    })
    // Once the recorded grant has expired, no grant can claim the attempt: a new task can.
    await rm(claimPath)
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(Date.parse(recordedGrant.expires_at) + 1_000)
    expect(await readTaskWorldTask(project, taskId)).toMatchObject({
      execution_gate: "policy_prepared",
      policy_attempt: "recorded_grant_expired",
      next_action: "create_new_task",
    })
    expect(
      (await cli(["show", "--project", project, "--task", taskId, "--human"])).stdout,
    ).toContain("has expired, so no grant can claim this attempt")
    await expect(
      claimTaskWorldExecutionGrant({
        project_root: project,
        task_id: taskId,
        grant: recordedGrant,
      }),
    ).rejects.toMatchObject({ code: "grant_expired" })
    vi.useRealTimers()

    // A second task whose owner dies when the candidate container is created.
    const ready = await readyPolicy({ collector: "ok", killParentOnCandidateStart: true })
    await ready.fake.configure({ ledger: "" })
    await killedOwnerAttempt(ready)
    // The child publishes this owner scope before starting the candidate. Its death must leave the
    // real reader-verifiable sidecar behind; the test does not synthesize authority after the fact.
    const ownerScopeSnapshot = await (
      await openDockerAttemptReader(ready.fixture.projectRoot)
    ).inspect(ready.policy.attempt_id)
    expect(ownerScopeSnapshot?.ownerScopeVerified).toBe(true)
    const killedProject = ready.fixture.projectRoot
    const killedTask = ready.fixture.taskId
    const stuck = await readTaskWorldTask(killedProject, killedTask)
    expect(stuck).toMatchObject({
      execution_gate: "attempt_recovery_needed",
      attempt_outcome: null,
      agent_execution: "pi_process_unrecorded",
      model_execution: "not_performed_fixture_provider",
      next_action: "recover_attempt",
    })
    const shown = await cli(["show", "--project", killedProject, "--task", killedTask])
    const humanShown = await cli([
      "show",
      "--project",
      killedProject,
      "--task",
      killedTask,
      "--human",
    ])
    const mcp = await mcpGetTask(killedProject, killedTask)
    expect(shown.code).toBe(0)
    expect(shown.stdout).toBe(`${JSON.stringify(stuck)}\n`)
    expect((await expectOneTaskResult(killedProject, killedTask)).view).toEqual(stuck)
    const recoverCommand = `goppi task recover --project '${killedProject}' --task ${killedTask}`
    expect(humanShown.stdout).toContain("Execution gate attempt_recovery_needed")
    expect(humanShown.stdout).toContain(
      "its owner was recorded on this host, and no process with the recorded owner PID exists",
    )
    expect(humanShown.stdout).toContain(recoverCommand)
    expect(humanShown.stdout).toContain("Next: recover_attempt")
    // The MCP result names the same recovery as an operator's irreversible CLI step.
    expect((mcp.structuredContent as { next_actions: unknown[] }).next_actions[0]).toMatchObject({
      action: "recover_attempt",
      by: "operator",
      via: [
        {
          kind: "cli",
          argv: ["goppi", "task", "recover", "--project", killedProject, "--task", killedTask],
        },
      ],
      requires_user_decision: true,
      irreversible: true,
    })

    const startsBefore = podStarts(await ready.fake.calls())
    const recovered = await cli([
      "recover",
      "--project",
      killedProject,
      "--task",
      killedTask,
      "--docker",
      ready.fake.executable,
    ])
    expect(recovered.code).toBe(0)
    // Recovery may start only read-only collectors, never the gateway or a candidate. The empty
    // started ledger leaves the volume retained for operator evidence.
    expect(podStarts(await ready.fake.calls())).toBe(startsBefore)
    expect(JSON.parse(recovered.stdout)).toMatchObject({
      operation: "recover",
      execution: "recovered",
      execution_gate: "attempt_recorded",
      outcome: "outcome_unknown_after_start",
      cleanup: "retained_for_operator",
      agent_execution: "pi_process_receipt_only",
    })
    const human = await cli([
      "recover",
      "--project",
      killedProject,
      "--task",
      killedTask,
      "--docker",
      ready.fake.executable,
      "--human",
    ])
    expect(human.code).toBe(0)
    expect(human.stdout).toContain("was already recorded: outcome_unknown_after_start")
    expect(human.stdout).toContain("never restarts Pi or the gateway")
    expect(candidateCreates(await ready.fake.calls())).toBe(1)
    const finished = await readTaskWorldTask(killedProject, killedTask)
    expect(finished).toMatchObject({
      execution_gate: "attempt_recorded",
      attempt_outcome: "outcome_unknown_after_start",
      next_action: "inspect_attempt_result",
    })
    expect(
      (await cli(["show", "--project", killedProject, "--task", killedTask, "--human"])).stdout,
    ).toContain(`goppi task result --project '${killedProject}' --task ${killedTask}`)
    const recorded = await expectOneTaskResult(killedProject, killedTask)
    expect(recorded.view).toEqual(finished)
    expect(recorded.attempt).toMatchObject({
      attempt_id: ready.policy.attempt_id,
      provider: "fixture",
      cleanup: "retained_for_operator",
      reason_code: "cleanup_not_removed",
    })
    // At least three times the slowest of six release runs on GitHub's runners: 140 s.
  }, 450_000)

  it("refuses to seal or check a policy whose candidate identity this host cannot hand over", async () => {
    const task = await snapshotTask()
    const workspace = statSync(join(task.fixture.workspaceRoot, task.fixture.taskId))
    // This process creates the attempt copy, so a group it does not belong to is unsupported.
    const groups = vi.spyOn(process, "getgroups").mockReturnValue([])
    const egid = vi.spyOn(process, "getegid").mockReturnValue(workspace.gid + 1)
    await expect(preparePolicy(task.fixture)).rejects.toMatchObject({ code: "host_unsupported" })
    expect(
      await readdir(join(task.fixture.projectRoot, ".goppi/task-world-tasks", task.fixture.taskId)),
    ).not.toContain("30-execution-policy.json")
    groups.mockRestore()
    egid.mockRestore()
    const ready = await readyPolicy()
    vi.spyOn(process, "getgroups").mockReturnValue([])
    vi.spyOn(process, "getegid").mockReturnValue(ready.policy.candidate_gid + 1)
    expect(
      await inspectTaskWorldExecutionReadiness(ready.request(grantFor(ready.policy))),
    ).toMatchObject({ refusals: ["candidate_identity_unsupported"] })
    await expectNoGrantOrClaim(ready)
  }, 120_000)

  it("runs the candidate as container 0:0 on a rootless daemon, where only the effective group maps", async () => {
    const ready = await snapshotPolicy({
      collector: "ok",
      candidateStdout: '{"type":"agent_settled"}\n',
      candidateWrite: { path: "src/state.js", content: "export const state = 'pending'\n" },
    })
    await ready.fake.configure({
      daemonSecurityOptions: ["name=seccomp,profile=builtin", "name=rootless"],
      ledger: ledgerFor(ready.policy),
      exchange: exchangeFor(ready.policy),
    })
    const grant = grantFor(ready.policy)
    // Rootless maps container gid 0 to the effective group alone: a supplementary one is refused.
    const groups = vi.spyOn(process, "getgroups").mockReturnValue([ready.policy.candidate_gid])
    const egid = vi.spyOn(process, "getegid").mockReturnValue(ready.policy.candidate_gid + 1)
    expect(await inspectTaskWorldExecutionReadiness(ready.request(grant))).toMatchObject({
      refusals: ["candidate_identity_unsupported"],
    })
    expect(await runTaskWorldPiAttempt(ready.request(grant))).toMatchObject({
      execution: "not_called",
      refusals: ["candidate_identity_unsupported"],
    })
    groups.mockRestore()
    egid.mockRestore()
    await expectNoGrantOrClaim(ready)
    expect(await runTaskWorldPiAttempt(ready.request(grant))).toMatchObject({
      execution: "observed",
      refusals: [],
      outcome: "completed",
      cleanup: "removed",
    })
    const candidate = (await ready.fake.calls()).find(
      (call) => call.argv[0] === "create" && call.argv.includes("dev.goppi.role=candidate"),
    )
    expect(candidate?.argv[candidate.argv.indexOf("--user") + 1]).toBe("0:0")
    const journal = await (await openDockerAttemptReader(ready.fixture.projectRoot)).inspect(
      ready.policy.attempt_id,
    )
    // The request still names the host user that owns the copy, and the namespace it ran under.
    expect(journal?.reservation).toMatchObject({
      request: {
        user_namespace: "rootless",
        candidate: { user: { uid: ready.policy.candidate_uid, gid: ready.policy.candidate_gid } },
      },
    })
    expect(journal?.mountCheck).toMatchObject({ user: "0:0" })
  }, 120_000)
})
